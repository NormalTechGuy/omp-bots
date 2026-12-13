import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ObserverSettings } from "../../src/core/types";
import { activeWorkPath } from "../../src/observer/apply";
import { Observer } from "../../src/observer/runner";
import { checkShas } from "../../src/observer/sha-check";
import { FakeCaller, agent, at, memoryStore, owner, tempLibrary } from "./observer-fakes";

const NOW = new Date("2026-12-13T19:00:00Z");
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

let root: string;
/** The project clone under test; worker checkouts go next to it in `root`. */
let dir: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-shacheck-"));
	dir = path.join(root, "repo");
	fs.mkdirSync(dir);
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function git(args: string[], input?: string, cwd = dir): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		GIT_AUTHOR_NAME: "T",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "T",
		GIT_COMMITTER_EMAIL: "t@example.com",
		GIT_AUTHOR_DATE: "2026-12-13T12:00:00Z",
		GIT_COMMITTER_DATE: "2026-12-13T12:00:00Z",
	};
	for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[k];
	const r = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env, input, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

/** A repository with commits A (main), B (local feature branch) and C (on no branch). */
function repo() {
	git(["init", "-q", "-b", "main"]);
	git(["commit", "-q", "--allow-empty", "-m", "A"]);
	const a = git(["rev-parse", "HEAD"]);
	git(["checkout", "-q", "-b", "ops/60-issue-admission"]);
	git(["commit", "-q", "--allow-empty", "-m", "B"]);
	const b = git(["rev-parse", "HEAD"]);
	git(["commit", "-q", "--allow-empty", "-m", "C"]);
	const c = git(["rev-parse", "HEAD"]);
	git(["reset", "-q", "--hard", b]);
	git(["checkout", "-q", "main"]);
	return { a, b, c };
}

/** Remote-tracking branch `name` of origin at `sha`, as a fetch `minutesAgo` before NOW left it. */
function remoteRef(name: string, sha: string, minutesAgo = 30): void {
	git(["update-ref", `refs/remotes/origin/${name}`, sha]);
	const fetchHead = path.join(dir, ".git", "FETCH_HEAD");
	fs.writeFileSync(fetchHead, `${sha}\t\tbranch '${name}' of server\n`);
	const t = new Date(NOW.getTime() - minutesAgo * 60_000);
	fs.utimesSync(fetchHead, t, t);
}

const s8 = (sha: string) => sha.slice(0, 8);

