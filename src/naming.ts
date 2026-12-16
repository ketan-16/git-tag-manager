/**
 * Tag naming rules. Pure functions with no VS Code dependency, so they can be unit tested directly.
 */

export interface SemVer {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
}

export interface NextVersions {
	/** The highest existing version tag, or undefined when there is none yet. */
	readonly current: string | undefined;
	readonly patch: string;
	readonly minor: string;
	readonly major: string;
}

/** Reads `<prefix><major>.<minor>.<patch>`; anything else (pre-releases included) is not a version tag. */
export function parseSemverTag(tag: string, prefix: string): SemVer | undefined {
	if (!tag.startsWith(prefix)) {
		return undefined;
	}
	const match = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(tag.slice(prefix.length));
	if (!match) {
		return undefined;
	}
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareSemver(a: SemVer, b: SemVer): number {
	return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function formatSemver(version: SemVer, prefix: string): string {
	return `${prefix}${version.major}.${version.minor}.${version.patch}`;
}

export function latestSemver(tagNames: Iterable<string>, prefix: string): SemVer | undefined {
	let latest: SemVer | undefined;
	for (const name of tagNames) {
		const version = parseSemverTag(name, prefix);
		if (version && (!latest || compareSemver(version, latest) > 0)) {
			latest = version;
		}
	}
	return latest;
}

/** The three possible next versions after the highest existing one (or after 0.0.0). */
export function nextVersions(tagNames: Iterable<string>, prefix: string): NextVersions {
	const latest = latestSemver(tagNames, prefix);
	const base = latest ?? { major: 0, minor: 0, patch: 0 };
	return {
		current: latest ? formatSemver(latest, prefix) : undefined,
		patch: formatSemver({ ...base, patch: base.patch + 1 }, prefix),
		minor: formatSemver({ major: base.major, minor: base.minor + 1, patch: 0 }, prefix),
		major: formatSemver({ major: base.major + 1, minor: 0, patch: 0 }, prefix)
	};
}

/**
 * Checks a tag name against Git's reference naming rules (`git check-ref-format`).
 * Returns a message describing the problem, or undefined when the name is valid.
 */
export function validateTagName(name: string): string | undefined {
	if (name.length === 0) {
		return 'Enter a tag name.';
	}
	if (name !== name.trim() || /\s/.test(name)) {
		return 'A tag name cannot contain spaces.';
	}
	if (/[\x00-\x1f\x7f]/.test(name)) {
		return 'A tag name cannot contain control characters.';
	}
	const forbidden = /[~^:?*[\\]/.exec(name);
	if (forbidden) {
		return `A tag name cannot contain "${forbidden[0]}".`;
	}
	if (name.startsWith('-')) {
		return 'A tag name cannot start with "-".';
	}
	// Git would accept a tag called "@", but "@" is also shorthand for HEAD, which invites mistakes.
	if (name === '@' || name.includes('@{')) {
		return 'A tag name cannot be "@" or contain "@{".';
	}
	if (name.includes('..')) {
		return 'A tag name cannot contain "..".';
	}
	if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) {
		return 'A tag name cannot start or end with "/", or contain "//".';
	}
	if (name.endsWith('.')) {
		return 'A tag name cannot end with ".".';
	}
	for (const part of name.split('/')) {
		if (part.startsWith('.')) {
			return 'No part of a tag name can start with ".".';
		}
		if (part.endsWith('.lock')) {
			return 'No part of a tag name can end with ".lock".';
		}
	}
	return undefined;
}
