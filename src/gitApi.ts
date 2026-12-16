/**
 * The parts of the built-in Git extension's API (version 1) that this extension uses.
 * Full definition: https://github.com/microsoft/vscode/blob/main/extensions/git/src/api/git.d.ts
 */

import type { Event, Uri } from 'vscode';

export interface GitExtension {
	readonly enabled: boolean;
	readonly onDidChangeEnablement: Event<boolean>;
	getAPI(version: 1): API;
}

export type APIState = 'uninitialized' | 'initialized';

export interface API {
	readonly state: APIState;
	readonly onDidChangeState: Event<APIState>;
	readonly git: { readonly path: string };
	readonly repositories: Repository[];
	readonly onDidOpenRepository: Event<Repository>;
	readonly onDidCloseRepository: Event<Repository>;
	getRepository(uri: Uri): Repository | null;
}

export interface Repository {
	readonly rootUri: Uri;
	readonly state: RepositoryState;
	readonly ui: RepositoryUIState;
	/** Runs `git push [-u] [remote] [ref]` with VS Code's own credential handling. */
	push(remoteName?: string, branchName?: string, setUpstream?: boolean): Promise<void>;
}

export interface RepositoryState {
	readonly HEAD: Branch | undefined;
	readonly remotes: Remote[];
	readonly onDidChange: Event<void>;
}

export interface RepositoryUIState {
	readonly selected: boolean;
	readonly onDidChange: Event<void>;
}

export interface Branch {
	readonly name?: string;
	readonly commit?: string;
	readonly upstream?: { readonly remote: string; readonly name: string };
}

export interface Remote {
	readonly name: string;
	readonly fetchUrl?: string;
	readonly pushUrl?: string;
}
