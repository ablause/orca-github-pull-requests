# Pull Requests for GitHub

Review pull requests without leaving [Orca](https://orca.dev): approve or request changes, send all unresolved review threads to an agent of the workspace at once without resolving them, and read the pull request's description in the panel, with its images and conversation. Orca's own pull request view sends you to GitHub to submit a review; this panel in the right sidebar does it in place, beside what stands between the pull request and the merge, its checks, files and commits.

![Pull Requests for GitHub: merge blockers struck through down to Ready to merge, beside the panel showing a pull request ready to merge](assets/cover.png)

It follows the focused workspace, so switching worktrees switches the pull request. One step back, the repository's pull requests and issues, with the ones your agents and bots named or asked you about marked where they stand. It reads GitHub through the GitHub CLI you already signed in to: there is no token to create.

## What you get

- **Status and merge.** One line says what blocks the merge, worst first: conflicts, failing checks, changes requested, work not pushed, out of date, checks running, review required, open conversations, or ready. The Merge button sits beside it, with the merge method, auto-merge, the admin bypass, draft and close one fold away.
- **Work GitHub does not have.** When the workspace on the pull request's branch holds commits not pushed or changes not committed, the status says so instead of ready, and Merge, auto-merge and the admin bypass ask you to confirm that you leave them out. **Push with agent** drafts the message that asks for them; **Source Control** opens Orca's own view to do it yourself. When everything is sent, nothing shows.
- **Stacked pull requests.** On a pull request of a [GitHub stack](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs), the panel lists the whole stack with the state of each one, and opens any of them. It never says ready while one below cannot merge, or has failing checks or changes requested that no branch rule requires solved, and names that one. GitHub merges the pull requests below along with the one you merge, so Merge first marks every pull request it takes and those that stay open, and the panel says merged only once GitHub has done it.
- **The conversation, images first.** The pull request's images as thumbnails, each opening full size with zoom and pan. Then the description, reviews with their threads (Reply, Resolve, Open file), pushes and events, and a form to comment, approve or request changes.
- **Checks, files and commits.** Failing checks first, each opening its log. Changed files with their diffs, each opening in Orca's editor.
- **What your agents talk about.** A pull request or an issue an agent of the workspace named, in its terminal or in a bot's chat, carries a **Mentioned** tag in the list. One it asks you about (Claude Code's `AskUserQuestion`) carries a **Question** tag that quotes it, from the moment it asks until you answer. A bot's home lists what its chat and terminals named first, never the pull requests of the config repository its folder sits in.
- **Fix with agent.** For a failing check, a merge conflict or the unresolved review threads, the panel drafts one message with the failing log lines or every unresolved thread, without resolving any of them, lets you edit it and pick an agent of the workspace, then pastes it into that agent's terminal.
- **Issues too.** An issue opens in the same panel with its labels, assignees, linked pull requests, images and conversation, and a form to comment, close or reopen it.
- **Anywhere in Orca.** Any pull request in the list opens in the panel, with **Check out in Orca** to start a worktree on its branch, or **Open agent** when an agent already works on it. With no repository focused, the panel lists your review requests, your pull requests and your issues.

## Install

