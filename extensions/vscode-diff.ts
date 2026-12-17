/**
 * pi-vscode-diff — `/diff`: review what your last prompt changed, in VS Code.
 *
 * How it works:
 *  - At the start of every prompt (`before_agent_start`) the extension
 *    snapshots the git working tree:
 *      * `git stash create` captures the tracked files' content (a dangling
 *        commit; the working tree and the real index are never touched),
 *      * every untracked, non-ignored file is recorded with its blob hash
 *        (`git hash-object -w`), capped at 5,000 files.
 *  - `/diff` computes everything that changed since that snapshot — modified,
 *    added, deleted, including edits to files that were already untracked —
 *    and opens each one as a side-by-side diff in VS Code
 *    (`code -r --diff <old> <new>`).
 *  - If no snapshot exists (pi restarted, extension loaded mid-session) or the
 *    last prompt changed nothing, it falls back to the last commit's diff
 *    (`HEAD^..HEAD`).
 *
 * Usage:
 *   /diff            changes from the last prompt (fallback: last commit)
 *   /diff prompt     force prompt mode (no commit fallback)
 *   /diff worktree   all current uncommitted changes vs HEAD
 *   /diff commit     the last commit's changeset
 *
 * Requirements: a git work tree, and the VS Code CLI (`code` on PATH, or the
 * macOS app bundle).
 *
 * Limitations:
 *  - The snapshot lives in memory for the session; after `/reload`, `/new`,
 *    `/resume`, or a pi restart there is no prompt snapshot and `/diff` shows
 *    the last commit instead.
 *  - Untracked files above the hash cap are tracked by path only: edits to a
 *    pre-existing untracked file are not detected in that window.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_TIMEOUT_MS = 10_000;
const MAX_UNTRACKED_HASHED = 5_000;
const HASH_CHUNK = 400;
const MAX_OPEN = 64;
const TMP_PREFIX = "pi-vscode-diff-";
const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CODE_APP_BIN = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
const MAX_BUFFER = 64 * 1024 * 1024;

type ChangeStatus = "M" | "A" | "D";

type Change = {
	status: ChangeStatus;
	path: string; // repo-root relative
	blob?: string; // baseline blob sha, for untracked-origin changes
};

type Snapshot = {
	repoRoot: string;
	baseline: string; // stash commit sha | HEAD sha | empty tree
	untracked: Map<string, string>; // path -> blob sha ("" when not hashed)
	ts: number;
};

type GitResult = { code: number; stdout: string; stderr: string };

type DiffMode = "prompt" | "worktree" | "commit";

const execFileBuf = promisify(execFile) as unknown as (
	command: string,
	args: string[],
	options: { cwd: string; maxBuffer: number; encoding: "buffer"; timeout?: number },
) => Promise<{ stdout: Buffer }>;

async function git(pi: ExtensionAPI, args: string[], cwd?: string): Promise<GitResult> {
	try {
		const r = await pi.exec("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
		return { code: r.code ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
	} catch (err) {
		return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
	}
}

/** NUL-separated list (git -z), dropping empty and newline-in-name paths. */
function zList(stdout: string): string[] {
	return stdout.split("\0").filter((p) => p.length > 0 && !p.includes("\n") && !p.includes("\r"));
}

function parseNameStatusZ(stdout: string): Change[] {
	const tokens = stdout.split("\0");
	const out: Change[] = [];
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const status = tokens[i];
		const path = tokens[i + 1];
		if (!status || !path) continue;
		out.push({
			status: status.startsWith("D") ? "D" : status.startsWith("A") ? "A" : "M",
			path,
		});
	}
	return out;
}

/**
 * Hash file contents (raw, no filters — both snapshot and compare use the same
 * invocation so the hashes are comparable). `write` keeps the blobs alive.
 * Returns path -> sha ("" when unknown).
 */
async function hashPaths(
	pi: ExtensionAPI,
	repoRoot: string,
	paths: string[],
	write: boolean,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const head = write ? ["hash-object", "-w"] : ["hash-object"];
	for (let i = 0; i < paths.length; i += HASH_CHUNK) {
		const chunk = paths.slice(i, i + HASH_CHUNK);
		const r = await git(pi, [...head, "--", ...chunk], repoRoot);
		const shas = r.stdout.split("\n").filter(Boolean);
		if (r.code !== 0 || shas.length !== chunk.length) {
			for (const p of chunk) out.set(p, "");
			continue;
		}
		chunk.forEach((p, j) => out.set(p, shas[j]));
	}
	return out;
}

