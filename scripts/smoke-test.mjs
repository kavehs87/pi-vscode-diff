/**
 * Smoke test for pi-vscode-diff.
 *
 * Drives the extension with a mock `pi` object and a stub `code` CLI against
 * scratch git repos — no model, no real VS Code. Asserts the exact --diff
 * pairs the stub receives, plus the notify messages for each mode/fallback.
 *
 * Run: node scripts/smoke-test.mjs   (Node >= 23.6 for native TS import)
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { default: factory } = await import(
	fileURLToPath(new URL("../extensions/vscode-diff.ts", import.meta.url))
);

let failures = 0;
function check(cond, label) {
	if (cond) {
		console.log(`  ok   ${label}`);
	} else {
		console.error(`  FAIL ${label}`);
		failures++;
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- scratch repo
// realpathSync: macOS git resolves /var -> /private/var, and the extension
// uses `git rev-parse --show-toplevel` (the resolved path) for worktree sides.
const root = realpathSync(mkdtempSync(join(tmpdir(), "vsd-repo-")));
const g = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
g(["init", "-q", "."]);
g(["config", "user.email", "t@t"]);
g(["config", "user.name", "t"]);
writeFileSync(join(root, "tracked.txt"), "v1\n");
writeFileSync(join(root, "doomed.txt"), "bye\n");
writeFileSync(join(root, "untracked-old.txt"), "u1\n"); // untracked on purpose
g(["add", "tracked.txt", "doomed.txt"]);
g(["commit", "-qm", "init"]);

// ---------------------------------------------------------------- stub code CLI
const stubDir = mkdtempSync(join(tmpdir(), "vsd-stub-"));
const logFile = join(stubDir, "args.log");
writeFileSync(logFile, "");
const stub = join(stubDir, "code");
writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logFile}'\n`);
chmodSync(stub, 0o755);
process.env.PATH = `${stubDir}:${process.env.PATH}`;

/** Wait until the log stops growing (spawns are fire-and-forget). */
async function readLogStable(maxMs = 3000) {
	const t0 = Date.now();
	let last = null;
	let stable = 0;
	while (Date.now() - t0 < maxMs) {
		const cur = readFileSync(logFile, "utf8");
		const elapsed = Date.now() - t0;
		if (cur === last && cur.length > 0 && stable >= 5 && elapsed >= 500) return cur;
		if (cur === last) stable++;
		else {
			stable = 0;
			last = cur;
		}
		await sleep(100);
	}
	return last ?? "";
}

function pairsFromLog(log) {
	return log
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" "));
}

function findPair(pairs, rel, { newSideIsWorktree = true } = {}) {
	const workPath = join(root, rel);
	return pairs.find((p) =>
		newSideIsWorktree ? p[3] === workPath : p[3].endsWith(`/${rel}`) && p[3].includes("/new/"),
	);
}

// ---------------------------------------------------------------- mock pi
function makePi() {
	const handlers = {};
	const commands = {};
	return {
		handlers,
		commands,
		on: (ev, h) => {
			handlers[ev] = h;
		},
		registerCommand: (name, def) => {
			commands[name] = def;
		},
		exec: async (cmd, args, opts) => {
			const r = spawnSync(cmd, args, {
				cwd: opts?.cwd,
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				timeout: opts?.timeout ?? 10_000,
			});
			return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
		},
	};
}

function makeCtx(dir, notes) {
	return {
		cwd: dir,
		hasUI: true,
		mode: "tui",
		isIdle: () => true,
		ui: { notify: (msg, type) => notes.push({ msg, type }) },
	};
}

async function runDiff(pi, argText, ctx) {
	writeFileSync(logFile, "");
	await pi.commands.diff.handler(argText, ctx);
	return pairsFromLog(await readLogStable());
}

