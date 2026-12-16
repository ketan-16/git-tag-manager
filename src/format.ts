/**
 * Text formatting helpers. Pure functions with no VS Code dependency.
 */

function ago(count: number, unit: string): string {
	return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "2 weeks ago", ... */
export function relativeTime(unixSeconds: number, nowMs: number = Date.now()): string {
	if (!unixSeconds) {
		return '';
	}
	const seconds = Math.max(0, Math.floor(nowMs / 1000) - unixSeconds);
	if (seconds < 60) {
		return 'just now';
	}
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return `${minutes} min ago`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return ago(hours, 'hour');
	}
	const days = Math.floor(hours / 24);
	if (days === 1) {
		return 'yesterday';
	}
	if (days < 14) {
		return ago(days, 'day');
	}
	if (days < 60) {
		return ago(Math.floor(days / 7), 'week');
	}
	if (days < 365) {
		return ago(Math.floor(days / 30), 'month');
	}
	return ago(Math.floor(days / 365), 'year');
}

export function absoluteTime(unixSeconds: number): string {
	if (!unixSeconds) {
		return '';
	}
	return new Date(unixSeconds * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}
