import { execFile } from 'child_process';
import * as path from 'path';
import { CommitInfo, LOG_FORMAT, TAG_FORMAT, TagInfo, parseLog, parseTags } from './parse';

const LOCAL_TIMEOUT_MS = 30_000;
const NETWORK_TIMEOUT_MS = 30_000;

export class GitCommandError extends Error {
	constructor(
		readonly args: readonly string[],
		readonly exitCode: number | string | undefined,
		readonly stderr: string,
		readonly timedOut: boolean
	) {
		super(timedOut ? `git ${args[0]} timed out` : `git ${args[0]} failed`);
		this.name = 'GitCommandError';
	}
}

/**
 * Turns a failed Git call into one line for the user. Works for our own errors and for
 * the errors thrown by the built-in Git extension, which also carry `stderr`.
 */
export function describeGitError(error: unknown): string {
	if (error instanceof GitCommandError && error.timedOut) {
		return 'Git did not answer in time.';
	}
	const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string' ? (error as { stderr: string }).stderr : '';
	const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
	const important =
		lines.find(line => /\[(remote )?rejected\]/.test(line)) ??
		lines.find(line => /^(fatal|error|remote: error):/i.test(line)) ??
		lines[lines.length - 1];
	if (important) {
		return important.replace(/^(fatal|error):\s*/i, '');
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * Thin wrapper around the Git command line. Every call passes its arguments as an array
 * (no shell), never waits for input, and gives up after a timeout.
 */
export class Git {
	constructor(
		private readonly gitPath: () => string,
		private readonly trace: (message: string) => void
	) { }

	private run(cwd: string, args: string[], timeoutMs: number = LOCAL_TIMEOUT_MS): Promise<string> {
		return new Promise((resolve, reject) => {
			const started = Date.now();
			execFile(
				this.gitPath(),
				args,
				{
					cwd,
					encoding: 'utf8',
					maxBuffer: 64 * 1024 * 1024,
					timeout: timeoutMs,
					windowsHide: true,
					env: {
						...process.env,
						// Fail instead of waiting for a password or an editor that nobody can see.
						GIT_TERMINAL_PROMPT: '0',
						GIT_EDITOR: 'true',
						LC_ALL: 'en_US.UTF-8',
						LANG: 'en_US.UTF-8'
					}
				},
				(error, stdout, stderr) => {
					const elapsed = Date.now() - started;
					if (error) {
						this.trace(`git ${args[0]} failed after ${elapsed} ms: ${String(stderr).trim() || error.message}`);
						reject(new GitCommandError(args, error.code ?? undefined, String(stderr), error.killed === true));
						return;
					}
					this.trace(`git ${args[0]} took ${elapsed} ms`);
					resolve(stdout);
				}
			);
		});
	}

	/** The newest `limit` commits reachable from HEAD. Empty when the branch has no commits yet. */
	async log(cwd: string, limit: number): Promise<CommitInfo[]> {
		try {
			const stdout = await this.run(cwd, [
				'-c', 'log.showSignature=false',
				'log', '-n', String(limit), '--encoding=UTF-8', `--format=${LOG_FORMAT}`, 'HEAD', '--'
			]);
			return parseLog(stdout);
		} catch (error) {
			if (await this.hasCommits(cwd)) {
				throw error;
			}
			return [];
		}
	}

	private async hasCommits(cwd: string): Promise<boolean> {
		try {
			await this.run(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
			return true;
		} catch {
			return false;
		}
	}

	async tags(cwd: string): Promise<TagInfo[]> {
		return parseTags(await this.run(cwd, ['for-each-ref', `--format=${TAG_FORMAT}`, 'refs/tags']));
	}

	/** Raw output of `git ls-remote --tags`. This is the only call that needs the network. */
	lsRemoteTags(cwd: string, remote: string): Promise<string> {
		return this.run(cwd, ['ls-remote', '--tags', remote], NETWORK_TIMEOUT_MS);
	}

	/** Creates an annotated tag when a message is given, a lightweight tag otherwise. */
	async createTag(cwd: string, name: string, sha: string, message?: string): Promise<void> {
		const args = message ? ['tag', '-a', '-m', message, name, sha] : ['tag', name, sha];
		await this.run(cwd, args);
	}

	async deleteTag(cwd: string, name: string): Promise<void> {
		await this.run(cwd, ['tag', '-d', name]);
	}

	/** The directory that holds the refs: `.git`, or the main repository's `.git` when inside a worktree. */
	async commonDir(cwd: string): Promise<string> {
		const stdout = await this.run(cwd, ['rev-parse', '--git-common-dir']);
		return path.resolve(cwd, stdout.trim());
	}

	/** Whether any branch we know of on the remote already contains the commit. */
	async isCommitOnRemote(cwd: string, sha: string, remote: string): Promise<boolean> {
		const stdout = await this.run(cwd, ['for-each-ref', '--count=1', '--contains', sha, `refs/remotes/${remote}`]);
		return stdout.trim().length > 0;
	}
}
