/**
 * Formats passed to Git and parsers for what comes back.
 * Pure functions with no VS Code dependency, so they can be unit tested directly.
 */

export interface CommitInfo {
	readonly sha: string;
	readonly shortSha: string;
	readonly author: string;
	/** Author date, in seconds since the Unix epoch. */
	readonly date: number;
	/** First line of the commit message. */
	readonly subject: string;
}

export interface TagInfo {
	readonly name: string;
	/** What the ref points at: the tag object for an annotated tag, the commit for a lightweight one. */
	readonly objectSha: string;
	/** The commit the tag refers to. */
	readonly commitSha: string;
	readonly annotated: boolean;
	/** Creation date, in seconds since the Unix epoch (0 when unknown). */
	readonly date: number;
	/** First line of the tag message; empty for a lightweight tag. */
	readonly message: string;
}

export interface RemoteTag {
	/** What the remote ref points at. */
	sha: string;
	/** The commit behind an annotated tag; absent for a lightweight tag. */
	peeled?: string;
}

const FIELD = '\x1f';
const RECORD = '\x1e';
const TAG_REF_PREFIX = 'refs/tags/';

/** `git log --format=` value: sha, short sha, author, author date, subject. */
export const LOG_FORMAT = ['%H', '%h', '%aN', '%at', '%s'].join('%x1f') + '%x1e';

/** `git for-each-ref --format=` value for tags. */
export const TAG_FORMAT = [
	'%(refname)',
	'%(objecttype)',
	'%(objectname)',
	'%(*objecttype)',
	'%(*objectname)',
	'%(creatordate:raw)',
	'%(contents:subject)'
].join('%1f') + '%1e';

export function parseLog(stdout: string): CommitInfo[] {
	const commits: CommitInfo[] = [];
	for (const raw of stdout.split(RECORD)) {
		const record = raw.replace(/^[\r\n]+/, '');
		if (record.length === 0) {
			continue;
		}
		const [sha, shortSha, author, date, subject] = record.split(FIELD);
		if (!sha || !/^[0-9a-f]{7,64}$/.test(sha)) {
			continue;
		}
		commits.push({
			sha,
			shortSha: shortSha || sha.slice(0, 7),
			author: author ?? '',
			date: Number(date) || 0,
			subject: subject ?? ''
		});
	}
	return commits;
}

/** Tags that do not refer to a commit (a tagged tree or blob) are left out. */
export function parseTags(stdout: string): TagInfo[] {
	const tags: TagInfo[] = [];
	for (const raw of stdout.split(RECORD)) {
		const record = raw.replace(/^[\r\n]+/, '');
		if (record.length === 0) {
			continue;
		}
		const [ref, objectType, objectSha, peeledType, peeledSha, rawDate, subject] = record.split(FIELD);
		if (!ref || !ref.startsWith(TAG_REF_PREFIX) || !objectSha) {
			continue;
		}
		const annotated = objectType === 'tag';
		const commitSha = annotated ? peeledSha : objectSha;
		const targetType = annotated ? peeledType : objectType;
		if (!commitSha || targetType !== 'commit') {
			continue;
		}
		tags.push({
			name: ref.slice(TAG_REF_PREFIX.length),
			objectSha,
			commitSha,
			annotated,
			date: Number((rawDate ?? '').split(' ')[0]) || 0,
			message: annotated ? (subject ?? '') : ''
		});
	}
	return tags;
}

/** Parses `git ls-remote --tags <remote>`. */
export function parseLsRemote(stdout: string): Map<string, RemoteTag> {
	const tags = new Map<string, RemoteTag>();
	for (const line of stdout.split('\n')) {
		const tab = line.indexOf('\t');
		if (tab < 0) {
			continue;
		}
		const sha = line.slice(0, tab).trim();
		const ref = line.slice(tab + 1).trim();
		if (!ref.startsWith(TAG_REF_PREFIX) || !/^[0-9a-f]{7,64}$/.test(sha)) {
			continue;
		}
		let name = ref.slice(TAG_REF_PREFIX.length);
		const isPeeled = name.endsWith('^{}');
		if (isPeeled) {
			name = name.slice(0, -3);
		}
		const entry = tags.get(name) ?? { sha: '' };
		if (isPeeled) {
			entry.peeled = sha;
		} else {
			entry.sha = sha;
		}
		tags.set(name, entry);
	}
	return tags;
}

/** The commit a remote tag refers to. */
export function remoteTagCommit(tag: RemoteTag): string {
	return tag.peeled ?? tag.sha;
}

/**
 * Picks the remote to work with: the configured one when it exists, otherwise the
 * current branch's upstream remote, otherwise the first remote.
 */
export function resolveRemote(remoteNames: readonly string[], configured: string, upstreamRemote?: string): string | undefined {
	if (remoteNames.includes(configured)) {
		return configured;
	}
	if (upstreamRemote && remoteNames.includes(upstreamRemote)) {
		return upstreamRemote;
	}
	return remoteNames[0];
}