async function takeSnapshot(pi: ExtensionAPI, cwd: string): Promise<Snapshot | undefined> {
	const top = await git(pi, ["rev-parse", "--show-toplevel"], cwd);
	if (top.code !== 0) return undefined; // not inside a git work tree
	const repoRoot = top.stdout.trim();
	if (!repoRoot) return undefined;

	// Tracked-file baseline: a dangling stash commit with the working-tree
	// content. Clean tree (or git unavailable) -> baseline is HEAD / empty tree.
	const stash = await git(pi, ["stash", "create"], repoRoot);
	let baseline: string;
	const stashSha = stash.code === 0 ? (stash.stdout.trim().split("\n")[0] ?? "") : "";
	if (/^[0-9a-f]{7,40}$/.test(stashSha)) {
		baseline = stashSha;
	} else {
		const head = await git(pi, ["rev-parse", "HEAD"], repoRoot);
		baseline = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
	}

	const others = await git(pi, ["ls-files", "--others", "--exclude-standard", "-z"], repoRoot);
	const untracked = new Map<string, string>();
	for (const p of zList(others.stdout)) untracked.set(p, "");
	const hashable = [...untracked.keys()];
	if (hashable.length > 0 && hashable.length <= MAX_UNTRACKED_HASHED) {
		const shas = await hashPaths(pi, repoRoot, hashable, true);
		for (const [p, sha] of shas) if (sha) untracked.set(p, sha);
	}

	return { repoRoot, baseline, untracked, ts: Date.now() };
}

/**
 * Changes between `baseline` and the current working tree.
 * `snap` undefined => worktree mode: baseline is HEAD, every current untracked
 * file counts as added. `snap` set => prompt mode: untracked files that already
 * existed at snapshot time are compared by blob hash.
 */
async function collectWorktreeChanges(
	pi: ExtensionAPI,
	repoRoot: string,
	snap: Snapshot | undefined,
): Promise<Change[]> {
	const changes: Change[] = [];

	let baseline: string;
	if (snap) {
		baseline = snap.baseline;
	} else {
		const head = await git(pi, ["rev-parse", "HEAD"], repoRoot);
		baseline = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
	}

	const diff = await git(pi, ["diff", "--name-status", "--no-renames", "-z", baseline], repoRoot);
	changes.push(...parseNameStatusZ(diff.stdout));

	const others = await git(pi, ["ls-files", "--others", "--exclude-standard", "-z"], repoRoot);
	const nowPaths = zList(others.stdout);
	const nowSet = new Set(nowPaths);

	if (snap) {
		// Prompt mode: untracked files present at snapshot time are compared by
		// content; brand-new ones are additions.
		const maybeChanged: string[] = [];
		for (const p of nowPaths) {
			const old = snap.untracked.get(p);
			if (old === undefined) changes.push({ status: "A", path: p });
			else if (old !== "") maybeChanged.push(p);
		}
		const current = await hashPaths(pi, repoRoot, maybeChanged, false);
		for (const p of maybeChanged) {
			const old = snap.untracked.get(p) ?? "";
			const cur = current.get(p) ?? "";
			if (cur && old && cur !== old) changes.push({ status: "M", path: p, blob: old });
		}
		// Untracked at snapshot time, now gone and never staged => deleted.
		const idx = await git(pi, ["ls-files", "-z"], repoRoot);
		const indexSet = new Set(zList(idx.stdout));
		for (const [p, old] of snap.untracked) {
			if (!nowSet.has(p) && !indexSet.has(p)) {
				changes.push({ status: "D", path: p, blob: old || undefined });
			}
		}
		// A staged-new file that was untracked at snapshot time can be diffed
		// against its real pre-prompt content.
		for (const c of changes) {
			if (c.status === "A" && !c.blob) {
				const blob = snap.untracked.get(c.path);
				if (blob) c.blob = blob;
			}
		}
	} else {
		for (const p of nowPaths) changes.push({ status: "A", path: p });
	}

	// A path should appear at most once (git diff and the untracked sets are
	// disjoint), but de-dupe defensively.
	const seen = new Set<string>();
	return changes.filter((c) => {
		if (seen.has(c.path)) return false;
		seen.add(c.path);
		return true;
	});
}

