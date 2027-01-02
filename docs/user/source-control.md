# Git, diffs and pull requests

## Connect an account

Install Git and sign in on the machine running your agents. Enable the host in **Settings → Source control & issues** and choose **Rescan**. Git clone, fetch and push need their own SSH or HTTPS credentials.

| Host            | Sign in                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub          | [`gh`](https://cli.github.com/) 2.81.0+ → `gh auth login`, a saved token or `GH_TOKEN`. For Enterprise use `--hostname` or `GH_ENTERPRISE_TOKEN` and `GH_HOST`.  |
| GitLab          | [`glab auth login`](https://gitlab.com/gitlab-org/cli)                                                                                                           |
| Forgejo / Gitea | `fj --host https://your-server auth add-token` or `gt auth login --host https://your-server` (gt 2.0+, including subpaths). Use full URLs with multiple servers. |
| Bitbucket       | [Cloud token](#bitbucket-tokens) or [Data Center](#bitbucket-data-center)                                                                                        |
| Azure DevOps    | `az extension add --name azure-devops` then `az login`                                                                                                           |
| GitCafe         | Saved token, `CAFE_TOKEN` and `CAFE_HOST`, or `cafe auth login --host https://git.cafe/api`                                                                      |
| Cursor Origin   | `origin auth login` then `origin auth setup-git` if push prompts                                                                                                 |
| TanStack Source | Saved token, `SRC_TOKEN` or `src auth login --web`                                                                                                               |

### Several GitHub accounts

Update all clients first. On web or desktop select a `gh` account per owner in **Source control & issues → GitHub** or per repository in project **Source control**. Saved tokens and `GH_TOKEN` override these choices. Otherwise T3 tries repository, owner, host, then active `gh` login.

Restart agent sessions after switching and verify the account before writing. Explicit provider credentials, external OpenCode, Copilot and Enterprise Server can use different logins. See [Copilot](./providers-copilot.md).

### Bitbucket tokens

In **Source control & issues → Bitbucket Cloud**, prefer a repository, project or workspace access token. Grant repository and PR read/write, pipeline read for logs or write for reruns. Publishing requires a workspace token with `repository:admin`.

For account-wide access, clear **Access token** first and use your Atlassian email and **Create an API token**. Review the preselected permissions and expiry. Server equivalents are `T3CODE_BITBUCKET_ACCESS_TOKEN` or `T3CODE_BITBUCKET_EMAIL` and `T3CODE_BITBUCKET_API_TOKEN`.

### Bitbucket Data Center

For version 8+, save the server's web URL including any subpath and a repository-write token from **Manage account → HTTP access tokens**. Use `PROJECT/repository` or `~user/repository`. Creating repositories needs project admin access.

## Show Git actions

On web and desktop enable **Settings → Appearance → Thread details → Git actions**. Canceling a push leaves completed commits and any accepted push in place.

## Start, clone, or publish a project

Choose **Add Project** to select a host or paste a Git URL. **New project** initializes a repository in the existing folder set in **Settings → Threads → Projects folder**, or under `~/.t3/projects` when that is empty. For a local repo without a remote, **Git actions → Publish Repository** adds `origin` and pushes your commits.

## Review turn changes

On web or desktop open **Diff** in the right panel. In the source picker choose **Latest turn** or **Turn** and a number. Select lines and leave comments, then send the collected feedback from the composer. These comments go to the agent.

- **Uncommitted** shows working changes. **Changes** compares against the base branch. **Commits** lists up to 100 recent local commits. Use the repository picker for [multi-repo projects](./multi-repo-projects.md).
- Search loaded files with `Cmd/Ctrl+F`. Change layout, colors or whitespace handling in **Settings → Diffs & pull requests**.
- Open workspace files from the diff or chat. Edits save automatically and require `filesystem:write` remotely. Outside files are read-only. Use **Open in panel** to keep a file beside chat.

## Create, review, and merge pull requests

Use **Git actions** to commit, push and open a PR. In **Pull requests**, draft comments stay local until submitted. **Load new commits** before submitting or merging if the branch changed. On mobile choose **Work on PR** to start a worktree on that branch.

- Enable **Settings → Source control & issues → Review guides**, then **Guide → Write guide** for a Claude, Codex or Grok Build walkthrough. Use **Rewrite guide** after pushes.
- To route PRs through another machine signed into the same account, enable **Settings → Environments → Pull request sharing** (**Pull request routing** on mobile) on both. Grant **Read and act** only to machines you control.

## Linked pull requests and watching

Manage PRs in **Linked items**. Ask the parent agent to watch a PR or toggle the eye in thread details. Required checks passing, failures, approval requests, reviews, comments, conflicts and merge or closure can wake the agent. Toggle off to stop watching without stopping the thread.

Watching also ends on merge, close, Stop, settlement, archive, ten consecutive comment-only wakes or eight consecutive read failures. Unsupported hosts can save links without tracking status.

## GitHub stacks

**Merge stack** includes every open layer below the selected PR. **Rebase stack** rewrites remote branches bottom-up and can restart checks. It leaves your checkout alone.

## Issues

Choose **Open issues** in the command palette and **Link to this thread** to track one. Remote writes require `source-control:write`. In **Settings → Source control & issues** connect:

- **Linear** with an API key and project teams. New issues default to the first team. Full URLs can reach other issues your account can access.
- **Jira Cloud** with site, email and [API token](https://id.atlassian.com/manage-profile/security/api-tokens), then bind projects. Service Management comments default to **Internal note**. Choose **Reply to customer** for a public reply.

### Issues in a thread's panel

A thread can also list its project's issues in its right panel: choose **Issues** in the thread's
details card, **Open Issues in panel** in the command palette, or right-click the thread and
choose **Open issues**. The tab opens on open issues, newest first, and remembers its filters for
that thread. Selecting an issue opens it in the same panel. The issues already linked to the
thread are listed above the project's issues, with their current state.

Right-click an issue to start a thread from it, add it to the composer, link it to the thread,
copy its link, or open it on the tracker. **Start thread** opens a draft in the issue's project with
the issue's key, title, and link in the composer. The issue is linked to the new thread when you
send its first message. **Start thread** and **Add to composer** are also in an opened issue's
header.

To label several issues at once, select them with their checkboxes, Cmd/Ctrl-click, or Shift-click
for a range, then use **Labels**. A label already on every selected issue comes off all of them;
any other label goes on all of them. Select all, or Cmd/Ctrl+A in the list, covers only the issues
loaded so far, and changing a filter clears the selection.

An opened GitHub issue lists its parent issue, its sub-issues with how many are completed, and
what it is blocked by and blocking. Select one to open it. In the issue list, a row names the open
issues blocking it and shows its sub-issue progress. GitHub Enterprise Server versions
without sub-issues or issue dependencies show none.

## Git Tree

**Git Tree** in a thread's details card, **Open Git Tree in panel** in the command palette, or
**Open Git Tree** when you right-click a thread, opens a tab in the thread's right panel that shows
local branches and the commit graph, and handles routine branch housekeeping. It works on the
thread's checkout, its worktree when it has one, so **Pull** and **Push** act on the thread's
branch. Branches show how far they are ahead of and
behind their upstream, and mark an upstream that was deleted on the remote as **gone** once you
run **Fetch & prune**. The graph covers local branches, their upstreams and the default branch,
200 commits at a time.

Merge and squash commits show the number of the pull request they landed, read from the default
merge message of GitHub, GitLab, Bitbucket, Azure DevOps and Forgejo. A commit whose message was
rewritten shows none.

**Pull** only fast-forwards the current branch. **Push** sets the upstream the first time and
never force-pushes; if the remote has commits you don't, pull first. Deleting a branch with
unmerged commits asks before force deleting it, and the current branch or one checked out in a
worktree can't be deleted.

**Clean Repo** starts a thread titled "Clean repo" in the project's main folder with the project's
default model, and sends it at once. By default its agent brings `main` or `master` up to date, removes local
branches and prunes remotes. It keeps branches that are unmerged or checked out in a worktree and
lists them, and if the folder has uncommitted changes it stops and tells you rather than stashing
or committing them.

**New thread** opens a new thread on the checked-out branch, and the button on a branch's row opens
one on that branch. You write its first message. The thread runs where the branch is checked out:
the project's main folder or the worktree that has it. A branch checked out nowhere first gets a
new worktree with that branch checked out, which needs source control write access.

To change what Clean Repo asks its agent to do, edit **Clean Repo prompt** under
**Settings → Source Control → Repositories**, for every project or just one. Clearing it restores
the default.

Git Tree refreshes when T3 Code sees the checkout's status change. Use its refresh button after
changing the repository from a terminal or another app. Git Tree is web and desktop only.

## Sibling repositories

When a project is a home for work spread over other repositories cloned beside it, in the same
parent folder, turn on **List sibling repositories** under **Settings → Source Control →
Repositories** for that project. A thread's Issues and Git Tree tabs then get a repository picker
listing the project's own repository and each Git repository beside it. Each tab keeps its own
choice. Repositories that are not cloned there do not appear.

Issues are read through a project, so picking a sibling repository that is not a project yet
offers **Add as project**, which adds it to the sidebar and lists its issues.

Git Tree on a sibling repository acts on that clone directly, on whatever branch it has checked
out. **Clean Repo** and **New thread** are available only when the sibling repository is also a
project in T3 Code, and their threads start in that project.

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so T3 Code clears `GIT_ASKPASS` for them. For a noninteractive helper, set both `GIT_ASKPASS` to the helper path and `T3CODE_GIT_PRESERVE_ASKPASS=1` on the host, then restart. This preserves only Git’s helper. SSH prompts and interactive Git Credential Manager dialogs stay disabled, including on Windows. See [service.env](./background-service.md#configure-the-service-environment).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
