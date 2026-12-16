import * as fs from 'fs';
import * as path from 'path';
import { Disposable, Event, EventEmitter } from 'vscode';
import { Git, describeGitError } from './git';
import { Repository } from './gitApi';
import { CommitInfo, RemoteTag, TagInfo, parseLsRemote, remoteTagCommit, resolveRemote } from './parse';

/**
 * Where a tag stands compared with the remote:
 * - synced: the remote has it, on the same commit
 * - local: the remote does not have it
 * - diverged: the remote has a tag with this name on a different commit
 * - checking: the remote is being asked right now
 * - unknown: the remote was not asked, or could not be reached
 * - noRemote: the repository has no remote
 */
export type TagStatus = 'synced' | 'local' | 'diverged' | 'checking' | 'unknown' | 'noRemote';

export interface ModelConfig {
	readonly maxCommits: number;
	readonly remote: string;
	readonly checkRemote: boolean;
}

export interface Snapshot {
	readonly repoRoot: string;
	readonly repoName: string;
	/** Name of the checked-out branch; undefined when HEAD is detached. */
	readonly branch: string | undefined;
	readonly headSha: string | undefined;
	readonly remote: string | undefined;
	readonly commits: readonly CommitInfo[];
	/** Whether the branch has more commits than the ones listed. */
	readonly hasMore: boolean;
	readonly tags: readonly TagInfo[];
	readonly tagsByCommit: ReadonlyMap<string, readonly TagInfo[]>;
}

const RELOAD_DEBOUNCE_MS = 300;
const REMOTE_RETRY_MS = 60_000;
const REMOTE_STALE_MS = 5 * 60_000;

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Watches a directory if it exists; recursively where the platform allows it. */
function tryWatch(directory: string, onChange: () => void): fs.FSWatcher | undefined {
	for (const recursive of [true, false]) {
		try {
			const watcher = fs.watch(directory, { recursive, persistent: false }, onChange);
			watcher.on('error', () => watcher.close());
			return watcher;
		} catch {
			// The directory does not exist, or recursive watching is not available here.
		}
	}
	return undefined;
}

/**
 * Holds what the view shows: the commits of the checked-out branch, the local tags,
 * and what is known about the tags on the remote.
 *
 * Local data comes from two quick Git calls and is reloaded whenever the repository changes.
 * Remote data needs the network, so it is cached and only fetched when the view opens,
 * on a manual refresh, or when a tag appears that the cache says nothing about.
 */
export class TagModel implements Disposable {
	private readonly changeEmitter = new EventEmitter<void>();
	readonly onDidChange: Event<void> = this.changeEmitter.event;

	private repo: Repository | undefined;
	private repoSubscription: Disposable | undefined;
	private refWatchers: fs.FSWatcher[] = [];
	private watchGeneration = 0;
	private current: Snapshot | undefined;
	private signature = '';
	private extraCommits = 0;
	private loadFailure: string | undefined;

	private visible = false;
	private dirty = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private inFlight: Promise<void> | undefined;
	private again = false;
	private disposed = false;

	private remoteKey = '';
	private remoteTags: Map<string, RemoteTag> | undefined;
	private verifiedAbsent = new Set<string>();
	private remoteCheck: Promise<void> | undefined;
	private readonly pushedDuringCheck = new Map<string, RemoteTag>();
	private remoteFailure: string | undefined;
	private lastRemoteAttempt = 0;
	private lastRemoteSuccess = 0;

	constructor(
		private readonly git: Git,
		private config: ModelConfig,
		private readonly log: (message: string) => void
	) { }

	get repository(): Repository | undefined {
		return this.repo;
	}

	get snapshot(): Snapshot | undefined {
		return this.current;
	}

	/** Why the last attempt to read the repository failed, if it did. */
	get loadError(): string | undefined {
		return this.loadFailure;
	}

	/** Why the last attempt to reach the remote failed, if it did. */
	get remoteError(): string | undefined {
		return this.remoteFailure;
	}

	setConfig(config: ModelConfig): void {
		this.config = config;
		this.fire();
		this.schedule(0);
	}

	setRepository(repo: Repository | undefined): void {
		// The Git extension returns a new wrapper object on every lookup, so compare by location.
		if (repo?.rootUri.toString() === this.repo?.rootUri.toString()) {
			return;
		}
		this.repoSubscription?.dispose();
		this.closeRefWatchers();
		this.repo = repo;
		this.repoSubscription = repo?.state.onDidChange(() => this.schedule());
		if (repo) {
			void this.watchRefs(repo.rootUri.fsPath);
		}
		this.current = undefined;
		this.signature = '';
		this.extraCommits = 0;
		this.loadFailure = undefined;
		this.resetRemote('');
		this.fire();
		this.schedule(0);
	}