// ================================================================ T1: worktree mode
{
	console.log("T1: /diff worktree (dirty vs HEAD)");
	const pi = makePi();
	factory(pi);
	const notes = [];
	await pi.handlers.before_agent_start({ messageType: "user", prompt: "x" }, { cwd: root });

	writeFileSync(join(root, "tracked.txt"), "v1\nv2\n"); // M tracked
	writeFileSync(join(root, "brand-new.txt"), "new\n"); // A untracked
	writeFileSync(join(root, "untracked-old.txt"), "u1\nu2\n"); // A in worktree mode
	rmSync(join(root, "doomed.txt")); // D tracked

	const pairs = await runDiff(pi, "worktree", makeCtx(root, notes));
	check(pairs.length === 4, `4 --diff invocations (got ${pairs.length})`);
	check(
		notes[0] && /current uncommitted changes vs HEAD/.test(notes[0].msg) && /Opening 4/.test(notes[0].msg),
		`notify: ${notes[0]?.msg}`,
	);
	const tracked = findPair(pairs, "tracked.txt");
	check(tracked && readFileSync(tracked[2], "utf8") === "v1\n", "tracked.txt old side = HEAD content");
	const doomed = findPair(pairs, "doomed.txt", { newSideIsWorktree: false });
	check(doomed && readFileSync(doomed[2], "utf8") === "bye\n", "doomed.txt old side recoverable from HEAD");
	check(doomed && readFileSync(doomed[3], "utf8") === "", "doomed.txt new side empty (deleted)");
	const brandNew = findPair(pairs, "brand-new.txt");
	check(brandNew && readFileSync(brandNew[2], "utf8") === "", "brand-new.txt old side empty");
}

// ================================================================ T2: prompt mode
{
	console.log("T2: /diff (prompt mode)");
	// Reset to the committed state so the snapshot starts clean:
	g(["reset", "--hard", "HEAD"]);
	rmSync(join(root, "brand-new.txt"), { force: true });
	writeFileSync(join(root, "untracked-old.txt"), "u1\n");

	const pi = makePi();
	factory(pi);
	const notes = [];
	await pi.handlers.before_agent_start({ messageType: "user", prompt: "x" }, { cwd: root });

	writeFileSync(join(root, "tracked.txt"), "v1\nv2\n"); // M tracked
	writeFileSync(join(root, "brand-new.txt"), "new\n"); // A untracked
	writeFileSync(join(root, "untracked-old.txt"), "u1\nu2\n"); // M untracked (blob at snapshot)
	rmSync(join(root, "doomed.txt")); // D tracked

	const pairs = await runDiff(pi, "", makeCtx(root, notes));
	check(pairs.length === 4, `4 --diff invocations (got ${pairs.length})`);
	check(notes[0] && /your last prompt/.test(notes[0].msg), `notify: ${notes[0]?.msg}`);

	const tracked = findPair(pairs, "tracked.txt");
	check(tracked && readFileSync(tracked[2], "utf8") === "v1\n", "tracked.txt old = snapshot content");
	check(tracked && readFileSync(tracked[3], "utf8") === "v1\nv2\n", "tracked.txt new = worktree");

	const untrackedOld = findPair(pairs, "untracked-old.txt");
	check(
		untrackedOld && readFileSync(untrackedOld[2], "utf8") === "u1\n",
		"untracked-old.txt old side = pre-prompt blob (u1)",
	);
	check(
		untrackedOld && readFileSync(untrackedOld[3], "utf8") === "u1\nu2\n",
		"untracked-old.txt new side = worktree (u1u2)",
	);

	const doomed = findPair(pairs, "doomed.txt", { newSideIsWorktree: false });
	check(doomed && readFileSync(doomed[2], "utf8") === "bye\n", "doomed.txt old = baseline content");
	check(doomed && readFileSync(doomed[3], "utf8") === "", "doomed.txt new empty");
}

