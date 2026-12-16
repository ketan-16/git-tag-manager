import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionApi } from '../../extension';
import type { TagStatus } from '../../model';
import type { CommitNode, Node, TagNode } from '../../tree';
import type { Fixture } from '../runTest';

const fixture: Fixture = JSON.parse(fs.readFileSync(process.env.GTM_FIXTURE ?? '', 'utf8'));

function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function localTags(): string[] {
	return git(fixture.work, 'tag', '--list').split('\n').filter(Boolean);
}

/** Tag names on the bare "origin", read straight from it. */
function originTags(): string[] {
	return git(fixture.remote, 'tag', '--list').split('\n').filter(Boolean);
}

async function waitFor<T>(what: string, probe: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (; ;) {
		const value = probe();
		if (value) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}

suite('Git Tag Manager', () => {
	let api: ExtensionApi;

	const roots = (): Node[] => api.provider.getChildren();
	const commitNodes = (): CommitNode[] => roots().filter((node): node is CommitNode => node.kind === 'commit');
	const subjects = (): string[] => commitNodes().map(node => node.commit.subject);
	const commitNode = (subject: string): CommitNode => {
		const node = commitNodes().find(candidate => candidate.commit.subject === subject);
		assert.ok(node, `commit "${subject}" is listed`);
		return node;
	};
	const tagNode = (subject: string, name: string): TagNode => {
		const node = api.provider.getChildren(commitNode(subject)).find(child => child.kind === 'tag' && child.tag.name === name);
		assert.ok(node && node.kind === 'tag', `tag "${name}" is listed under "${subject}"`);
		return node;
	};
	const statusOf = (name: string): TagStatus | undefined => {
		const tag = api.model.snapshot?.tags.find(candidate => candidate.name === name);
		return tag ? api.model.statusOf(tag) : undefined;
	};
	const iconId = (item: vscode.TreeItem): string | undefined => (item.iconPath as vscode.ThemeIcon | undefined)?.id;
	const iconColor = (item: vscode.TreeItem): string | undefined =>
		((item.iconPath as vscode.ThemeIcon | undefined)?.color as { id?: string } | undefined)?.id;
	const settled = (name: string) => waitFor(`the origin status of ${name}`, () => {
		const status = statusOf(name);
		return status && status !== 'checking' && status !== 'unknown' ? status : undefined;
	});

	suiteSetup(async function () {
		this.timeout(90_000);
		const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as { publisher: string; name: string };
		const extension = vscode.extensions.getExtension<ExtensionApi>(`${manifest.publisher}.${manifest.name}`);
		assert.ok(extension, 'the extension is installed in the test host');
		api = await extension.activate();
		await vscode.commands.executeCommand('gitTagManager.commits.focus');
		await api.whenReady();
		await waitFor('the commit list', () => api.model.snapshot?.commits.length);
		await api.model.refresh();
	});

	test('lists the commits of the checked-out branch, newest first, and nothing else', () => {
		assert.strictEqual(api.model.snapshot?.branch, 'main');
		assert.strictEqual(api.model.snapshot?.remote, 'origin');
		assert.deepStrictEqual(subjects(), ['Fix login redirect', 'Add billing page', 'Initial commit']);
		assert.ok(roots().every(node => node.kind === 'commit'), 'only commits at the top level');

		const untagged = commitNode('Initial commit');
		const item = api.provider.getTreeItem(untagged);
		assert.deepStrictEqual(api.provider.getChildren(untagged), [], 'a commit without tags has nothing under it (no files)');
		assert.strictEqual(item.collapsibleState, vscode.TreeItemCollapsibleState.None);
		assert.strictEqual(item.contextValue, 'commit');
		assert.strictEqual(iconId(item), 'git-commit');
		assert.ok(String(item.description).endsWith(untagged.commit.shortSha));
	});

	test('shows each tag under its commit with a small icon for its origin status', async () => {
		assert.strictEqual(await settled('v1.0.0'), 'synced');
		assert.strictEqual(await settled('v1.1.0'), 'local');

		const pushed = api.provider.getTreeItem(tagNode('Add billing page', 'v1.0.0'));
		assert.strictEqual(pushed.label, 'v1.0.0');
		assert.strictEqual(pushed.description, 'on origin');
		assert.strictEqual(iconId(pushed), 'cloud');
		assert.strictEqual(pushed.contextValue, 'tag.synced');

		const localOnly = api.provider.getTreeItem(tagNode('Fix login redirect', 'v1.1.0'));
		assert.strictEqual(localOnly.description, 'local only');
		assert.strictEqual(iconId(localOnly), 'cloud-upload');
		assert.strictEqual(localOnly.contextValue, 'tag.local', 'the push action is offered for this value');

		const taggedCommit = api.provider.getTreeItem(commitNode('Fix login redirect'));
		assert.strictEqual(taggedCommit.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
		assert.strictEqual(iconId(taggedCommit), 'tag');
		assert.strictEqual(iconColor(taggedCommit), 'charts.yellow', 'a commit with an unpushed tag stands out');
		assert.strictEqual(iconColor(api.provider.getTreeItem(commitNode('Add billing page'))), 'charts.green');
	});

	test('"Tag..." creates the tag locally and does not push it', async () => {
		const created = await vscode.commands.executeCommand('gitTagManager.createTag', commitNode('Initial commit'), { name: 'v0.1.0', message: 'First cut' });
		assert.strictEqual(created, 'v0.1.0');
		assert.ok(localTags().includes('v0.1.0'));
		assert.strictEqual(git(fixture.work, 'rev-list', '-n', '1', 'v0.1.0'), fixture.commits.initial, 'on the commit that was clicked');
		assert.strictEqual(git(fixture.work, 'cat-file', '-t', 'v0.1.0'), 'tag', 'a message makes it an annotated tag');
		assert.ok(!originTags().includes('v0.1.0'), 'not on origin');
		assert.strictEqual(await settled('v0.1.0'), 'local');
		assert.strictEqual(tagNode('Initial commit', 'v0.1.0').tag.message, 'First cut');
	});

	test('"Tag and Push to Remote..." creates the tag and pushes only that tag', async () => {
		const created = await vscode.commands.executeCommand('gitTagManager.createTagAndPush', commitNode('Fix login redirect'), { name: 'v1.2.0' });
		assert.strictEqual(created, 'v1.2.0');
		assert.strictEqual(git(fixture.work, 'cat-file', '-t', 'v1.2.0'), 'commit', 'no message makes it a lightweight tag');
		assert.deepStrictEqual(originTags().sort(), ['v1.0.0', 'v1.2.0'], 'the other local tags stayed local');
		assert.strictEqual(git(fixture.remote, 'rev-list', '-n', '1', 'v1.2.0'), fixture.commits.login);
		assert.strictEqual(await settled('v1.2.0'), 'synced');
	});

	test('"Push Tag to Remote" pushes one existing local tag', async () => {
		const pushed = await vscode.commands.executeCommand('gitTagManager.pushTag', tagNode('Fix login redirect', 'v1.1.0'));
		assert.strictEqual(pushed, true);
		assert.deepStrictEqual(originTags().sort(), ['v1.0.0', 'v1.1.0', 'v1.2.0'], 'v0.1.0 is still local');
		assert.strictEqual(statusOf('v1.1.0'), 'synced', 'shown as pushed straight away');
		assert.strictEqual(api.provider.getTreeItem(tagNode('Fix login redirect', 'v1.1.0')).contextValue, 'tag.synced');
		assert.strictEqual(await settled('v0.1.0'), 'local');
	});

	test('refuses a name that already exists or is not a valid tag name', async () => {
		const before = localTags();
		for (const name of ['v1.2.0', 'bad name', 'a..b', '-x', 'ends.lock', '']) {
			const created = await vscode.commands.executeCommand('gitTagManager.createTag', commitNode('Add billing page'), { name });
			assert.strictEqual(created, undefined, `"${name}" is refused`);
		}
		assert.deepStrictEqual(localTags(), before);
	});

	test('asks for the naming convention once, then suggests the next semantic versions', async () => {
		const window = vscode.window as unknown as Record<string, unknown>;
		const original = { showQuickPick: window.showQuickPick, showInputBox: window.showInputBox };
		type Item = vscode.QuickPickItem & { value?: string };
		const pickLists: Item[][] = [];
		const inputs: vscode.InputBoxOptions[] = [];
		let pick: (items: Item[], index: number) => Item | undefined = () => undefined;
		let type: (options: vscode.InputBoxOptions, index: number) => string | undefined = () => undefined;
		window.showQuickPick = async (items: Item[] | Promise<Item[]>) => {
			const list = await items;
			pickLists.push(list);
			return pick(list, pickLists.length);
		};
		window.showInputBox = async (options: vscode.InputBoxOptions) => {
			inputs.push(options);
			return type(options, inputs.length);
		};

		try {
			// First tag ever: 1) naming question, 2) prefix, 3) version, 4) message.
			pick = (items, index) => index === 1 ? items.find(item => item.value === 'semver') : items.find(item => item.description === 'Minor');
			type = (_options, index) => index === 1 ? 'v' : 'Minor release';
			assert.strictEqual(await vscode.commands.executeCommand('gitTagManager.tagLatest'), 'v1.3.0');

			assert.deepStrictEqual(pickLists[0].map(item => item.label), ['Free text', 'Semantic version'], 'the convention is asked first');
			assert.strictEqual(pickLists[0][0].description, 'default', 'free text is the default');
			assert.strictEqual(inputs[0].value, 'v', 'the prefix defaults to v');
			assert.strictEqual(vscode.workspace.getConfiguration('gitTagManager').get('tagNaming'), 'semver');
			assert.deepStrictEqual(
				pickLists[1].map(item => `${item.label}|${item.description}`),
				['v1.2.1|Patch', 'v1.3.0|Minor', 'v2.0.0|Major', 'Other name...|Type a tag name yourself'],
				'the suggestions continue from the highest existing version, v1.2.0'
			);
			assert.strictEqual(git(fixture.work, 'rev-list', '-n', '1', 'v1.3.0'), fixture.commits.login, 'the latest commit is tagged');
			assert.strictEqual(git(fixture.work, 'tag', '--list', '--format=%(contents:subject)', 'v1.3.0'), 'Minor release');
			assert.ok(!originTags().includes('v1.3.0'));

			// Second tag: the convention is not asked again.
			pickLists.length = 0;
			inputs.length = 0;
			pick = items => items.find(item => item.description === 'Patch');
			type = () => '';
			assert.strictEqual(await vscode.commands.executeCommand('gitTagManager.tagLatest'), 'v1.3.1');
			assert.strictEqual(pickLists.length, 1, 'only the version is asked');
			assert.strictEqual(pickLists[0][0].label, 'v1.3.1');
			assert.strictEqual(git(fixture.work, 'cat-file', '-t', 'v1.3.1'), 'commit', 'an empty message gives a lightweight tag');

			// Cancelling at any step creates nothing.
			pick = () => undefined;
			assert.strictEqual(await vscode.commands.executeCommand('gitTagManager.tagLatest'), undefined);
			pick = items => items.find(item => item.description === 'Major');
			type = () => undefined;
			assert.strictEqual(await vscode.commands.executeCommand('gitTagManager.tagLatest'), undefined);
			assert.ok(!localTags().includes('v2.0.0'));

			// Free text: a name box with live validation, then the message.
			await vscode.workspace.getConfiguration('gitTagManager').update('tagNaming', 'freeText', vscode.ConfigurationTarget.Global);
			pickLists.length = 0;
			inputs.length = 0;
			type = (_options, index) => index === 1 ? 'release-december' : 'Monthly release';
			assert.strictEqual(await vscode.commands.executeCommand('gitTagManager.tagLatest'), 'release-december');
			assert.strictEqual(pickLists.length, 0, 'no version list in free text mode');
			assert.strictEqual(inputs[0].prompt, 'Tag name');
			const validate = inputs[0].validateInput;
			assert.ok(validate);
			assert.strictEqual(await validate(''), undefined, 'no complaint before anything is typed');
			assert.strictEqual(await validate('release-january'), undefined);
			assert.match(String(await validate('v1.0.0')), /already exists/);
			assert.match(String(await validate('two words')), /spaces/);
		} finally {
			window.showQuickPick = original.showQuickPick;
			window.showInputBox = original.showInputBox;
		}
	});

	test('follows the branch that is checked out', async () => {
		git(fixture.work, 'checkout', 'feature');
		await waitFor('the view to switch to "feature"', () => api.model.snapshot?.branch === 'feature');
		assert.deepStrictEqual(subjects(), ['Feature work', 'Initial commit']);
		assert.deepStrictEqual(api.provider.getChildren(commitNode('Initial commit')).map(node => node.kind === 'tag' && node.tag.name), ['v0.1.0']);

		git(fixture.work, 'checkout', 'main');
		await waitFor('the view to switch back to "main"', () => api.model.snapshot?.branch === 'main');
		assert.deepStrictEqual(subjects(), ['Fix login redirect', 'Add billing page', 'Initial commit']);
	});

	test('notices tags created and deleted outside the view', async () => {
		git(fixture.work, 'tag', 'made-in-terminal', fixture.commits.billing);
		await waitFor('the new tag to show up', () => statusOf('made-in-terminal'));
		assert.strictEqual(await settled('made-in-terminal'), 'local');

		git(fixture.work, 'tag', 'nested/made-in-terminal', fixture.commits.billing);
		await waitFor('a tag with a slash in its name to show up', () => statusOf('nested/made-in-terminal'));

		git(fixture.work, 'tag', '-d', 'made-in-terminal', 'nested/made-in-terminal');
		await waitFor('the deleted tags to disappear', () => !statusOf('made-in-terminal') && !statusOf('nested/made-in-terminal'));
	});

	test('flags a tag that origin has on a different commit, and offers no push for it', async () => {
		git(fixture.remote, 'tag', 'v9.0.0', fixture.commits.initial);
		git(fixture.work, 'tag', 'v9.0.0', fixture.commits.login);
		git(fixture.remote, 'tag', 'only-on-origin', fixture.commits.initial);
		await api.model.refresh();

		assert.strictEqual(statusOf('v9.0.0'), 'diverged');
		const item = api.provider.getTreeItem(tagNode('Fix login redirect', 'v9.0.0'));
		assert.strictEqual(item.contextValue, 'tag.diverged');
		assert.strictEqual(iconId(item), 'warning');
		assert.strictEqual(item.description, 'differs on origin');
		assert.strictEqual(iconColor(api.provider.getTreeItem(commitNode('Fix login redirect'))), 'charts.orange');

		const created = await vscode.commands.executeCommand('gitTagManager.createTag', commitNode('Add billing page'), { name: 'only-on-origin' });
		assert.strictEqual(created, undefined, 'a name origin already uses is refused');
		assert.ok(!localTags().includes('only-on-origin'));
	});

	test('when the commit is not on origin yet, pushes the branch too only if asked', async () => {
		const commit = (subject: string): string => {
			git(fixture.work, 'commit', '--allow-empty', '-m', subject);
			return git(fixture.work, 'rev-parse', 'HEAD');
		};
		const originMain = (): string => git(fixture.remote, 'rev-parse', 'refs/heads/main');

		const first = commit('Unpushed change');
		await waitFor('the new commit', () => subjects()[0] === 'Unpushed change');
		await vscode.commands.executeCommand('gitTagManager.createTagAndPush', commitNode('Unpushed change'), { name: 'with-branch', whenUnpushed: 'branchAndTag' });
		assert.ok(originTags().includes('with-branch'));
		assert.strictEqual(originMain(), first, 'the branch was pushed as well');

		const second = commit('Second unpushed change');
		await waitFor('the second commit', () => subjects()[0] === 'Second unpushed change');
		await vscode.commands.executeCommand('gitTagManager.createTagAndPush', commitNode('Second unpushed change'), { name: 'tag-only', whenUnpushed: 'tagOnly' });
		assert.ok(originTags().includes('tag-only'));
		assert.strictEqual(git(fixture.remote, 'rev-list', '-n', '1', 'tag-only'), second);
		assert.strictEqual(originMain(), first, 'the branch on origin did not move');

		await vscode.commands.executeCommand('gitTagManager.createTagAndPush', commitNode('Second unpushed change'), { name: 'cancelled-push', whenUnpushed: 'cancel' });
		assert.ok(localTags().includes('cancelled-push'), 'the tag exists locally');
		assert.ok(!originTags().includes('cancelled-push'), 'and was not pushed');
	});

	test('"Delete Local Tag..." removes the tag here and leaves origin alone', async () => {
		const deleted = await vscode.commands.executeCommand('gitTagManager.deleteTag', tagNode('Fix login redirect', 'v1.1.0'), { confirm: false });
		assert.strictEqual(deleted, true);
		assert.ok(!localTags().includes('v1.1.0'));
		assert.ok(originTags().includes('v1.1.0'));
		assert.strictEqual(statusOf('v1.1.0'), undefined, 'no longer listed');
	});

	test('lists a limited number of commits and loads more on request', async () => {
		await vscode.workspace.getConfiguration('gitTagManager').update('maxCommits', 10, vscode.ConfigurationTarget.Global);
		git(fixture.work, 'checkout', 'long');
		await waitFor('the view to switch to "long"', () => api.model.snapshot?.branch === 'long' && commitNodes().length === 10);
		assert.strictEqual(roots().at(-1)?.kind, 'more', 'a "load more" row closes the list');

		await vscode.commands.executeCommand('gitTagManager.loadMore');
		assert.strictEqual(commitNodes().length, 20);
		await vscode.commands.executeCommand('gitTagManager.loadMore');
		assert.strictEqual(commitNodes().length, 26, '25 commits plus the initial one');
		assert.ok(roots().every(node => node.kind === 'commit'), 'nothing more to load');
	});
});