	/**
	 * The built-in Git extension only reports changes at the top level of `.git`, so a tag made
	 * in a terminal (a new file under `refs/tags`) would go unnoticed. Watch for those ourselves.
	 */
	private async watchRefs(root: string): Promise<void> {
		const generation = ++this.watchGeneration;
		let commonDir: string;
		try {
			commonDir = await this.git.commonDir(root);
		} catch {
			return;
		}
		if (generation !== this.watchGeneration || this.disposed) {
			return;
		}
		// "reftable" is where repositories using Git's newer ref storage keep their refs.
		for (const directory of [path.join(commonDir, 'refs', 'tags'), path.join(commonDir, 'reftable')]) {
			const watcher = tryWatch(directory, () => this.schedule());
			if (watcher) {
				this.refWatchers.push(watcher);
			}
		}
	}

	private closeRefWatchers(): void {
		this.watchGeneration++;
		for (const watcher of this.refWatchers) {
			watcher.close();
		}
		this.refWatchers = [];
	}

	/** While the view is hidden nothing is reloaded; the work is done when it is shown again. */
	setVisible(visible: boolean): void {
		this.visible = visible;
		if (!visible) {
			return;
		}
		if (this.dirty) {
			this.schedule(0);
			return;
		}
		// Bring "5 min ago" style labels up to date.
		this.fire();
		if (this.shouldCheckRemote() || this.isRemoteStale()) {
			void this.checkRemote();
		}
	}