describe("checkShas", () => {
	test("tells commits from SHAs the repository does not have, for short and full SHAs", async () => {
		const { a, b } = repo();
		const note = `# Active work\n\n- **#12 release**\n  - Last SHA: ${a.slice(0, 7)}; full ${b}; also 0badc0de1\n`;
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain(`## Git facts (checked 2026-12-13 19:00 UTC in ${dir}; local git data only, nothing fetched)`);
		expect(out).toContain(`  - ${s8(a)}: commit, at local main\n`);
		expect(out).toContain(`  - ${s8(b)}: commit, at local ops/60-issue-admission`);
		expect(out).toContain("  - 0badc0de1: not found in this clone");
		expect(out).not.toContain("! ");
		expect(out).toContain("This clone was never fetched");
	});

	test("shows where a named branch points locally and on origin, and stays quiet when the labels agree", async () => {
		const { a, b } = repo();
		remoteRef("ops/60-issue-admission", a);
		const note = `- **#60 admission**\n  - Checkout: /tmp/x (branch ops/60-issue-admission)\n  - Last SHA: ${b} (local); ${a} (pushed)\n`;
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain(`  - branch ops/60-issue-admission: origin/ops/60-issue-admission ${s8(a)}; local ${s8(b)}`);
		expect(out).toContain("The origin/* refs are as of the last fetch, 2026-12-13 18:30 UTC (30 min before this check)");
		expect(out).toContain(`  - ${s8(a)}: commit, at origin/ops/60-issue-admission, local main`);
		expect(out).not.toContain("! ");
	});

	test("flags a local SHA that origin already has and a 'remote' SHA origin does not point at", async () => {
		const { a, c } = repo();
		remoteRef("ops/60-issue-admission", a);
		git(["branch", "-q", "-D", "ops/60-issue-admission"]);
		for (const shas of [`${a} (local R9); remote ${c}`, `${a} (local R9), remote ${c}`]) {
			const note = `- **#60/!121 dispatcher issue admission R10**\n  - Checkout: /home/u/checkouts/adm60-r10 (branch ops/60-issue-admission)\n  - Last SHA: ${shas}\n`;
			const out = (await checkShas(note, dir, { now: NOW })) ?? "";
			expect(out).toContain(`  - ! the notes call ${s8(a)} local, but origin/ops/60-issue-admission already points at it (pushed)`);
			expect(out).toContain(`  - ! the notes call ${s8(c)} remote, but origin/ops/60-issue-admission is ${s8(a)}`);
			expect(out).toContain(`  - ${s8(c)}: commit, no branch points at it`);
			expect(out).toContain(`  - branch ops/60-issue-admission: origin/ops/60-issue-admission ${s8(a)}; local absent`);
		}
	});

	test("re-checks an origin label the note-taker wrote from earlier facts once origin has moved", async () => {
		const { a, b } = repo();
		remoteRef("ops/60-issue-admission", a);
		const note = `- **#60**\n  - Last SHA: ${b} (origin/ops/60-issue-admission head as of the last fetch)\n`;
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain(`  - ! the notes call ${s8(b)} remote, but origin/ops/60-issue-admission is ${s8(a)}`);
	});

	test("flags a remote label for a branch origin does not have", async () => {
		const { a } = repo();
		const note = `- **#7 docs**\n  - Checkout: branch docs/7-guide\n  - Last SHA: ${a} (MR head)\n`;
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain("  - branch docs/7-guide: origin/docs/7-guide absent; local absent");
		expect(out).toContain(`  - ! the notes call ${s8(a)} remote, but there is no origin/docs/7-guide as of the last fetch`);
	});

	test("reports a short SHA that several commits start with as ambiguous", async () => {
		git(["init", "-q", "-b", "main"]);
		expect(git(["hash-object", "-t", "tree", "-w", "--stdin"], "")).toBe(EMPTY_TREE);
		// Two commit objects whose ids share their first 7 hex digits (found by hashing, deterministic).
		const seen = new Map<string, string>();
		let pair: { prefix: string; bodies: string[] } | undefined;
		for (let i = 0; !pair; i++) {
			const body = `tree ${EMPTY_TREE}\nauthor T <t@example.com> 1765627200 +0000\ncommitter T <t@example.com> 1765627200 +0000\n\nm${i}\n`;
			const id = new Bun.CryptoHasher("sha1").update(`commit ${Buffer.byteLength(body)}\0${body}`).digest("hex");
			const prefix = id.slice(0, 7);
			if (!/[a-f]/.test(prefix) || !/\d/.test(prefix)) continue;
			const other = seen.get(prefix);
			if (other) pair = { prefix, bodies: [other, body] };
			else seen.set(prefix, body);
		}
		for (const body of pair.bodies) expect(git(["hash-object", "-t", "commit", "-w", "--stdin"], body).startsWith(pair.prefix)).toBe(true);
		const out = (await checkShas(`- **x**\n  - Last SHA: ${pair.prefix}\n`, dir, { now: NOW })) ?? "";
		expect(out).toContain(`  - ${pair.prefix}: ambiguous in this clone, several commits start with it`);
	});

	test("finds a commit only a worker's checkout has, without calling it a contradiction", async () => {
		const { a } = repo();
		remoteRef("ops/60-issue-admission", a);
		const worker = path.join(root, "worker");
		git(["clone", "-q", dir, worker]);
		git(["commit", "-q", "--allow-empty", "-m", "W"], undefined, worker);
		const w = git(["rev-parse", "HEAD"], undefined, worker);
		const plain = path.join(root, "plain");
		fs.mkdirSync(plain);
		const note = [
			"- **#66 citations**",
			`  - Checkout: ${worker} (branch ops/60-issue-admission)`,
			`  - Last SHA: ${w} (local R8); 0badc0de1`,
			"- **#71 graph**",
			`  - Checkout: ${plain}`,
			"  - Last SHA: 1c1c4667 (local)",
		].join("\n");
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain(`  - ${s8(w)}: commit in ${worker} (worker checkout), not in this clone`);
		expect(out).toContain("  - 0badc0de1: not found in this clone or the item's checkout");
		// A directory that is no git repository is not looked in.
		expect(out).toEndWith("- #71 graph\n  - 1c1c4667: not found in this clone");
		expect(out).not.toContain("! ");
	});

	test("still flags a worker's commit the notes call remote when origin is elsewhere", async () => {
		const { a } = repo();
		remoteRef("ops/60-issue-admission", a);
		const worker = path.join(root, "worker");
		git(["clone", "-q", dir, worker]);
		git(["commit", "-q", "--allow-empty", "-m", "W"], undefined, worker);
		const w = git(["rev-parse", "HEAD"], undefined, worker);
		const note = `- **#60**\n  - Checkout: ${worker} (branch ops/60-issue-admission)\n  - Last SHA: remote ${w.slice(0, 10)}\n`;
		const out = (await checkShas(note, dir, { now: NOW })) ?? "";
		expect(out).toContain(`  - ! the notes call ${s8(w)} remote, but origin/ops/60-issue-admission is ${s8(a)}`);
		expect(out).toContain(`  - ${s8(w)}: commit in ${worker} (worker checkout), not in this clone`);
	});

	test("ignores hex-looking words that are not SHAs", async () => {
		repo();
		const words = [
			"decade facade deadbeef", // no digit
			"1234567 20261213", // no letter
			"/tmp/run-abc1234f/log, report-0badc0de1.md, sol121-1c1c46670e", // inside paths and names
			"e8bd1d", // too short
			"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", // sha256, too long
		];
		expect(await checkShas(`- **x**\n  - Evidence: ${words.join("; ")}\n`, dir, { now: NOW })).toBeUndefined();
	});

	test("is quiet without a repository path and says 'not checked' when git cannot answer", async () => {
		const note = "- **x**\n  - Last SHA: 0badc0de1\n";
		expect(await checkShas(note, undefined)).toBeUndefined();
		expect(await checkShas(note, dir)).toBe(`(Git facts: the SHAs in these notes were not checked: no git repository at ${dir}.)`);
		const gone = path.join(dir, "gone");
		expect(await checkShas(note, gone)).toBe(`(Git facts: the SHAs in these notes were not checked: ${gone} does not exist.)`);
	});

	test("gives up on a missing or slow git", async () => {
		const note = "- **x**\n  - Last SHA: 0badc0de1\n";
		const bin = path.join(dir, "bin");
		fs.mkdirSync(bin);
		const savedPath = process.env.PATH;
		try {
			process.env.PATH = bin;
			expect(await checkShas(note, dir)).toStartWith("(Git facts: the SHAs in these notes were not checked: git is not available");
			fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 5\n", { mode: 0o755 });
			const started = Date.now();
			expect(await checkShas(note, dir, { timeoutMs: 200 })).toBe("(Git facts: the SHAs in these notes were not checked: git took longer than 200 ms.)");
			expect(Date.now() - started).toBeLessThan(2_000);
		} finally {
			process.env.PATH = savedPath;
		}
	});
});

