---
name: flexible-worktrees
description: "Start a BB thread on the Flexible Worktrees environment provider: a new branch, an existing branch, a pull request, or an existing checkout by path. Covers its environment inputs, settings, where worktrees go, sharing a checkout between threads, and what it refuses."
---

# Flexible Worktrees

Flexible Worktrees (provider id `flexible-worktrees`) gives a thread a Git worktree for a new branch, an existing branch, or a pull request, or attaches an existing checkout as-is. It needs a project with a Git checkout on the thread's machine.

## Starting a thread

Pass the target as JSON to `bb thread spawn`:

```sh
bb thread spawn --project <project-id> \
  --environment-provider flexible-worktrees \
  --environment-inputs '{"target":"new"}' \
  --prompt 'Fix the login redirect'
```

`--machine <id-or-name>` picks the machine; without it BB uses the project's remembered default. `bb environment providers --json` prints the inputs schema. BB checks the inputs before it creates the thread, and refuses invalid targets with the plugin's message (see "What it refuses").

## Targets

| Inputs | What launching does |
| --- | --- |
| `{"target":"new"}` | Creates a new branch in a new worktree, from the remote's freshly fetched default branch. BB names the branch from the thread's title. |
| `{"target":"new","branch":"feature/x","base":"main"}` | Same, with your branch name and base (a branch, tag, commit, or `origin/x`). Both fields are optional. The branch gets no upstream. |
| `{"target":"branch","branch":"feature/x"}` | Attaches the worktree that already has `feature/x` checked out. Otherwise it creates a worktree for the local branch (fast-forwarded to its upstream unless `"fastForward":false`), or fetches and tracks the remote branch. |
| `{"target":"branch","branch":"x","remote":"upstream","localName":"x-upstream"}` | Tracks `upstream/x` under another local name, for when a local `x` already tracks something else. |
| `{"target":"pr","number":123}` | Fetches the PR head into a new detached worktree for review, from the remote that hosts the PR (forks too). |
| `{"target":"pr","number":123,"checkout":"branch"}` | Checks out a same-repository PR's branch so you can push. Needs `gh` signed in. |
| `{"target":"path","path":"~/dev/other-clone"}` | Attaches that checkout exactly as it is. Use the checkout's root, as an absolute or `~/` path. |

`remote` defaults to `origin`, else the only remote. Any target that creates a worktree also accepts `"location":{"root":"~/wt/{repo}","folder":"x"}`, which overrides the parent directory (template variables allowed) or the folder name (one literal name) for this thread only.

## Attach or create

- Create a worktree (`new`, `branch`, `pr`) for work that needs its own branch and files, such as parallel tasks or reviews.
- Attach (`path`, or a branch that's already checked out) to work in a checkout that already exists. The plugin makes no Git changes there and never owns the files.
- Threads that attach the same path in one project share one BB environment. The first thread creates it and later ones join it, so they edit the same files at the same time. Use separate worktrees when threads need isolation.

## Where worktrees go

The `pathTemplate` setting is the full destination, including the folder name. The default is `~/worktrees/{pathKey}`, where `{pathKey}` is BB's launch key (the thread's ID for a new thread). Read the current value with `bb plugin config flexible-worktrees` instead of assuming one. For example, `~/dev/worktrees/{repo}/{pathKey}` keeps every repository's worktrees under `~/dev/worktrees/<repo>/`. Variables: `{repo}`, `{repoPath}`, `{checkoutParent}`, `{branch}`, `{pathKey}`. `projectOverrides` maps BB project IDs or remote identities (such as `github.com/org/*`) to their own templates.

## Preparing a new worktree

For each worktree it creates, the plugin runs these steps once, before the thread starts:

1. If `.gitmodules` exists and `initSubmodules` is on (the default), it initializes submodules.
2. If the repository tracks a `.worktreeinclude` file (gitignore patterns), it copies the matching untracked, ignored files (such as `.env`) from the project's checkout. Existing files are never replaced.

BB then runs the repository's `.bb-env-setup.sh` in the new worktree. Failed provisioning steps are logged and don't stop the launch; a failed setup script does. Attached checkouts get none of these steps.

## What it refuses

- A destination folder that already exists. A folder made from the template gets `-2`, `-3`… instead, but an explicit `location.folder` that exists is refused.
- A `new` branch name that already exists locally. Use the `branch` target.
- A `path` that is a subdirectory or isn't a Git checkout.
- A `path` that another provider's BB environment manages or already uses in this project. Use that environment instead (`bb thread spawn --environment <id>`).
- Different inputs on a retry of a launch that already created its worktree.

## Cleanup

The plugin never deletes worktrees or branches, including when threads are archived or environments deleted. `bb environment delete <id>` runs `.bb-env-teardown.sh` in worktrees the plugin created, but keeps the files. Remove a worktree yourself with `git worktree remove <path>` when you're done with it.