Needs Orca 1.4.260 or newer and the [GitHub CLI](https://cli.github.com) signed in with `gh auth login` on the machine that runs Orca.

In Orca, open Settings, then Plugins, search for **Pull Requests for GitHub** and install it. Or from a terminal:

```sh
orca plugin install ablause/orca-github-pull-requests
```

Orca shows what the plugin may do and asks you to approve it. The panel appears as **GitHub** in the right sidebar.

## What it is allowed to do

The plugin runs its own code on your machine, as you, which Orca marks as **Full access**. Here is what that code does with it.

- **GitHub.** Every call goes through `gh` with your account, so the plugin sees what you can see on GitHub and acts with your permissions. It merges, comments, resolves threads or closes only when you press the button, and asks first for a merge.
- **Orca.** It reads your workspaces, their terminals and agents (`workspace:read`, `agent:read`) to follow the focused one. To find the pull requests your agents name, it reads what the focused workspace's terminals show (`terminal:read`) when an agent ends a turn and what a bot's chat says, and sends GitHub only the `owner/repo#number` references it found. It hears Claude Code's `AskUserQuestion` calls through Orca's tool hooks, and never changes or blocks them.
- **Your checkout.** It reads the state of the workspace's Git repository, without writing to it, fetching or taking a lock. It never commits or pushes.
- **Your terminals.** It types into a terminal (`terminal:send`) only when you press Send in Fix with agent or Push with agent, into the agent you picked. Check out in Orca runs `git fetch` and creates a worktree through Orca, or opens a terminal in the one already on the branch. Open agent and Check out in Orca switch to that tab (`workspace:write`).
- **Storage.** It keeps the questions agents asked in its own storage (`storage:own`), so one asked while you were away is still marked when you come back.

It sends nothing anywhere but GitHub, through `gh`, and keeps no analytics.

## Limits

- Tested on macOS. The panel has no network of its own: the worker downloads each image and hands it over inline, shrinking those over 700 KB with `sips`, which only macOS has. Elsewhere a large image shows as a link to GitHub, and so do videos.
- Merging goes through `gh` against the repository and never touches your checkout. A merge is refused when commits landed after the panel last loaded.
- The panel merges a stack but never creates, reorders or rebases one: when a branch lacks commits of the one below, it says so and leaves the rebase to you. Before a stacked merge or its auto-merge, it reads the stack again and stops if a pull request joined or left, or if a commit landed on one of those to merge. It follows the merge for two minutes, then leaves it to GitHub: refresh to see how it ended. Auto-merge covers the stack up to the pull request you enable it on. GitHub bypasses the rules only for the lowest pull request not merged yet, so the bypass is offered only there. The first 50 pull requests of a stack show. When GitHub cannot describe the stack, the panel says so and offers no merge for a pull request it knows to be in one; an ordinary pull request loads and merges as usual.
- Work not pushed is also looked for in the workspaces on the branches below in the stack. A branch that no workspace has checked out is not read: commits that exist only on it are not reported.
- The panel asks GitHub for the pull request's state every 15 seconds while checks run and every 60 seconds otherwise, only while it is visible, and every 15 minutes once the pull request is merged or closed. The full page is fetched again only when that state changed. A page that did not load, or that GitHub returned older than that state, is asked for again after 10 seconds, then less and less often, at least every two minutes. While GitHub cannot describe the pull request's stack, the page is asked for again at the same pace; Refresh asks at once. When GitHub's rate limit is reached, the plugin stops calling it until the limit resets.
- Work not pushed is read with `git` on this machine, never fetched. Nothing is said when it cannot be known: a workspace on another host, no workspace on the branch or one the panel has not looked up yet, or a rebase in progress. When `git` fails to list the commits or the changed files, or takes over five seconds for it, the panel shows the work it could still read; when it found none, Merge, auto-merge and the admin bypass say that the workspace could not be read and ask you to confirm. When commits were not pushed but cannot be compared with the pull request's, because the text they change is too large or some of the pull request's commits were not fetched here, the panel says that some may be missing, without a count. After a rebase onto a newer base, a commit whose neighbouring lines the base changed, commits squashed into one and an empty commit count as not pushed until you push. The warning can also show when the branch was rewritten from another computer and then fetched here, since this workspace still holds the commits it replaced. Merging stays possible: the warning only asks you to confirm. A commit pushed to any branch counts as sent, ignored files do not count, and a branch pushed by URL, as `gh pr checkout` sets up for a fork, is up to date once GitHub is next asked, within a minute.
- The timeline shows the last 150 events and the Files tab the first 300 files.
- A workspace on an SSH host or a paired Orca server shows the pull request of the branch Orca reports for it, looked up with `gh` on this machine in the GitHub repository of the workspace's project, so `gh` needs no sign-in on the remote host. Its folder is not read: a branch that pushes under another name or opens its pull request against a fork's parent finds none, a push shows at the next regular check, and Open file, Delete workspace and the Mentioned and Question tags read from its terminals, which need the folder, do not work there.
- Check out in Orca works for pull requests from branches of the same repository. A fork's pull request is refused, with the `gh pr checkout` command to use instead.
- A bare `#12` counts as a reference only inside a Git repository, and a one-digit `#7` only in a question, since "step #1" is prose more often than a reference.

## Develop

```sh
npm install
scripts/orca-types.sh .
npm run check
npm test
orca plugin dev watch .
```

`npm install` writes no symlinks (see `.npmrc`): Orca refuses a plugin folder that holds one, and `orca plugin dev watch .` loads this folder as it is.

## License

[MIT](LICENSE). The bundled Preact, htm and Lucide icons keep their own licenses, in `src/vendor`.