// ================================================================ T3: no snapshot -> commit fallback
{
	console.log("T3: fresh extension instance, no snapshot -> last-commit fallback");
	g(["add", "-A"]);
	g(["commit", "-qm", "second"]);

	const pi = makePi(); // never fired before_agent_start
	factory(pi);
	const notes = [];
	const pairs = await runDiff(pi, "", makeCtx(root, notes));
	check(
		notes[0] && /No prompt snapshot/.test(notes[0].msg) && /last commit/.test(notes[0].msg),
		`notify: ${notes[0]?.msg}`,
	);
	// second commit: M tracked.txt, D doomed.txt, A brand-new.txt, A untracked-old.txt
	check(pairs.length === 4, `4 --diff invocations (got ${pairs.length})`);
	const tracked = pairs.find((p) => p[3].endsWith("/tracked.txt") && p[3].includes("/new/"));
	check(tracked && readFileSync(tracked[2], "utf8") === "v1\n", "commit mode old side = HEAD^ content");
	check(tracked && readFileSync(tracked[3], "utf8") === "v1\nv2\n", "commit mode new side = HEAD content");
}

// ================================================================ T4: prompt mode, no changes -> commit fallback
{
	console.log("T4: snapshot with no changes -> 'no working-tree changes' + commit fallback");
	// Worktree is clean (T3 committed everything); snapshot == current state.
	const pi = makePi();
	factory(pi);
	await pi.handlers.before_agent_start({ messageType: "user", prompt: "x" }, { cwd: root });
	await pi.handlers.agent_settled({}, { cwd: root });

	const notes = [];
	const pairs = await runDiff(pi, "", makeCtx(root, notes));
	check(
		notes[0] && /no working-tree changes/.test(notes[0].msg),
		`notify 1: ${notes[0]?.msg}`,
	);
	check(
		notes[1] && /last commit/.test(notes[1].msg) && /Opening 4/.test(notes[1].msg),
		`notify 2: ${notes[1]?.msg}`,
	);
	check(pairs.length === 4, `4 --diff invocations (got ${pairs.length})`);
}

// ================================================================ T5: root commit -> empty tree baseline
{
	console.log("T5: /diff commit on a root commit (empty-tree baseline)");
	const root2 = mkdtempSync(join(tmpdir(), "vsd-repo2-"));
	const g2 = (args) => spawnSync("git", args, { cwd: root2, encoding: "utf8" });
	g2(["init", "-q", "."]);
	g2(["config", "user.email", "t@t"]);
	g2(["config", "user.name", "t"]);
	writeFileSync(join(root2, "only.txt"), "hello\n");
	g2(["add", "-A"]);
	g2(["commit", "-qm", "root"]);

	const pi = makePi();
	factory(pi);
	const notes = [];
	writeFileSync(logFile, "");
	await pi.commands.diff.handler("commit", makeCtx(root2, notes));
	const pairs = pairsFromLog(await readLogStable());
	check(pairs.length === 1, `1 --diff invocation (got ${pairs.length})`);
	check(pairs[0] && readFileSync(pairs[0][2], "utf8") === "", "root commit old side empty");
	check(pairs[0] && readFileSync(pairs[0][3], "utf8") === "hello\n", "root commit new side = file");
	check(notes[0] && /last commit/.test(notes[0].msg), `notify: ${notes[0]?.msg}`);
	rmSync(root2, { recursive: true, force: true });
}

// ================================================================ T6: error paths
{
	console.log("T6: error paths");
	const pi = makePi();
	factory(pi);

	const notRepo = mkdtempSync(join(tmpdir(), "vsd-norepo-"));
	const notes = [];
	await pi.commands.diff.handler("", makeCtx(notRepo, notes));
	check(notes[0] && notes[0].type === "error" && /not inside a git work tree/.test(notes[0].msg), `not-a-repo: ${notes[0]?.msg}`);
	rmSync(notRepo, { recursive: true, force: true });

	const notes2 = [];
	await pi.commands.diff.handler("bogus", makeCtx(root, notes2));
	check(notes2[0] && /Usage: \/diff/.test(notes2[0].msg), `bad arg: ${notes2[0]?.msg}`);
}

// ---------------------------------------------------------------- summary
rmSync(root, { recursive: true, force: true });
rmSync(stubDir, { recursive: true, force: true });
if (failures > 0) {
	console.error(`\n${failures} check(s) FAILED`);
	process.exit(1);
}
console.log("\nAll checks passed.");