	private schedule(delayMs: number = RELOAD_DEBOUNCE_MS): void {
		if (this.disposed) {
			return;
		}
		if (!this.visible) {
			this.dirty = true;
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.reload();
		}, delayMs);
	}

	/** Re-reads commits and local tags. Calls made while a reload is running are merged into one more run. */
	reload(): Promise<void> {
		if (this.inFlight) {
			this.again = true;
			return this.inFlight;
		}
		this.inFlight = (async () => {
			try {
				do {
					this.again = false;
					this.dirty = false;
					await this.loadLocal();
				} while (this.again && !this.disposed);
			} finally {
				this.inFlight = undefined;
			}
		})();
		return this.inFlight;
	}

	/** Re-reads everything, including the remote. */
	async refresh(): Promise<void> {
		this.lastRemoteAttempt = 0;
		await this.reload();
		if (this.current?.remote && this.config.checkRemote) {
			await this.checkRemote();
		}
	}

	async loadMore(): Promise<void> {
		this.extraCommits += this.config.maxCommits;
		await this.reload();
	}

	private async loadLocal(): Promise<void> {
		const repo = this.repo;
		if (!repo) {
			this.apply(undefined, '');
			return;
		}
		const root = repo.rootUri.fsPath;
		const limit = this.config.maxCommits + this.extraCommits;
		const started = Date.now();

		let commits: CommitInfo[];
		let tags: TagInfo[];
		try {
			[commits, tags] = await Promise.all([this.git.log(root, limit + 1), this.git.tags(root)]);
		} catch (error) {
			if (this.repo === repo && !this.disposed) {
				this.loadFailure = describeGitError(error);
				this.log(`Could not read ${root}: ${this.loadFailure}`);
				this.fire();
			}
			return;
		}
		if (this.repo !== repo || this.disposed) {
			// The repository changed while Git was running; that change scheduled its own reload.
			return;
		}

		const hasMore = commits.length > limit;
		if (hasMore) {
			commits.length = limit;
		}
		tags.sort((a, b) => byName.compare(a.name, b.name));
		const tagsByCommit = new Map<string, TagInfo[]>();
		for (const tag of tags) {
			const list = tagsByCommit.get(tag.commitSha);
			if (list) {
				list.push(tag);
			} else {
				tagsByCommit.set(tag.commitSha, [tag]);
			}
		}

		const head = repo.state.HEAD;
		const remotes = repo.state.remotes;
		const remote = resolveRemote(remotes.map(r => r.name), this.config.remote, head?.upstream?.remote);
		const remoteInfo = remotes.find(r => r.name === remote);
		const remoteKey = remote ? `${root}\n${remote}\n${remoteInfo?.pushUrl ?? remoteInfo?.fetchUrl ?? ''}` : '';
		if (remoteKey !== this.remoteKey) {
			this.resetRemote(remoteKey);
		}

		const snapshot: Snapshot = {
			repoRoot: root,
			repoName: path.basename(root),
			branch: head?.name,
			headSha: commits[0]?.sha,
			remote,
			commits,
			hasMore,
			tags,
			tagsByCommit
		};
		const signature = [
			root,
			snapshot.branch ?? '',
			remoteKey,
			hasMore ? '1' : '0',
			commits.map(c => c.sha).join(','),
			tags.map(t => `${t.name}:${t.objectSha}`).join(',')
		].join('|');

		const hadError = this.loadFailure !== undefined;
		this.loadFailure = undefined;
		this.log(`Loaded ${commits.length} commits and ${tags.length} tags in ${Date.now() - started} ms`);
		this.apply(snapshot, signature, hadError);

		if (this.shouldCheckRemote()) {
			void this.checkRemote();
		}
	}

	private apply(snapshot: Snapshot | undefined, signature: string, force = false): void {
		const changed = signature !== this.signature || (snapshot === undefined) !== (this.current === undefined);
		this.current = snapshot;
		this.signature = signature;
		if (changed || force) {
			this.fire();
		}
	}

	private resetRemote(key: string): void {
		this.remoteKey = key;
		this.remoteTags = undefined;
		this.verifiedAbsent = new Set();
		this.pushedDuringCheck.clear();
		this.remoteFailure = undefined;
		this.lastRemoteAttempt = 0;
		this.lastRemoteSuccess = 0;
	}

	private isRemoteStale(): boolean {
		return !!this.current?.remote
			&& this.config.checkRemote
			&& !this.remoteCheck
			&& this.lastRemoteSuccess > 0
			&& Date.now() - this.lastRemoteSuccess > REMOTE_STALE_MS;
	}

	/** True when the cache cannot say where some local tag stands (or nothing was ever fetched). */
	private shouldCheckRemote(): boolean {
		const snapshot = this.current;
		if (!snapshot?.remote || !this.config.checkRemote || this.remoteCheck) {
			return false;
		}
		if (this.remoteFailure !== undefined && Date.now() - this.lastRemoteAttempt < REMOTE_RETRY_MS) {
			return false;
		}
		const known = this.remoteTags;
		if (!known) {
			return true;
		}
		return snapshot.tags.some(tag => !known.has(tag.name) && !this.verifiedAbsent.has(tag.name));
	}

	/** Asks the remote which tags it has. Concurrent calls share one request. */
	checkRemote(): Promise<void> {
		if (this.remoteCheck) {
			return this.remoteCheck;
		}
		const snapshot = this.current;
		const remote = snapshot?.remote;
		if (!snapshot || !remote) {
			return Promise.resolve();
		}
		const key = this.remoteKey;
		const namesAtStart = snapshot.tags.map(tag => tag.name);
		const started = Date.now();
		this.lastRemoteAttempt = started;
		this.pushedDuringCheck.clear();

		this.remoteCheck = (async () => {
			try {
				const found = parseLsRemote(await this.git.lsRemoteTags(snapshot.repoRoot, remote));
				if (key !== this.remoteKey) {
					return;
				}
				// A push that finished while we were asking is newer than the answer.
				for (const [name, pushed] of this.pushedDuringCheck) {
					found.set(name, pushed);
				}
				this.remoteTags = found;
				this.verifiedAbsent = new Set(namesAtStart.filter(name => !found.has(name)));
				this.remoteFailure = undefined;
				this.lastRemoteSuccess = Date.now();
				this.log(`Checked ${found.size} tags on ${remote} in ${Date.now() - started} ms`);
			} catch (error) {
				if (key === this.remoteKey) {
					this.remoteFailure = describeGitError(error);
					this.log(`Could not check tags on ${remote}: ${this.remoteFailure}`);
				}
			} finally {
				this.remoteCheck = undefined;
				this.pushedDuringCheck.clear();
				this.fire();
				// A tag created while we were asking still needs an answer.
				if (!this.disposed && this.shouldCheckRemote()) {
					void this.checkRemote();
				}
			}
		})();
		this.fire();
		return this.remoteCheck;
	}

	statusOf(tag: TagInfo): TagStatus {
		if (!this.current?.remote) {
			return 'noRemote';
		}
		if (!this.config.checkRemote) {
			return 'unknown';
		}
		const onRemote = this.remoteTags?.get(tag.name);
		if (onRemote) {
			return remoteTagCommit(onRemote) === tag.commitSha ? 'synced' : 'diverged';
		}
		if (this.remoteTags && this.verifiedAbsent.has(tag.name)) {
			return 'local';
		}
		return this.remoteCheck ? 'checking' : 'unknown';
	}

	/** Records a push that just succeeded, so the tag shows as synced without asking the remote again. */
	markPushed(tag: TagInfo): void {
		const entry: RemoteTag = tag.annotated ? { sha: tag.objectSha, peeled: tag.commitSha } : { sha: tag.objectSha };
		if (!this.remoteTags) {
			this.remoteTags = new Map();
		}
		this.remoteTags.set(tag.name, entry);
		this.verifiedAbsent.delete(tag.name);
		if (this.remoteCheck) {
			this.pushedDuringCheck.set(tag.name, entry);
		}
		this.fire();
	}

	/** Whether the remote is known to have a tag with this name. */
	remoteHasTag(name: string): boolean {
		return this.remoteTags?.has(name) === true;
	}

	/** Every tag name we know of, local or on the remote. */
	knownTagNames(): Set<string> {
		const names = new Set<string>();
		for (const tag of this.current?.tags ?? []) {
			names.add(tag.name);
		}
		for (const name of this.remoteTags?.keys() ?? []) {
			names.add(name);
		}
		return names;
	}

	private fire(): void {
		if (!this.disposed) {
			this.changeEmitter.fire();
		}
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.repoSubscription?.dispose();
		this.closeRefWatchers();
		this.changeEmitter.dispose();
	}
}
