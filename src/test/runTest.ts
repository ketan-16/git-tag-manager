import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

/** Paths and commit ids of the throwaway repository the integration tests run against. */
export interface Fixture {
	readonly work: string;
	readonly remote: string;
	readonly commits: {
		readonly initial: string;
		readonly billing: string;
		readonly login: string;
		readonly feature: string;
	};
}

/**
 * Builds a working repository with a bare "origin" next to it:
 *
 *   main:    Initial commit - Add billing page (v1.0.0, pushed) - Fix login redirect (v1.1.0, local only)
 *   feature: Initial commit - Feature work
 *   long:    Initial commit - Long history 1..25
 */
function createFixture(root: string, env: NodeJS.ProcessEnv): Fixture {
	const remote = path.join(root, 'remote.git');
	const work = path.join(root, 'work');
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	const commit = (file: string, subject: string): string => {
		fs.writeFileSync(path.join(work, file), `${subject}\n`);
		git(work, 'add', '.');
		git(work, 'commit', '-m', subject);
		return git(work, 'rev-parse', 'HEAD');
	};

	fs.mkdirSync(work, { recursive: true });
	git(root, 'init', '--bare', '-b', 'main', remote);
	git(work, 'init', '-b', 'main');
	const settings: [string, string][] = [
		['user.name', 'Test User'],
		['user.email', 'test@example.com'],
		['commit.gpgsign', 'false'],
		['tag.gpgsign', 'false'],
		['push.followTags', 'false']
	];
	for (const [key, value] of settings) {
		git(work, 'config', key, value);
	}
	git(work, 'remote', 'add', 'origin', remote);

	const initial = commit('README.md', 'Initial commit');
	const billing = commit('billing.txt', 'Add billing page');
	const login = commit('login.txt', 'Fix login redirect');
	git(work, 'push', '-u', 'origin', 'main');
	git(work, 'tag', '-a', '-m', 'First release', 'v1.0.0', billing);
	git(work, 'push', 'origin', 'refs/tags/v1.0.0');
	git(work, 'tag', 'v1.1.0', login);

	git(work, 'checkout', '-b', 'feature', initial);
	const feature = commit('feature.txt', 'Feature work');
	git(work, 'checkout', '-b', 'long', initial);
	for (let i = 1; i <= 25; i++) {
		git(work, 'commit', '--allow-empty', '-m', `Long history ${i}`);
	}
	git(work, 'checkout', 'main');

	return { work, remote, commits: { initial, billing, login, feature } };
}

async function main(): Promise<void> {
	const extensionDevelopmentPath = path.resolve(__dirname, '../..');
	const extensionTestsPath = path.resolve(__dirname, './integration/index');

	// realpath, because on macOS the temp directory is reached through a symlink.
	const base = fs.realpathSync(process.env.GTM_TEST_TMP || os.tmpdir());
	const root = fs.mkdtempSync(path.join(base, 'gtm-'));

	// Keep the developer's own Git configuration out of the tests.
	const emptyConfig = path.join(root, 'gitconfig');
	fs.writeFileSync(emptyConfig, '');
	const gitEnv = { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' };

	const fixture = createFixture(root, { ...process.env, ...gitEnv });
	const fixturePath = path.join(root, 'fixture.json');
	fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));

	const userData = path.join(root, 'ud');
	fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
	fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
		'git.autofetch': false,
		'git.openRepositoryInParentFolders': 'never',
		'telemetry.telemetryLevel': 'off',
		'update.mode': 'none',
		'extensions.autoUpdate': false,
		'extensions.autoCheckUpdates': false,
		'workbench.startupEditor': 'none'
	}, null, 2));

	let failed = false;
	try {
		await runTests({
			// By default the latest stable VS Code is downloaded. Set GTM_VSCODE_VERSION (for example
			// "1.90.0") to test another release, or GTM_VSCODE_PATH to use an installed copy.
			version: process.env.GTM_VSCODE_VERSION || undefined,
			vscodeExecutablePath: process.env.GTM_VSCODE_PATH || undefined,
			extensionDevelopmentPath,
			extensionTestsPath,
			extensionTestsEnv: { ...gitEnv, GTM_FIXTURE: fixturePath },
			launchArgs: [
				fixture.work,
				`--user-data-dir=${userData}`,
				'--disable-workspace-trust',
				'--skip-welcome',
				'--skip-release-notes'
			]
		});
	} catch (error) {
		failed = true;
		console.error(error instanceof Error ? error.message : error);
	} finally {
		if (!process.env.GTM_KEEP_FIXTURE) {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	if (failed) {
		process.exit(1);
	}
}

void main();
