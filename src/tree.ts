import {
	Event,
	EventEmitter,
	MarkdownString,
	ThemeColor,
	ThemeIcon,
	TreeDataProvider,
	TreeItem,
	TreeItemCollapsibleState
} from 'vscode';
import { absoluteTime, relativeTime } from './format';
import { TagModel, TagStatus } from './model';
import { CommitInfo, TagInfo } from './parse';

export interface CommitNode {
	readonly kind: 'commit';
	readonly commit: CommitInfo;
	readonly tags: readonly TagInfo[];
}

export interface TagNode {
	readonly kind: 'tag';
	readonly tag: TagInfo;
	readonly commit: CommitInfo;
}

export interface LoadMoreNode {
	readonly kind: 'more';
}

export type Node = CommitNode | TagNode | LoadMoreNode;

export function isCommitNode(value: unknown): value is CommitNode {
	return typeof value === 'object' && value !== null && (value as Node).kind === 'commit';
}

export function isTagNode(value: unknown): value is TagNode {
	return typeof value === 'object' && value !== null && (value as Node).kind === 'tag';
}

interface StatusLook {
	readonly icon: string;
	readonly color?: string;
	/** Short text shown next to the tag name. */
	readonly label: (remote: string) => string;
	/** Sentence shown in the tooltip. */
	readonly detail: (remote: string) => string;
}

const STATUS_LOOK: Record<TagStatus, StatusLook> = {
	synced: {
		icon: 'cloud',
		color: 'charts.green',
		label: remote => `on ${remote}`,
		detail: remote => `This tag is on ${remote}.`
	},
	local: {
		icon: 'cloud-upload',
		color: 'charts.yellow',
		label: () => 'local only',
		detail: remote => `This tag is only on this computer. Right-click it to push it to ${remote}.`
	},
	diverged: {
		icon: 'warning',
		color: 'charts.orange',
		label: remote => `differs on ${remote}`,
		detail: remote => `${remote} has a tag with this name on a different commit, so this one cannot be pushed.`
	},
	checking: {
		icon: 'loading~spin',
		label: remote => `checking ${remote}...`,
		detail: remote => `Checking whether this tag is on ${remote}...`
	},
	unknown: {
		icon: 'tag',
		label: () => '',
		detail: remote => `Whether this tag is on ${remote} has not been checked.`
	},
	noRemote: {
		icon: 'tag',
		label: () => 'no remote',
		detail: () => 'This repository has no remote, so the tag can only exist locally.'
	}
};

function themeIcon(id: string, color?: string): ThemeIcon {
	return color ? new ThemeIcon(id, new ThemeColor(color)) : new ThemeIcon(id);
}

/** One icon for a commit that sums up its tags: the most urgent status wins. */
function commitIcon(statuses: readonly TagStatus[]): ThemeIcon {
	if (statuses.length === 0) {
		return themeIcon('git-commit');
	}
	if (statuses.includes('diverged')) {
		return themeIcon('tag', STATUS_LOOK.diverged.color);
	}
	if (statuses.includes('local')) {
		return themeIcon('tag', STATUS_LOOK.local.color);
	}
	if (statuses.every(status => status === 'synced')) {
		return themeIcon('tag', STATUS_LOOK.synced.color);
	}
	return themeIcon('tag');
}

export class CommitTreeProvider implements TreeDataProvider<Node> {
	private readonly changeEmitter = new EventEmitter<void>();
	readonly onDidChangeTreeData: Event<void> = this.changeEmitter.event;

	constructor(private readonly model: TagModel) { }

	refresh(): void {
		this.changeEmitter.fire();
	}

	dispose(): void {
		this.changeEmitter.dispose();
	}

	getChildren(element?: Node): Node[] {
		const snapshot = this.model.snapshot;
		if (!snapshot) {
			return [];
		}
		if (!element) {
			const nodes: Node[] = snapshot.commits.map(commit => ({
				kind: 'commit',
				commit,
				tags: snapshot.tagsByCommit.get(commit.sha) ?? []
			}));
			if (snapshot.hasMore) {
				nodes.push({ kind: 'more' });
			}
			return nodes;
		}
		if (element.kind === 'commit') {
			return element.tags.map(tag => ({ kind: 'tag', tag, commit: element.commit }));
		}
		return [];
	}

	getTreeItem(node: Node): TreeItem {
		switch (node.kind) {
			case 'commit':
				return this.commitItem(node);
			case 'tag':
				return this.tagItem(node);
			case 'more':
				return this.loadMoreItem();
		}
	}

	private get remoteName(): string {
		return this.model.snapshot?.remote ?? 'the remote';
	}

	private commitItem(node: CommitNode): TreeItem {
		const { commit, tags } = node;
		const tagged = tags.length > 0;
		const item = new TreeItem(
			commit.subject || '(no commit message)',
			tagged ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None
		);
		// The id changes when a commit gets its first tag, so that it shows up expanded.
		item.id = `commit:${commit.sha}:${tagged ? 'tagged' : 'plain'}`;
		// Time first: in a narrow sidebar the end of the line is what gets cut off.
		item.description = [relativeTime(commit.date), commit.shortSha].filter(Boolean).join(' · ');
		item.contextValue = 'commit';
		item.iconPath = commitIcon(tags.map(tag => this.model.statusOf(tag)));

		const tooltip = new MarkdownString('', true);
		tooltip.appendMarkdown(`$(git-commit) \`${commit.shortSha}\`  `);
		tooltip.appendText([commit.author, absoluteTime(commit.date)].filter(Boolean).join(' · '));
		tooltip.appendMarkdown('\n\n');
		tooltip.appendText(commit.subject || '(no commit message)');
		for (const tag of tags) {
			const look = STATUS_LOOK[this.model.statusOf(tag)];
			tooltip.appendMarkdown(`\n\n$(${look.icon.replace('~spin', '')}) `);
			tooltip.appendText([tag.name, look.label(this.remoteName)].filter(Boolean).join(' — '));
		}
		item.tooltip = tooltip;
		return item;
	}

	private tagItem(node: TagNode): TreeItem {
		const { tag, commit } = node;
		const status = this.model.statusOf(tag);
		const look = STATUS_LOOK[status];
		const remote = this.remoteName;

		const item = new TreeItem(tag.name, TreeItemCollapsibleState.None);
		item.id = `tag:${commit.sha}:${tag.name}`;
		item.description = look.label(remote);
		item.contextValue = `tag.${status}`;
		item.iconPath = themeIcon(look.icon, look.color);

		const tooltip = new MarkdownString('', true);
		tooltip.appendMarkdown('$(tag) ');
		tooltip.appendText(tag.name);
		tooltip.appendMarkdown('\n\n');
		tooltip.appendText(look.detail(remote));
		tooltip.appendMarkdown('\n\n');
		tooltip.appendText(
			tag.annotated
				? ['Annotated tag', absoluteTime(tag.date)].filter(Boolean).join(' · ')
				: 'Lightweight tag'
		);
		if (tag.annotated && tag.message) {
			tooltip.appendMarkdown('\n\n');
			tooltip.appendText(tag.message);
		}
		item.tooltip = tooltip;
		return item;
	}

	private loadMoreItem(): TreeItem {
		const item = new TreeItem('Load more commits...', TreeItemCollapsibleState.None);
		item.id = 'load-more';
		item.contextValue = 'more';
		item.iconPath = themeIcon('ellipsis');
		item.command = { command: 'gitTagManager.loadMore', title: 'Load More Commits' };
		return item;
	}
}
