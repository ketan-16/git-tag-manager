import {
	ConfigurationTarget,
	Disposable,
	ExtensionContext,
	LogOutputChannel,
	QuickPickItem,
	commands,
	env,
	window,
	workspace
} from 'vscode';
import { truncate } from './format';
import { Git, describeGitError } from './git';
import { ModelConfig, Snapshot, TagModel } from './model';
import { nextVersions, validateTagName } from './naming';
import { CommitInfo, TagInfo } from './parse';
import { isCommitNode, isTagNode } from './tree';

export const VIEW_ID = 'gitTagManager.commits';

const CONFIG_SECTION = 'gitTagManager';
const NAMING_CONFIGURED_KEY = 'namingConfigured';

export type TagNaming = 'freeText' | 'semver';

export interface Settings extends ModelConfig {
	readonly tagNaming: TagNaming;
	readonly semverPrefix: string;
	readonly askForMessage: boolean;
}

export function readSettings(): Settings {
	const config = workspace.getConfiguration(CONFIG_SECTION);
	const maxCommits = Math.floor(Number(config.get('maxCommits', 200))) || 200;
	return {
		tagNaming: config.get<string>('tagNaming') === 'semver' ? 'semver' : 'freeText',
		semverPrefix: config.get<string>('semverPrefix', 'v'),
		askForMessage: config.get<boolean>('askForMessage', true),
		remote: config.get<string>('remote', 'origin').trim() || 'origin',
		checkRemote: config.get<boolean>('checkRemote', true),
		maxCommits: Math.min(5000, Math.max(10, maxCommits))
	};
}

/** What to do when a tag is pushed while its commit is not on the remote yet. */
export type UnpushedChoice = 'branchAndTag' | 'tagOnly' | 'cancel';

/** Passing options runs a command without its prompts, for keybindings, tasks and tests. */
export interface CreateTagOptions {
	/** The tag name. When given, neither the name nor the message is asked for. */
	readonly name?: string;
	/** The tag message; leave it out for a lightweight tag. Only used together with `name`. */
	readonly message?: string;
	readonly whenUnpushed?: UnpushedChoice;
}

export interface PushTagOptions {
	readonly whenUnpushed?: UnpushedChoice;
}

export interface DeleteTagOptions {
	/** Set to false to delete without the confirmation dialog. */
	readonly confirm?: boolean;
}

export interface CommandDependencies {
	readonly context: ExtensionContext;
	readonly model: TagModel;
	readonly git: Git;
	readonly output: LogOutputChannel;
	/** Resolves once the Git extension has found the repositories of this window. */
	readonly whenReady: () => Promise<void>;
}

/** A tree view passes the selected nodes as a second argument; only a plain object counts as options. */
function asOptions<T extends object>(value: unknown): T | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as T) : undefined;
}

