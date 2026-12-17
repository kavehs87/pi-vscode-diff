# pi-vscode-diff

A [Pi](https://pi.dev) extension: run `/diff` and see the changes your **last
prompt** made to the working tree as side-by-side diffs in **VS Code**.

If the last prompt changed nothing (or there is no prompt snapshot — e.g. right
after a pi restart), `/diff` falls back to the **last commit's** diff.

## Install

```sh
pi install /path/to/pi-vscode-diff      # local path, loaded in place
# or, from a checkout:
pi install ./pi-vscode-diff
```

Then `/reload` in any open pi session.

## Usage

| Command | Shows |
|---|---|
| `/diff` | changes from the last prompt (fallback: last commit) |
| `/diff prompt` | prompt changes only — no commit fallback |
| `/diff worktree` (alias `wt`) | all current uncommitted changes vs `HEAD` |
| `/diff commit` (aliases `head`, `last`) | the last commit's changeset (`HEAD^..HEAD`) |

The subcommand is tab-completable.

Each changed file opens as a `code -r --diff <before> <after>` tab (the window
is reused if VS Code is already open). Added files show an empty left side,
deleted files an empty right side.

## How it works

At the start of every prompt the extension snapshots the working tree:

- `git stash create` captures the tracked files' content as a dangling commit.
  The working tree and the real git index are **never modified**.
- Every untracked, non-ignored file is recorded with its blob hash
  (`git hash-object -w`, capped at 5,000 files), so edits to files that were
  already untracked — e.g. files the agent created in an earlier prompt — are
  detected too.

`/diff` then diffs against that snapshot and opens the results in VS Code.
A file the agent staged after the prompt (e.g. `git add` on one it created
mid-prompt) is diffed against its real pre-prompt content, not against nothing.

## Requirements

- A git work tree.
- The VS Code CLI: `code` on `PATH`, or the macOS app bundle at
  `/Applications/Visual Studio Code.app/…`. If neither is found, `/diff`
  tells you how to install the shell command.

## Limitations

- The snapshot is per-session and in memory. After `/reload`, `/new`,
  `/resume`, or a pi restart there is no prompt snapshot, so `/diff` shows the
  last commit instead.
- Untracked files above the 5,000-file hash cap are tracked by path only:
  edits to a pre-existing untracked file are not detected in that window
  (brand-new files are always detected).
- Changes made outside pi between prompts are indistinguishable from the
  agent's changes (the snapshot is taken at prompt start, whatever the state).
- At most 64 files are opened per `/diff` run (sorted by path; the rest are
  reported as skipped). Side-by-side content is staged in a temp directory
  under `$TMPDIR`; leftovers older than 24 hours are pruned automatically.

## Test

```sh
npm test        # scripts/smoke-test.mjs — mock pi + stub `code` CLI, no model needed
```

The smoke test builds a scratch git repo, drives `before_agent_start` and the
`/diff` handler directly, and asserts the exact `--diff` pairs the stubbed
`code` CLI receives (including untracked-edit and delete detection, the
commit fallback, the root-commit empty-tree case, and error paths).