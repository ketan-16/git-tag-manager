import { Disposable, ExtensionContext, commands, extensions, window, workspace } from 'vscode';
import { VIEW_ID, readSettings, registerCommands } from './commands';
import { Git } from './git';
import { API, GitExtension, Repository } from './gitApi';
import { Snapshot, TagModel } from './model';
import { CommitTreeProvider } from './tree';

/** Returned from activate() so the integration tests can look inside. */
export interface ExtensionApi {
	readonly model: TagModel;
	readonly provider: CommitTreeProvider;
	readonly whenReady: () => Promise<void>;
}

const READY_TIMEOUT_MS = 10_000;

export function activate(context: ExtensionContext): ExtensionApi {
	const output = window.createOutputChannel('Git Tag Manager', { log: true });

	let api: API | undefined;
	let connecting = true;
	let apiSubscriptions: Disposable[] = [];

	const git = new Git(() => api?.git.path ?? 'git', message => output.debug(message));
	const model = new TagModel(git, readSettings(), message => output.info(message));
	const provider = new CommitTreeProvider(model);
	const treeView = window.createTreeView(VIEW_ID, { treeDataProvider: provider });

	// ---- What the view shows around the list ----------------------------------------------

	function headLabel(snapshot: Snapshot): string {
		const head = snapshot.branch
			?? (snapshot.commits[0] ? `detached at ${snapshot.commits[0].shortSha}` : 'no commits');
		return (api?.repositories.length ?? 0) > 1 ? `${snapshot.repoName} · ${head}` : head;
	}

	function notice(snapshot: Snapshot | undefined): string | undefined {
		if (model.loadError) {
			return `Could not read this repository. ${model.loadError}`;
		}
		if (!snapshot || snapshot.commits.length === 0) {
			return undefined;
		}
		if (!snapshot.remote) {
			return 'This repository has no remote. Tags can be created here, but not pushed.';
		}
		if (model.remoteError) {
			return `Could not check which tags are on ${snapshot.remote}. ${model.remoteError} Use Refresh to try again.`;
		}
		return undefined;
	}

	let lastState: string | undefined;
	function update(): void {
		const snapshot = model.snapshot;
		let state: string;
		if (connecting) {
			state = 'loading';
		} else if (!api) {
			state = 'noGit';
		} else if (!model.repository) {
			state = api.state === 'initialized' ? 'noRepo' : 'loading';
		} else if (!snapshot) {
			state = model.loadError ? 'error' : 'loading';
		} else {
			state = snapshot.commits.length === 0 ? 'empty' : 'ready';
		}
		if (state !== lastState) {
			lastState = state;
			void commands.executeCommand('setContext', 'gitTagManager.state', state);
		}
		// The branch goes in the title ("Git Tag Manager: main"), where it is always visible.
		treeView.title = snapshot ? headLabel(snapshot) : 'Commits';
		treeView.message = notice(snapshot);
		provider.refresh();
	}

	// ---- Which repository to show ---------------------------------------------------------

	/**
	 * Follows the repository VS Code treats as active (the one whose branch is in the status bar):
	 * the repository of the file being edited, otherwise the one we already show,
	 * otherwise the one selected in Source Control.
	 */
	function chooseRepository(): void {
		if (!api) {
			model.setRepository(undefined);
			return;
		}
		const repositories = api.repositories;
		let chosen: Repository | undefined = repositories[0];
		if (repositories.length > 1) {
			const uri = window.activeTextEditor?.document.uri;
			const ofEditor = uri?.scheme === 'file' ? api.getRepository(uri) : null;
			const currentRoot = model.repository?.rootUri.toString();
			chosen = ofEditor
				?? repositories.find(repo => repo.rootUri.toString() === currentRoot)
				?? repositories.find(repo => repo.ui.selected)
				?? repositories[0];
		}
		// The model announces a change of repository itself, which redraws the view.
		model.setRepository(chosen);
	}

	function watchSelection(repo: Repository): Disposable {
		return repo.ui.onDidChange(() => {
			if (repo.ui.selected) {
				model.setRepository(repo);
			}
		});
	}

	function attach(gitApi: API): void {
		detach();
		api = gitApi;
		apiSubscriptions = [
			gitApi.onDidChangeState(() => {
				chooseRepository();
				update();
			}),
			gitApi.onDidOpenRepository(repo => {
				apiSubscriptions.push(watchSelection(repo));
				chooseRepository();
			}),
			gitApi.onDidCloseRepository(() => chooseRepository()),
			window.onDidChangeActiveTextEditor(() => chooseRepository()),
			...gitApi.repositories.map(watchSelection)
		];
		chooseRepository();
		update();
	}

	function detach(): void {
		for (const subscription of apiSubscriptions) {
			subscription.dispose();
		}
		apiSubscriptions = [];
		api = undefined;
		model.setRepository(undefined);
	}

	async function connect(): Promise<void> {
		try {
			const extension = extensions.getExtension<GitExtension>('vscode.git');
			if (!extension) {
				return;
			}
			const gitExtension = extension.isActive ? extension.exports : await extension.activate();
			context.subscriptions.push(gitExtension.onDidChangeEnablement(enabled => {
				if (enabled) {
					attach(gitExtension.getAPI(1));
				} else {
					detach();
					update();
				}
			}));
			if (gitExtension.enabled) {
				attach(gitExtension.getAPI(1));
			}
		} catch (error) {
			output.error(`Could not connect to the built-in Git extension: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			connecting = false;
			update();
		}
	}
	const connected = connect();

	/** Resolves once the Git extension has finished looking for repositories (or after a timeout). */
	async function whenReady(): Promise<void> {
		await connected;
		const gitApi = api;
		if (!gitApi || gitApi.state === 'initialized') {
			return;
		}
		await new Promise<void>(resolve => {
			const done = () => {
				clearTimeout(timer);
				subscription.dispose();
				resolve();
			};
			const timer = setTimeout(done, READY_TIMEOUT_MS);
			const subscription = gitApi.onDidChangeState(state => {
				if (state === 'initialized') {
					done();
				}
			});
		});
	}

	// ---- Wiring ---------------------------------------------------------------------------

	model.setVisible(treeView.visible);
	context.subscriptions.push(
		output,
		model,
		provider,
		treeView,
		model.onDidChange(update),
		treeView.onDidChangeVisibility(event => model.setVisible(event.visible)),
		workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('gitTagManager')) {
				model.setConfig(readSettings());
			}
		}),
		new Disposable(detach),
		...registerCommands({ context, model, git, output, whenReady })
	);
	update();

	return { model, provider, whenReady };
}

export function deactivate(): void {
	// Everything is disposed through context.subscriptions.
}