async function collectCommitChanges(
	pi: ExtensionAPI,
	repoRoot: string,
): Promise<{ changes: Change[]; base: string; head: string } | undefined> {
	const head = await git(pi, ["rev-parse", "HEAD"], repoRoot);
	if (head.code !== 0) return undefined; // repository without commits
	const headSha = head.stdout.trim();
	const parent = await git(pi, ["rev-parse", "--verify", "--quiet", "HEAD^"], repoRoot);
	const base = parent.code === 0 ? parent.stdout.trim() : EMPTY_TREE;
	const diff = await git(pi, ["diff", "--name-status", "--no-renames", "-z", base, headSha], repoRoot);
	return { changes: parseNameStatusZ(diff.stdout), base, head: headSha };
}

async function showBuf(args: string[], cwd: string): Promise<Buffer | undefined> {
	try {
		const { stdout } = await execFileBuf("git", args, {
			cwd,
			maxBuffer: MAX_BUFFER,
			encoding: "buffer",
		});
		return stdout;
	} catch {
		return undefined;
	}
}

function writeSide(
	tmpRoot: string,
	tag: "old" | "new",
	relPath: string,
	content: Buffer | undefined,
): string {
	const dest = join(tmpRoot, tag, relPath);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, content ?? Buffer.alloc(0));
	return dest;
}

function findCodeCli(): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const cand = join(dir, "code");
		if (existsSync(cand)) return cand;
	}
	if (existsSync(CODE_APP_BIN)) return CODE_APP_BIN;
	return undefined;
}