export function registerCommands(deps: CommandDependencies): Disposable[] {
	const { context, model, git, output, whenReady } = deps;

	function showGitError(what: string, error: unknown): void {
		const reason = describeGitError(error);
		output.error(`${what}: ${reason}`);
		void window.showErrorMessage(`${what}. ${reason}`, 'Show Log').then(choice => {
			if (choice === 'Show Log') {
				output.show();
			}
		});
	}

	/** Why a new tag cannot have this name, or undefined when it can. */
	function nameProblem(name: string): string | undefined {
		const invalid = validateTagName(name);
		if (invalid) {
			return invalid;
		}
		const snapshot = model.snapshot;
		if (snapshot?.tags.some(tag => tag.name === name)) {
			return `A tag named "${name}" already exists.`;
		}
		if (model.remoteHasTag(name)) {
			return `${snapshot?.remote ?? 'The remote'} already has a tag named "${name}".`;
		}
		return undefined;
	}

	// ---- Naming convention ----------------------------------------------------------------

	async function configureNaming(firstRun = false): Promise<boolean> {
		const settings = readSettings();
		type NamingItem = QuickPickItem & { readonly value: TagNaming };
		const items: NamingItem[] = [
			{
				value: 'freeText',
				label: 'Free text',
				description: firstRun ? 'default' : settings.tagNaming === 'freeText' ? 'current' : undefined,
				detail: 'Type any tag name each time, for example release-2026-12 or prod.'
			},
			{
				value: 'semver',
				label: 'Semantic version',
				description: !firstRun && settings.tagNaming === 'semver' ? 'current' : undefined,
				detail: 'Pick the next patch, minor or major version, for example v1.0.1, worked out from your latest tag.'
			}
		];
		const picked = await window.showQuickPick(items, {
			title: firstRun ? 'Git Tag Manager: how do you name your tags?' : 'Git Tag Manager: tag naming',
			placeHolder: 'You can change this later with "Git Tag Manager: Configure Tag Naming..."',
			ignoreFocusOut: true
		});
		if (!picked) {
			return false;
		}

		let prefix = settings.semverPrefix;
		if (picked.value === 'semver') {
			const typed = await window.showInputBox({
				title: 'Version prefix',
				prompt: 'Text placed before the version number. "v" gives v1.0.1; leave it empty for 1.0.1.',
				value: prefix,
				ignoreFocusOut: true,
				validateInput: value => validateTagName(`${value}1.0.0`)
			});
			if (typed === undefined) {
				return false;
			}
			prefix = typed;
		}

		const config = workspace.getConfiguration(CONFIG_SECTION);
		// Keep a per-workspace choice per-workspace; otherwise remember it for every window.
		const target = config.inspect('tagNaming')?.workspaceValue !== undefined
			? ConfigurationTarget.Workspace
			: ConfigurationTarget.Global;
		await config.update('tagNaming', picked.value, target);
		if (picked.value === 'semver') {
			await config.update('semverPrefix', prefix, target);
		}
		await context.globalState.update(NAMING_CONFIGURED_KEY, true);
		return true;
	}

	/** Asks for the naming convention the first time a tag is created. */
	async function ensureNamingConfigured(): Promise<boolean> {
		if (context.globalState.get<boolean>(NAMING_CONFIGURED_KEY)) {
			return true;
		}
		const inspected = workspace.getConfiguration(CONFIG_SECTION).inspect('tagNaming');
		const alreadySet = inspected?.globalValue ?? inspected?.workspaceValue ?? inspected?.workspaceFolderValue;
		if (alreadySet !== undefined) {
			await context.globalState.update(NAMING_CONFIGURED_KEY, true);
			return true;
		}
		return configureNaming(true);
	}

	function latestTagName(snapshot: Snapshot | undefined): string | undefined {
		let latest: TagInfo | undefined;
		for (const tag of snapshot?.tags ?? []) {
			if (!latest || tag.date > latest.date) {
				latest = tag;
			}
		}
		return latest?.name;
	}

	async function promptForName(commit: CommitInfo): Promise<string | undefined> {
		if (!(await ensureNamingConfigured())) {
			return undefined;
		}
		const settings = readSettings();
		const title = `Tag ${commit.shortSha}: ${truncate(commit.subject, 60)}`;

		if (settings.tagNaming === 'semver') {
			const next = nextVersions(model.knownTagNames(), settings.semverPrefix);
			type VersionItem = QuickPickItem & { readonly name?: string };
			const items: VersionItem[] = [
				{ label: next.patch, description: 'Patch', name: next.patch },
				{ label: next.minor, description: 'Minor', name: next.minor },
				{ label: next.major, description: 'Major', name: next.major },
				{ label: 'Other name...', description: 'Type a tag name yourself', alwaysShow: true }
			];
			const picked = await window.showQuickPick(items, {
				title,
				placeHolder: next.current
					? `The latest version is ${next.current}. Choose the next one.`
					: `No ${settings.semverPrefix}1.2.3 style tags yet. Choose the first one.`,
				ignoreFocusOut: true
			});
			if (!picked) {
				return undefined;
			}
			if (picked.name) {
				return picked.name;
			}
		}

		const latest = latestTagName(model.snapshot);
		const typed = await window.showInputBox({
			title,
			prompt: 'Tag name',
			placeHolder: latest ? `Latest tag: ${latest}` : 'For example v1.0.0',
			ignoreFocusOut: true,
			validateInput: value => (value === '' ? undefined : nameProblem(value))
		});
		return typed === '' ? undefined : typed;
	}

	// ---- Push -----------------------------------------------------------------------------

	async function askAboutUnpushedCommit(tag: TagInfo, remote: string, canPushBranch: boolean): Promise<UnpushedChoice> {
		const pushBoth = 'Push Branch and Tag';
		const tagOnly = 'Push Tag Only';
		const choice = await window.showWarningMessage(
			`The commit behind "${tag.name}" is not on ${remote} yet.`,
			{
				modal: true,
				detail: canPushBranch
					? `Pushing only the tag sends the commit to ${remote} without updating any branch there.`
					: `Pushing the tag sends the commit to ${remote} without updating any branch there.`
			},
			...(canPushBranch ? [pushBoth, tagOnly] : [tagOnly])
		);
		return choice === pushBoth ? 'branchAndTag' : choice === tagOnly ? 'tagOnly' : 'cancel';
	}

	/** Pushes exactly one tag, never `--tags`. */
	async function pushTag(tag: TagInfo, whenUnpushed?: UnpushedChoice): Promise<boolean> {
		const snapshot = model.snapshot;
		const repo = model.repository;
		if (!snapshot || !repo) {
			return false;
		}
		const remote = snapshot.remote;
		if (!remote) {
			void window.showErrorMessage('This repository has no remote to push to.');
			return false;
		}

		let commitOnRemote = true;
		try {
			commitOnRemote = await git.isCommitOnRemote(snapshot.repoRoot, tag.commitSha, remote);
		} catch {
			// If we cannot tell, do not get in the way.
		}
		const head = repo.state.HEAD;
		let pushBranch = false;
		if (!commitOnRemote) {
			const canPushBranch = head?.name !== undefined && (head.upstream === undefined || head.upstream.remote === remote);
			const choice = whenUnpushed ?? await askAboutUnpushedCommit(tag, remote, canPushBranch);
			if (choice === 'cancel') {
				return false;
			}
			pushBranch = choice === 'branchAndTag' && canPushBranch;
		}

		return window.withProgress(
			{ location: { viewId: VIEW_ID }, title: `Pushing tag ${tag.name} to ${remote}...` },
			async () => {
				let step = `Could not push branch "${head?.name}" to ${remote}`;
				try {
					if (pushBranch && head?.name) {
						if (head.upstream) {
							await repo.push();
						} else {
							await repo.push(remote, head.name, true);
						}
					}
					step = `Could not push tag "${tag.name}" to ${remote}`;
					await repo.push(remote, `refs/tags/${tag.name}`);
				} catch (error) {
					showGitError(step, error);
					return false;
				}
				model.markPushed(tag);
				window.setStatusBarMessage(`$(cloud) Pushed tag ${tag.name} to ${remote}`, 5000);
				// Confirm with the remote in the background. This also picks up anything else Git sent
				// along, for example annotated tags when the user has push.followTags turned on.
				void model.checkRemote();
				return true;
			}
		);
	}

	// ---- Commands -------------------------------------------------------------------------

	async function createTag(target: unknown, rawOptions: unknown, push: boolean): Promise<string | undefined> {
		const options = asOptions<CreateTagOptions>(rawOptions);
		await whenReady();
		await model.reload();
		const snapshot = model.snapshot;
		if (!snapshot) {
			void window.showInformationMessage('Open a folder with a Git repository to create tags.');
			return undefined;
		}
		const commit = isCommitNode(target) ? target.commit : snapshot.commits[0];
		if (!commit) {
			void window.showInformationMessage('This branch has no commits to tag yet.');
			return undefined;
		}
		if (push && !snapshot.remote) {
			void window.showErrorMessage('This repository has no remote to push to.');
			return undefined;
		}

		let name: string | undefined;
		let message: string | undefined;
		if (options?.name !== undefined) {
			name = options.name;
			message = options.message;
		} else {
			name = await promptForName(commit);
			if (name === undefined) {
				return undefined;
			}
			if (readSettings().askForMessage) {
				message = await window.showInputBox({
					title: `Tag ${name}`,
					prompt: 'Message (optional). Leave it empty to create a lightweight tag.',
					placeHolder: 'What is in this release?',
					ignoreFocusOut: true
				});
				if (message === undefined) {
					return undefined;
				}
			}
		}

		const problem = nameProblem(name);
		if (problem) {
			void window.showErrorMessage(problem);
			return undefined;
		}

		try {
			await git.createTag(snapshot.repoRoot, name, commit.sha, message?.trim() || undefined);
		} catch (error) {
			showGitError(`Could not create tag "${name}"`, error);
			return undefined;
		}
		await model.reload();

		if (push) {
			const created = model.snapshot?.tags.find(tag => tag.name === name);
			if (created) {
				await pushTag(created, options?.whenUnpushed);
			}
		}
		return name;
	}

	async function pushTagCommand(target: unknown, rawOptions: unknown): Promise<boolean> {
		if (!isTagNode(target)) {
			return false;
		}
		// Use the tag as it is now, in case the tree is a moment behind.
		await model.reload();
		const current = model.snapshot?.tags.find(tag => tag.name === target.tag.name);
		if (!current) {
			void window.showErrorMessage(`The tag "${target.tag.name}" no longer exists.`);
			return false;
		}
		return pushTag(current, asOptions<PushTagOptions>(rawOptions)?.whenUnpushed);
	}

	async function deleteTagCommand(target: unknown, rawOptions: unknown): Promise<boolean> {
		if (!isTagNode(target)) {
			return false;
		}
		const snapshot = model.snapshot;
		if (!snapshot) {
			return false;
		}
		const tag = target.tag;
		if (asOptions<DeleteTagOptions>(rawOptions)?.confirm !== false) {
			const remote = snapshot.remote ?? 'the remote';
			const status = model.statusOf(tag);
			const detail =
				status === 'synced' || status === 'diverged'
					? `The tag stays on ${remote}, and comes back the next time tags are fetched.`
					: status === 'local' || status === 'noRemote'
						? 'This tag was never pushed, so deleting it removes it completely.'
						: `Only the tag on this computer is deleted. If it is on ${remote}, it stays there.`;
			const confirm = 'Delete Tag';
			const choice = await window.showWarningMessage(`Delete the local tag "${tag.name}"?`, { modal: true, detail }, confirm);
			if (choice !== confirm) {
				return false;
			}
		}
		try {
			await git.deleteTag(snapshot.repoRoot, tag.name);
		} catch (error) {
			showGitError(`Could not delete tag "${tag.name}"`, error);
			return false;
		}
		await model.reload();
		return true;
	}

	async function refresh(): Promise<void> {
		await whenReady();
		await window.withProgress({ location: { viewId: VIEW_ID } }, () => model.refresh());
	}

	return [
		commands.registerCommand('gitTagManager.refresh', refresh),
		commands.registerCommand('gitTagManager.tagLatest', (options?: unknown) => createTag(undefined, options, false)),
		commands.registerCommand('gitTagManager.tagLatestAndPush', (options?: unknown) => createTag(undefined, options, true)),
		commands.registerCommand('gitTagManager.createTag', (node?: unknown, options?: unknown) => createTag(node, options, false)),
		commands.registerCommand('gitTagManager.createTagAndPush', (node?: unknown, options?: unknown) => createTag(node, options, true)),
		commands.registerCommand('gitTagManager.pushTag', pushTagCommand),
		commands.registerCommand('gitTagManager.deleteTag', deleteTagCommand),
		commands.registerCommand('gitTagManager.configureNaming', () => configureNaming(false)),
		commands.registerCommand('gitTagManager.loadMore', () => model.loadMore()),
		commands.registerCommand('gitTagManager.copyCommitHash', async (node?: unknown) => {
			if (isCommitNode(node)) {
				await env.clipboard.writeText(node.commit.sha);
			}
		}),
		commands.registerCommand('gitTagManager.copyTagName', async (node?: unknown) => {
			if (isTagNode(node)) {
				await env.clipboard.writeText(node.tag.name);
			}
		})
	];
}
