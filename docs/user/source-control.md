# Git, diffs and pull requests

## Open a pull request from another app

A task tracker or other app can open a GitHub pull request in the T3 Code desktop review panel:

```text
t3code://review?pr=owner/repo/123
```

The `pr` parameter also accepts a full GitHub pull request URL. Encode it with
`encodeURIComponent` when building the link. T3 Code must have a project for that repository
on a connected machine, with GitHub access configured there. Opening the link does not check
out code, create a thread, or start an agent. This link requires a desktop version that supports
the `review` action.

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

With more than one `gh` login on a host, pick a login per repository owner (such as your company's organization) under **Settings → Source control & issues → GitHub**, and per repository in a project's **Source control** settings. A repository's choice wins over its owner's, then the host's default account; with none of these, T3 Code uses the active `gh` login. Choices are set on web and desktop.

T3 Code never replaces a chosen login with another one. If `gh` no longer holds it, GitHub work for that repository fails, including its issues, new agent turns there are refused, and T3 Code pushes nothing. Sign in to it again with `gh auth login`, or choose another account. Signing in makes that login `gh`'s active one, so run `gh auth switch` afterwards if your other projects rely on a different one. T3 Code remembers a token for up to five minutes: after you sign a login out or revoke it, that login's old token can still be tried until then, but never another login's.

An account chosen for an owner or repository also wins over a saved token, the GitHub App sign-in, `GH_TOKEN` on the server, and a provider instance's own `GH_TOKEN` or `GITHUB_TOKEN`. The host's default account does not: a saved token or `GH_TOKEN` still wins over it. To restrict a project to one account, choose the account for its owner or repository. Turning a GitHub host off stops T3 Code's own requests to it, not the login agents get.

The choice covers T3 Code's own GitHub reads and writes, pushes made from T3 Code, and agents:

- Codex, Claude, Grok Build, Antigravity, OpenCode, Pi, Muse, Kiro, and ACP registry agents get the chosen login's token as `GH_TOKEN` on github.com and GHE.com, so `gh` in their session acts as that account. A changed choice or a new sign-in applies from the next turn. A turn that is already running, including messages that steer it, keeps the login it started with, and background work keeps its account's old token until it ends.
- OpenCode 2, external OpenCode servers, and GitHub Copilot without `COPILOT_GITHUB_TOKEN` cannot be given a login. T3 Code refuses their turns on github.com and GHE.com in a repository whose owner or repository has a chosen account. Use another provider there, or clear the choice. With only a default account for the host, they run with their own credentials.
- On GitHub Enterprise Server, agents and pushes keep `gh`'s login for that host.
- An agent follows the choice for the project's repository. If that has none, it follows the choice for any other repository among the checkout's remotes, or the one its `GH_REPO` names.
- A push follows the choice for the repository it goes to, then the project's.
- A remote that pushes to several repositories needs one account for all of them; otherwise T3 Code refuses the push.
- While the server's settings file cannot be read, GitHub work and agents fail rather than run without your choices.
- `git` follows the choice only where it asks `gh` for credentials (`gh auth setup-git`). SSH keys and other credential helpers, such as the macOS keychain, keep their own identity. So do clones and fetches made by T3 Code.

This decides which login T3 Code hands out. It does not isolate the computer: an agent with shell access can still reach other logins stored there.

Update the server and every connected client before using these choices: an older client can drop them when it changes a host's account.

### Bitbucket tokens

In **Source control & issues → Bitbucket Cloud**, prefer a repository, project or workspace access token. Grant repository and PR read/write, pipeline read for logs or write for reruns. Publishing requires a workspace token with `repository:admin`.

For account-wide access, clear **Access token** first and use your Atlassian email and **Create an API token**. Review the preselected permissions and expiry. Server equivalents are `T3CODE_BITBUCKET_ACCESS_TOKEN` or `T3CODE_BITBUCKET_EMAIL` and `T3CODE_BITBUCKET_API_TOKEN`.

### Bitbucket Data Center

For version 8+, save the server's web URL including any subpath and a repository-write token from **Manage account → HTTP access tokens**. Use `PROJECT/repository` or `~user/repository`. Creating repositories needs project admin access.

## Show Git actions

On web and desktop enable **Settings → Appearance → Thread details → Git actions**. Canceling a push leaves completed commits and any accepted push in place.

## Start, clone, or publish a project

Choose **Add Project** to select a host or paste a Git URL. **New project** initializes a repository under `~/.t3/projects`. For a local repo without a remote, **Git actions → Publish Repository** adds `origin` and pushes your commits.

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

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so T3 Code clears `GIT_ASKPASS` for them. For a noninteractive helper, set both `GIT_ASKPASS` to the helper path and `T3CODE_GIT_PRESERVE_ASKPASS=1` on the host, then restart. This preserves only Git’s helper. SSH prompts and interactive Git Credential Manager dialogs stay disabled, including on Windows. See [service.env](./background-service.md#configure-the-service-environment).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