function pruneTmpRoots(): void {
	const base = tmpdir();
	let names: string[] = [];
	try {
		names = readdirSync(base);
	} catch {
		return;
	}
	const cutoff = Date.now() - TMP_MAX_AGE_MS;
	for (const name of names) {
		if (!name.startsWith(TMP_PREFIX)) continue;
		const p = join(base, name);
		try {
			if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
}

function openInVsCode(bin: string, oldPath: string, newPath: string): boolean {
	try {
		const child = spawn(bin, ["-r", "--diff", oldPath, newPath], {
			detached: true,
			stdio: "ignore",
		});
		child.on("error", () => {
			// surfaced via the opened/skipped counts below
		});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

export default function vscodeDiff(pi: ExtensionAPI) {
	let snapshot: Snapshot | undefined;
	let runActive = false;

	pi.on("session_start", async () => {
		snapshot = undefined;
		runActive = false;
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (runActive) return; // snapshot for the active run already taken
		runActive = true;
		try {
			snapshot = await takeSnapshot(pi, ctx.cwd);
		} catch {
			snapshot = undefined;
		}
	});

	pi.on("agent_settled", async () => {
		runActive = false;
	});

	pi.registerCommand("diff", {
		description: "Show the last prompt's working-tree changes in VS Code (falls back to the last commit)",
		getArgumentCompletions: (prefix: string) => {
			const modes = ["prompt", "worktree", "commit"];
			const p = prefix.trim().toLowerCase();
			const filtered = modes.filter((m) => m.startsWith(p));
			return filtered.length > 0 ? filtered.map((m) => ({ value: m, label: m })) : null;
		},
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			let mode: DiffMode | undefined;
			if (arg === "" || arg === "prompt") mode = "prompt";
			else if (arg === "worktree" || arg === "wt") mode = "worktree";
			else if (arg === "commit" || arg === "head" || arg === "last") mode = "commit";
			if (!mode) {
				ctx.ui.notify("Usage: /diff [prompt|worktree|commit]", "info");
				return;
			}

			const top = await git(pi, ["rev-parse", "--show-toplevel"], ctx.cwd);
			if (top.code !== 0) {
				ctx.ui.notify("/diff: not inside a git work tree", "error");
				return;
			}
			const repoRoot = top.stdout.trim();

			const snap = snapshot && snapshot.repoRoot === repoRoot ? snapshot : undefined;
			let note = "";
			if (mode === "prompt" && !snap) {
				mode = "commit";
				note = "No prompt snapshot (pi restarted or the extension loaded mid-session) — showing the last commit instead.";
			}

			let changes: Change[] = [];
			let label = "";
			let commitBase: string | undefined;
			let commitHead: string | undefined;

			const runCommitMode = async (): Promise<boolean> => {
				const info = await collectCommitChanges(pi, repoRoot);
				if (!info) {
					ctx.ui.notify("/diff: repository has no commits yet", "error");
					return false;
				}
				changes = info.changes;
				commitBase = info.base;
				commitHead = info.head;
				return true;
			};

			if (mode === "commit") {
				if (!(await runCommitMode())) return;
				label = `last commit ${commitHead?.slice(0, 7) ?? ""}`;
			} else {
				changes = await collectWorktreeChanges(pi, repoRoot, mode === "prompt" ? snap : undefined);
				label =
					mode === "prompt" ? "your last prompt" : "current uncommitted changes vs HEAD";
				if (mode === "prompt" && !note && changes.length === 0) {
					ctx.ui.notify(
						"Your last prompt made no working-tree changes — showing the last commit instead.",
						"info",
					);
					if (!(await runCommitMode())) return;
					if (changes.length === 0) {
						ctx.ui.notify("Nothing to show: no prompt changes and no committed changes.", "info");
						return;
					}
					mode = "commit"; // sides must resolve against HEAD^..HEAD now
					label = `last commit ${commitHead?.slice(0, 7) ?? ""} (fallback)`;
				}
			}

			if (changes.length === 0) {
				ctx.ui.notify(note ? `${note} Nothing to show.` : "No changes to show.", "info");
				return;
			}

			const bin = findCodeCli();
			if (!bin) {
				ctx.ui.notify(
					'VS Code CLI not found. In VS Code run "Shell Command: Install \'code\' command in PATH", or add the CLI to PATH.',
					"error",
				);
				return;
			}

			changes.sort((a, b) => a.path.localeCompare(b.path));
			pruneTmpRoots();
			const tmpRoot = mkdtempSync(join(tmpdir(), TMP_PREFIX));

			// Baseline rev for prompt/worktree modes, to read pre-change content.
			let baselineRev = "";
			if (mode !== "commit") {
				if (snap) {
					baselineRev = snap.baseline;
				} else {
					const head = await git(pi, ["rev-parse", "HEAD"], repoRoot);
					baselineRev = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
				}
			}

			const toOpen = changes.slice(0, MAX_OPEN);
			const opened: string[] = [];
			let skipped = 0;

			for (const c of toOpen) {
				let oldContent: Buffer | undefined;
				let newContent: Buffer | undefined;
				let newIsWorktree = false;

				if (mode === "commit") {
					oldContent = await showBuf(["show", `${commitBase}:${c.path}`], repoRoot);
					newContent = await showBuf(["show", `${commitHead}:${c.path}`], repoRoot);
					if (oldContent === undefined && newContent === undefined) {
						skipped++;
						continue;
					}
				} else if (c.status === "D") {
					// Deleted file: baseline content from the stored blob (untracked
					// origin) or from the baseline rev (tracked origin).
					oldContent = c.blob
						? await showBuf(["cat-file", "blob", c.blob], repoRoot)
						: await showBuf(["show", `${baselineRev}:${c.path}`], repoRoot);
					if (oldContent === undefined) {
						skipped++; // no recoverable baseline content
						continue;
					}
				} else {
					const workPath = join(repoRoot, c.path);
					if (!existsSync(workPath)) {
						skipped++;
						continue;
					}
					if (c.blob) {
						oldContent = await showBuf(["cat-file", "blob", c.blob], repoRoot);
						if (oldContent === undefined) {
							skipped++;
							continue;
						}
					} else if (c.status === "M") {
						oldContent = await showBuf(["show", `${baselineRev}:${c.path}`], repoRoot);
						if (oldContent === undefined) {
							skipped++;
							continue;
						}
					}
					// Brand-new files keep oldContent undefined: an empty left side.
					newIsWorktree = true;
				}

				const oldPath = writeSide(tmpRoot, "old", c.path, oldContent);
				const newPath = newIsWorktree
					? join(repoRoot, c.path)
					: writeSide(tmpRoot, "new", c.path, newContent);
				if (oldPath === newPath) {
					skipped++;
					continue;
				}
				if (openInVsCode(bin, oldPath, newPath)) {
					opened.push(`${c.status} ${c.path}`);
				} else {
					skipped++;
				}
			}

			const list = opened.slice(0, 6).join(", ");
			const more = opened.length > 6 ? ` … +${opened.length - 6} more` : "";
			let msg =
				opened.length > 0
					? `Opening ${opened.length} file(s) in VS Code — ${label}: ${list}${more}`
					: `Nothing openable for ${label}.`;
			if (runActive) msg += " (run in progress — partial diff)";
			if (note) msg = `${note} ${msg}`;
			if (changes.length > MAX_OPEN) msg += ` (capped at ${MAX_OPEN} files)`;
			if (skipped > 0) msg += ` (${skipped} file(s) not openable as diffs)`;
			ctx.ui.notify(msg, opened.length > 0 ? "info" : "warn");
		},
	});
}