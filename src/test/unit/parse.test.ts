import * as assert from 'assert';
import { parseLog, parseLsRemote, parseTags, remoteTagCommit, resolveRemote } from '../../parse';

const F = '\x1f';
const R = '\x1e';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

suite('parsing Git output', () => {
	test('commits', () => {
		const stdout = [
			[A, 'aaaaaaa', 'Ada', '1700000000', 'Fix: handle "quotes" & pipes | ok'].join(F) + R,
			'\n' + [B, 'bbbbbbb', 'Grace Hopper', '1690000000', ''].join(F) + R,
			'\n'
		].join('');
		assert.deepStrictEqual(parseLog(stdout), [
			{ sha: A, shortSha: 'aaaaaaa', author: 'Ada', date: 1700000000, subject: 'Fix: handle "quotes" & pipes | ok' },
			{ sha: B, shortSha: 'bbbbbbb', author: 'Grace Hopper', date: 1690000000, subject: '' }
		]);
		assert.deepStrictEqual(parseLog(''), []);
	});

	test('tags: annotated, lightweight, and ones that do not point at a commit', () => {
		const stdout = [
			['refs/tags/v1.0.0', 'tag', C, 'commit', A, '1700000000 +0530', 'First release'].join(F) + R,
			'\n' + ['refs/tags/v1.1.0', 'commit', B, '', '', '1690000000 +0000', 'Commit subject, not a tag message'].join(F) + R,
			'\n' + ['refs/tags/release/2026', 'commit', B, '', '', '1690000000 +0000', ''].join(F) + R,
			'\n' + ['refs/tags/a-tree', 'tree', C, '', '', '', ''].join(F) + R,
			'\n' + ['refs/tags/tag-of-a-tree', 'tag', C, 'tree', A, '1 +0000', 'x'].join(F) + R,
			'\n'
		].join('');
		assert.deepStrictEqual(parseTags(stdout), [
			{ name: 'v1.0.0', objectSha: C, commitSha: A, annotated: true, date: 1700000000, message: 'First release' },
			{ name: 'v1.1.0', objectSha: B, commitSha: B, annotated: false, date: 1690000000, message: '' },
			{ name: 'release/2026', objectSha: B, commitSha: B, annotated: false, date: 1690000000, message: '' }
		]);
	});

	test('ls-remote: pairs an annotated tag with the commit behind it', () => {
		const stdout = [
			`${C}\trefs/tags/v1.0.0`,
			`${A}\trefs/tags/v1.0.0^{}`,
			`${B}\trefs/tags/v1.1.0`,
			`${B}\trefs/heads/main`,
			'warning: something unrelated',
			''
		].join('\n');
		const tags = parseLsRemote(stdout);
		assert.deepStrictEqual([...tags.keys()], ['v1.0.0', 'v1.1.0']);
		assert.strictEqual(remoteTagCommit(tags.get('v1.0.0')!), A);
		assert.strictEqual(remoteTagCommit(tags.get('v1.1.0')!), B);
		assert.strictEqual(parseLsRemote('').size, 0);
	});

	test('choosing the remote', () => {
		assert.strictEqual(resolveRemote(['upstream', 'origin'], 'origin', 'upstream'), 'origin', 'the configured one wins');
		assert.strictEqual(resolveRemote(['upstream', 'fork'], 'origin', 'fork'), 'fork', "then the branch's upstream");
		assert.strictEqual(resolveRemote(['upstream', 'fork'], 'origin'), 'upstream', 'then the first one');
		assert.strictEqual(resolveRemote([], 'origin'), undefined);
	});
});
