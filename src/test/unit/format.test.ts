import * as assert from 'assert';
import { relativeTime, truncate } from '../../format';

suite('formatting', () => {
	test('relative time', () => {
		const now = 1_700_000_000_000;
		const secondsAgo = (seconds: number) => relativeTime(now / 1000 - seconds, now);
		const minute = 60;
		const hour = 60 * minute;
		const day = 24 * hour;
		assert.strictEqual(secondsAgo(5), 'just now');
		assert.strictEqual(secondsAgo(5 * minute), '5 min ago');
		assert.strictEqual(secondsAgo(hour), '1 hour ago');
		assert.strictEqual(secondsAgo(3 * hour), '3 hours ago');
		assert.strictEqual(secondsAgo(day), 'yesterday');
		assert.strictEqual(secondsAgo(4 * day), '4 days ago');
		assert.strictEqual(secondsAgo(21 * day), '3 weeks ago');
		assert.strictEqual(secondsAgo(90 * day), '3 months ago');
		assert.strictEqual(secondsAgo(800 * day), '2 years ago');
		assert.strictEqual(secondsAgo(-30), 'just now', 'a clock that is slightly ahead');
		assert.strictEqual(relativeTime(0, now), '', 'unknown date');
	});

	test('truncate', () => {
		assert.strictEqual(truncate('short', 10), 'short');
		assert.strictEqual(truncate('a rather long subject line', 12), 'a rather lo…');
	});
});
