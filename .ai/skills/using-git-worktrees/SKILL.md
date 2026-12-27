---
name: using-git-worktrees
description: Use when starting feature work that needs isolation from current workspace or before executing implementation plans - ensures an isolated workspace exists via native tools or git worktree fallback
---

# Using Git Worktrees

## Overview

Ensure work happens in an isolated workspace. Prefer your platform's native worktree tools. Fall back to manual git worktrees only when no native tool is available.

**Core principle:** Detect existing isolation first. Then use native tools. Then fall back to git. Never fight the harness.

**Announce at start:** "I'm using the using-git-worktrees skill to set up an isolated workspace."

## Step 0: Detect Existing Isolation

**Before creating anything, check if you are already in an isolated workspace.**

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
BRANCH=$(git branch --show-current)
```

**Submodule guard:** `GIT_DIR != GIT_COMMON` is also true inside git submodules. Before concluding "already in a worktree," verify you are not in a submodule:

```bash
# If this returns a path, you're in a submodule, not a worktree — treat as normal repo
git rev-parse --show-superproject-working-tree 2>/dev/null
```

**If `GIT_DIR != GIT_COMMON` (and not a submodule):** You are already in a linked worktree. Skip to Step 2 (Project Setup). Do NOT create another worktree.

Report with branch state:
- On a branch: "Already in isolated workspace at `<path>` on branch `<name>`."
- Detached HEAD: "Already in isolated workspace at `<path>` (detached HEAD, externally managed). Branch creation needed at finish time."

**If `GIT_DIR == GIT_COMMON` (or in a submodule):** You are in a normal repo checkout.

Has the user already indicated their worktree preference in your instructions? If not, ask for consent before creating a worktree:

> "Would you like me to set up an isolated worktree? It protects your current branch from changes."

Honor any existing declared preference without asking. If the user declines consent, work in place and skip to Step 2.

## Step 1: Create Isolated Workspace

Record the source commit with `SOURCE_HEAD=$(git rev-parse HEAD)` before
creating a worktree. For a plan spanning multiple repositories, do this
in each repo and use the same branch name where available.

### 1a. Native Worktree Tools (preferred)

Use the host's worktree tool when available. In the new checkout confirm
`git merge-base --is-ancestor "$SOURCE_HEAD" HEAD` succeeds before setup.
If the new branch is behind the source, fast-forward the clean new branch
with `git merge --ff-only "$SOURCE_HEAD"`. If the histories diverge or the
user requested a different base, resolve the choice before editing.
Then skip to Step 2.

### 1b. Git Worktree Fallback

If no native tool is available, tell the user which checkout will receive
edits. The host's diff and PR controls may still show the original checkout.

#### Directory Selection

Follow this priority order. Explicit user preference always beats observed filesystem state.

1. **Check your instructions for a declared worktree directory preference.** If the user has already specified one, use it without asking.

2. **Check for an existing project-local worktree directory:**
   ```bash
   ls -d .worktrees 2>/dev/null     # Preferred (hidden)
   ls -d worktrees 2>/dev/null      # Alternative
   ```
   If found, use it. If both exist, `.worktrees` wins.

3. **If there is no other guidance available**, default to `.worktrees/` at the project root.

#### Safety Verification (project-local directories only)

Set `LOCATION` to the chosen directory. From the repository root check
that exact directory, including the trailing slash for directory rules.

```bash
git check-ignore -q -- "${LOCATION%/}/"
```

If the project-local directory isn't ignored, add the chosen path to
`.gitignore` and recheck before creating anything there.

#### Create the Worktree

```bash
WORKTREE_PATH="${LOCATION%/}/$BRANCH_NAME"
git worktree add -b "$BRANCH_NAME" "$WORKTREE_PATH" "$SOURCE_HEAD" &&
  cd -- "$WORKTREE_PATH"
