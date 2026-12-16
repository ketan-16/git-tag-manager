import * as assert from 'assert';
import { execFileSync } from 'child_process';
import { latestSemver, nextVersions, parseSemverTag, validateTagName } from '../../naming';

suite('semantic versions', () => {
	test('reads prefix + major.minor.patch and nothing else', () => {
		assert.deepStrictEqual(parseSemverTag('v1.2.3', 'v'), { major: 1, minor: 2, patch: 3 });
		assert.deepStrictEqual(parseSemverTag('1.2.3', ''), { major: 1, minor: 2, patch: 3 });
		assert.deepStrictEqual(parseSemverTag('release-10.0.42', 'release-'), { major: 10, minor: 0, patch: 42 });
		for (const tag of ['v1.2', 'v1.2.3.4', 'v1.2.3-rc.1', '1.2.3', 'x1.2.3', 'v', 'va.b.c', 'v1.2.x']) {
			assert.strictEqual(parseSemverTag(tag, 'v'), undefined, tag);
		}
	});

	test('finds the highest version numerically, not alphabetically', () => {
		assert.deepStrictEqual(latestSemver(['v1.9.0', 'v1.10.0', 'v1.2.30', 'nightly'], 'v'), { major: 1, minor: 10, patch: 0 });
		assert.strictEqual(latestSemver(['nightly', 'prod'], 'v'), undefined);
	});

	test('suggests the next patch, minor and major', () => {
		assert.deepStrictEqual(nextVersions(['v1.0.1', 'v1.2.0', 'v0.9.9', 'prod'], 'v'), {
			current: 'v1.2.0',
			patch: 'v1.2.1',
			minor: 'v1.3.0',
			major: 'v2.0.0'
		});
	});

	test('starts from 0.0.0 when there is no version tag yet', () => {
		assert.deepStrictEqual(nextVersions(['prod'], 'v'), { current: undefined, patch: 'v0.0.1', minor: 'v0.1.0', major: 'v1.0.0' });
		assert.deepStrictEqual(nextVersions([], ''), { current: undefined, patch: '0.0.1', minor: '0.1.0', major: '1.0.0' });
	});

	test('only counts tags with the configured prefix', () => {
		assert.strictEqual(nextVersions(['v3.0.0', '1.4.0'], '').patch, '1.4.1');
		assert.strictEqual(nextVersions(['v3.0.0', '1.4.0'], 'v').patch, 'v3.0.1');
	});
});

suite('tag name validation', () => {
	const valid = ['v1.0.0', 'v1.0.0-rc.1', 'prod', 'release/2026-12', 'a.b', '@prod', 'ümlaut', 'UPPER_case-1'];
	const invalid = [
		'', ' v1', 'v1 ', 'v 1', 'a\tb', 'a..b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b',
		'@', 'a@{b', '/a', 'a/', 'a//b', 'a.', '.a', 'a/.b', 'a.lock', 'a.lock/b', 'a\x7fb', 'a\x01b'
	];

	test('accepts ordinary names', () => {
		for (const name of valid) {
			assert.strictEqual(validateTagName(name), undefined, name);
		}
	});

	test('explains what is wrong with a bad name', () => {
		for (const name of invalid) {
			assert.strictEqual(typeof validateTagName(name), 'string', JSON.stringify(name));
		}
		assert.strictEqual(typeof validateTagName('-x'), 'string', 'git tag rejects a leading dash');
	});

	test('agrees with git check-ref-format', function () {
		const gitAccepts = (name: string): boolean => {
			try {
				execFileSync('git', ['check-ref-format', `refs/tags/${name}`], { stdio: 'ignore' });
				return true;
			} catch {
				return false;
			}
		};
		try {
			execFileSync('git', ['--version'], { stdio: 'ignore' });
		} catch {
			this.skip();
		}
		// Git itself allows a tag called "@", but "@" also means HEAD, so we refuse it on purpose.
		for (const name of [...valid, ...invalid].filter(candidate => candidate !== '@')) {
			assert.strictEqual(validateTagName(name) === undefined, gitAccepts(name), JSON.stringify(name));
		}
	});
});
