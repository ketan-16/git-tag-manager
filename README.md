# Git Tag Manager

A small, focused view for tagging releases. It lists the commits of the branch you have checked out, shows the tags on them, tells you whether each tag has reached the remote, and lets you tag, or tag and push, with a right-click.

It is for people who release by pushing Git tags and do not want to type `git tag` and `git push origin <tag>` in a terminal every time.

<img src="images/commit-menu.png" width="489" alt="The Git Tag Manager view: a list of commits with their tags, and the right-click menu of a commit offering Tag and Tag and Push to Remote">

## What you get

- **Its own section in the Activity Bar**, with one list: the commits of the current branch. No files, no diffs, no graph.
- **Tags shown under their commit**, each with a small icon that says where it is:

  | Icon | Meaning |
  | --- | --- |
  | Cloud (green) | The tag is on the remote. |
  | Cloud with arrow (yellow) | The tag is only on this computer. |
  | Warning (orange) | The remote has a tag with this name on a different commit. |

- **Right-click a commit** to create a tag:
  - **Tag...** creates the tag locally.
  - **Tag and Push to Remote...** creates it and pushes it.
- **Right-click a local-only tag** and choose **Push Tag to Remote**. Only that tag is pushed. The extension never runs `git push --tags`, so a forgotten local tag cannot trigger a release by accident.

  <img src="images/tag-menu.png" width="489" alt="The right-click menu of a tag that is only local: Push Tag to Remote, Delete Local Tag, Copy Tag Name">

- **The list follows your branch.** Switch branches the way you always do and the list changes with it. The branch name is shown in the view title.

## Tag naming

The first time you create a tag you are asked how you name your tags:

- **Free text** (the default): you type any name each time, for example `release-2026-12` or `prod`.
- **Semantic version**: you pick the next **patch**, **minor** or **major** version, for example `v1.0.1`. The suggestions continue from the highest version tag that exists, locally or on the remote. You choose the prefix (`v` by default, or none), and you can still type another name when you need to.

<img src="images/version-picker.png" width="626" alt="Choosing the next version: v1.4.2 Patch, v1.5.0 Minor, v2.0.0 Major, or another name">


Change your answer at any time with **Git Tag Manager: Configure Tag Naming...** (also in the view's `...` menu) or in Settings.

After the name you can type a message. With a message the tag is an annotated tag; leave it empty for a lightweight tag.

## Using it

1. Open a folder that contains a Git repository.
2. Click the Git Tag Manager icon in the Activity Bar.
3. Right-click a commit and choose **Tag...** or **Tag and Push to Remote...**. The tag button in the view title tags the latest commit.

To push a tag later, right-click it and choose **Push Tag to Remote**, or use the cloud button that appears when you point at the tag.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `gitTagManager.tagNaming` | `freeText` | `freeText` or `semver`. |
| `gitTagManager.semverPrefix` | `v` | Text before the version number in `semver` mode. Leave empty for `1.0.1`. |
| `gitTagManager.askForMessage` | `true` | Ask for an optional tag message. Turn off to always create lightweight tags. |
| `gitTagManager.remote` | `origin` | The remote that tags are pushed to and checked against. |
| `gitTagManager.checkRemote` | `true` | Check which tags are on the remote, so each tag can show its status. |
| `gitTagManager.maxCommits` | `200` | How many commits to list. **Load more commits** at the end of the list shows older ones. |

## Commands

These are in the Command Palette, so you can give them keyboard shortcuts:

- **Git Tag Manager: Tag Latest Commit...**
- **Git Tag Manager: Tag Latest Commit and Push to Remote...**
- **Git Tag Manager: Configure Tag Naming...**
- **Git Tag Manager: Refresh**

## Good to know

**How does it know what is on the remote?** It runs `git ls-remote --tags` for your remote when the view opens, when you press Refresh, and when a tag appears that it has not seen before. If the remote cannot be reached, tags are shown without a status and a note explains why; creating and pushing tags still works.

**How does it push?** Through VS Code's built-in Git, so sign-in works the way it does for your normal pushes. The command is `git push <remote> refs/tags/<name>`. If you have turned on `push.followTags` in your Git configuration, Git also sends annotated tags on earlier commits; that is Git's behaviour, not something this extension adds.

**What if the commit is not on the remote yet?** You are asked whether to push the branch as well, or only the tag. Pushing only the tag sends the commit to the remote without moving any branch there.

**What does deleting do?** **Delete Local Tag...** removes the tag from your computer only. A tag on the remote stays there.

**Does it move or overwrite tags?** No. If the remote has a tag with the same name on another commit, the tag is flagged and no push is offered.

**Is it fast?** It reads the commit list and the tags with two Git commands, only while the view is visible, and caches what it learned from the remote. It has no dependencies and does nothing until you open the view.

**Privacy.** No telemetry. The only network access is Git talking to your own remote.

## Requirements

- VS Code 1.90 or newer, with the built-in Git extension enabled.
- Git installed.
- A local, trusted workspace.

## License

MIT