```

**Sandbox fallback:** If `git worktree add` fails with a permission error (sandbox denial), tell the user the sandbox blocked worktree creation and you're working in the current directory instead. Then run setup and baseline tests in place.

## Step 2: Project Setup

Run the detector from the new checkout root. It checks `packageManager`
and the lockfile. Resolve conflicting signals before installing.

```bash
node .ai/skills/using-git-worktrees/scripts/detect-package-manager.mjs .
```

This template uses `pnpm install --frozen-lockfile`. If it fails, diagnose
the failure before changing the lockfile.

### CodeGraph (best effort)

In this repository `pnpm install` also initializes/syncs the **current
checkout's** CodeGraph index (`prepare` runs `.ai/setup-codegraph.mjs`). pnpm
skips `prepare` when it reports dependencies already up to date (an existing
worktree or the main checkout), so if the install printed that — or you
skipped it — run the setup yourself:

```bash
pnpm run codegraph:setup
```

Each checkout owns its ignored `.codegraph/`; never copy or symlink another
checkout's index. The script checks the local `.codegraph/codegraph.db`, not
`codegraph status`: path lookup can fall back to a parent checkout's index,
and `.worktrees/` sits inside the main checkout. `init --yes` builds a missing
index without prompts; an existing one (including after an interrupted build)
needs `sync`. Failure is non-blocking — the script warns and continues; do not
install/upgrade CodeGraph globally or restart the agent/MCP as part of setup.

For MCP queries always pass this absolute checkout root
(`git rev-parse --show-toplevel`) as `projectPath`. The running server
discovers a newly initialized local index on the next call. Cross-project
`projectPath` queries have no watcher: before a batch of structural queries,
run `pnpm exec codegraph sync` in that checkout (again after edits). If the
local DB is absent, sync fails, or results warn of another worktree or stale
files, use Read/Search rather than relying on that graph.

### Local docs

This project gitignores `docs/`, so a new worktree has none of the specs and
plans written in the main checkout. Pass them by absolute path — including
as `PLAN_FILE` to the execution skills' scripts — and never copy, symlink,
or commit them into the worktree. Anything you write under the worktree's
own `docs/` exists only there; finishing-a-development-branch moves it back
to the main checkout before removing the worktree.

## Step 3: Verify Clean Baseline

Run `pnpm test` for the baseline. Use `pnpm run verify` for completion.

**If tests fail:** Report failures, ask whether to proceed or investigate.

**If tests pass:** Report ready.

### Report

```
Worktree ready at <full-path>
Tests passing (<N> tests, 0 failures)
Ready to implement <feature-name>
```

## Quick Reference

| Situation | Action |
|-----------|--------|
| Already in linked worktree | Skip creation (Step 0) |
| In a submodule | Treat as normal repo (Step 0 guard) |
| Native worktree tool available | Use it (Step 1a) |
| No native tool | Git worktree fallback (Step 1b) |
| `.worktrees/` exists | Use it (verify ignored) |
| `worktrees/` exists | Use it (verify ignored) |
| Both exist | Use `.worktrees/` |
| Neither exists | Check instruction file, then default `.worktrees/` |
| Directory not ignored | Ignore the chosen path and recheck |
| Permission error on create | Sandbox fallback, work in place |
| Tests fail during baseline | Report failures + ask |

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'm obviously not in a worktree — no need to check" | Run Step 0. Harness-created isolation and submodules both fool eyeballing; the detection commands settle it. |
| "`git worktree add` is quicker than hunting for a native tool" | A native tool (e.g. `EnterWorktree`) owns placement, branching, and cleanup. Bypassing it is the #1 mistake — it creates phantom state your harness can't see or manage. |
| "The worktree directory is surely ignored already" | Run `git check-ignore`. An unignored worktree directory commits the whole tree into the repo. |
| "Any directory name works" | Explicit instructions beat an existing project-local directory, which beats the `.worktrees/` default. |
| "The workspace is fresh — baseline tests can wait" | A dirty baseline makes every later failure ambiguous. Run the tests now; proceeding past failures is your human partner's call. |