describe("note-taker", () => {
	test("gets the git facts about the current note's SHAs beside the note", async () => {
		const { a, c } = repo();
		remoteRef("ops/60-issue-admission", a);
		const lib = tempLibrary();
		lib.write(activeWorkPath("PM", "acme"), { kind: "active-work" }, `# Active work\n\n- **#60 admission**\n  - Checkout: (branch ops/60-issue-admission)\n  - Last SHA: remote ${c}\n`);
		const caller = new FakeCaller([{ text: "{}", costUsd: 0 }]);
		const settings: ObserverSettings = { enabled: true, model: "@smol", idleMinutes: 10, minNewTokens: 1, autoCommit: false };
		const observer = new Observer({
			caller,
			lib,
			memory: memoryStore(lib),
			stateFile: path.join(lib.root, ".omp-bots", "pm-observer.json"),
			settings,
			agentFolder: "PM",
			now: () => NOW,
		});
		const entries = [owner("o1", at(11, 0), "Where is #60?"), agent("a1", at(11, 1), [{ type: "text", text: "Checking." }])];
		await observer.run({ sessionId: "s1", entries, project: "acme", repo: dir });
		const user = caller.calls[0]?.user ?? "";
		const facts = user.indexOf("## Git facts (checked 2026-12-13 19:00 UTC");
		expect(facts).toBeGreaterThan(user.indexOf("## Current active work"));
		expect(facts).toBeLessThan(user.indexOf("## Previous summary of this session"));
		expect(user).toContain(`! the notes call ${s8(c)} remote, but origin/ops/60-issue-admission is ${s8(a)}`);
		fs.rmSync(lib.root, { recursive: true, force: true });
	});
});
