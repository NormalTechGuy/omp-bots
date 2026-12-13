import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ChildProcess, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ObserverSettings } from "../../src/core/types";
import { handoffText } from "../../src/extension/handoff";
import { activeWorkPath } from "../../src/observer/apply";
import { Observer } from "../../src/observer/runner";
import { checkShas } from "../../src/observer/sha-check";
import { FakeCaller, agent, at, memoryStore, owner, tempLibrary } from "./observer-fakes";

const NOW = new Date("2026-12-13T19:00:00Z");
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const BRANCH = "ops/60-issue-admission";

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

/** A repository with the line A ← B ← C: A on main, B on the local feature branch, C on no branch. */
function repo() {
	git(["init", "-q", "-b", "main"]);
	git(["commit", "-q", "--allow-empty", "-m", "A"]);
	const a = git(["rev-parse", "HEAD"]);
	git(["checkout", "-q", "-b", BRANCH]);
	git(["commit", "-q", "--allow-empty", "-m", "B"]);
	const b = git(["rev-parse", "HEAD"]);
	git(["commit", "-q", "--allow-empty", "-m", "C"]);
	const c = git(["rev-parse", "HEAD"]);
	git(["reset", "-q", "--hard", b]);
	git(["checkout", "-q", "main"]);
	return { a, b, c };
}

/** Tracking ref origin/`name` at `sha`, with FETCH_HEAD written `minutesAgo` before NOW. */
function remoteRef(name: string, sha: string, minutesAgo = 30): void {
	git(["update-ref", `refs/remotes/origin/${name}`, sha]);
	const fetchHead = path.join(dir, ".git", "FETCH_HEAD");
	fs.writeFileSync(fetchHead, `${sha}\t\tbranch '${name}' of server\n`);
	const t = new Date(NOW.getTime() - minutesAgo * 60_000);
	fs.utimesSync(fetchHead, t, t);
}

/** Write commit objects (empty tree) until two share their first 7 hex digits and those satisfy `ok`; deterministic. */
function commitsSharingPrefix(ok: (prefix: string) => boolean, count: 1 | 2): { prefix: string; shas: string[] } {
	expect(git(["hash-object", "-t", "tree", "-w", "--stdin"], "")).toBe(EMPTY_TREE);
	const seen = new Map<string, string>();
	for (let i = 0; ; i++) {
		const body = `tree ${EMPTY_TREE}\nauthor T <t@example.com> 1765627200 +0000\ncommitter T <t@example.com> 1765627200 +0000\n\nm${i}\n`;
		const id = new Bun.CryptoHasher("sha1").update(`commit ${Buffer.byteLength(body)}\0${body}`).digest("hex");
		const prefix = id.slice(0, 7);
		if (!ok(prefix)) continue;
		const other = seen.get(prefix);
		if (count === 1 || other) {
			const bodies = count === 1 ? [body] : [other as string, body];
			return { prefix, shas: bodies.map(b => git(["hash-object", "-t", "commit", "-w", "--stdin"], b)) };
		}
		seen.set(prefix, body);
	}
}

async function facts(note: string, opts: { timeoutMs?: number } = {}): Promise<string> {
	return (await checkShas(note, dir, { now: NOW, ...opts }))?.text ?? "";
}

const s8 = (sha: string) => sha.slice(0, 8);
const item = (...lines: string[]) => ["- **#60 admission**", ...lines.map(l => `  - ${l}`)].join("\n");

describe("checkShas: what a SHA is", () => {
	test("tells commits from SHAs the clone does not have, for short and full SHAs", async () => {
		const { a, b } = repo();
		const out = await facts(`# Active work\n\n${item(`Last SHA: ${a.slice(0, 7)}; full ${b}; also 0badc0de1`)}`);
		expect(out).toStartWith(`## Git facts (local git data of ${dir}; nothing fetched)\n`);
		expect(out).toContain(`  - ${s8(a)}: commit, tip of local main\n`);
		expect(out).toContain(`  - ${s8(b)}: commit, tip of local ${BRANCH}\n`);
		expect(out).toContain("  - 0badc0de1: not found in this clone\n");
		expect(out).not.toContain("! ");
		expect(out).toEndWith("Checked 2026-12-13 19:00 UTC. This clone has no FETCH_HEAD, so when it last fetched is unknown.");
	});

	test("reports a short SHA that several commits start with as ambiguous, and abstains on its label", async () => {
		git(["init", "-q", "-b", "main"]);
		const { prefix, shas } = commitsSharingPrefix(p => /[a-f]/.test(p) && /\d/.test(p), 2);
		// One of the candidates is origin's tip: a "remote" label on the ambiguous prefix is still not judged.
		remoteRef("feat/x", shas[0] as string);
		const out = await facts(item("Checkout: (branch feat/x)", `Last SHA: remote ${prefix}`));
		expect(out).toContain(`  - ${prefix}: ambiguous in this clone, several commits start with it`);
		expect(out).not.toContain("! ");
	});

	test("accepts an all-digit or all-letter SHA in a SHA field only when git resolves it", async () => {
		git(["init", "-q", "-b", "main"]);
		const digits = commitsSharingPrefix(p => /^\d+$/.test(p), 1);
		const letters = commitsSharingPrefix(p => /^[a-f]+$/.test(p), 1);
		const out = await facts(item(`Last SHA: ${digits.prefix}; ${letters.prefix}; 1234567`, `Evidence: ${digits.prefix} elsewhere`));
		expect(out).toContain(`  - ${s8(digits.shas[0] as string)}: commit, no branch tip`);
		expect(out).toContain(`  - ${s8(letters.shas[0] as string)}: commit, no branch tip`);
		expect(out).not.toContain("1234567");
		// Outside a SHA field an all-digit token is a number, not a SHA.
		expect(await checkShas(item(`Evidence: build ${digits.prefix}`), dir)).toBeUndefined();
	});

	test("ignores hex-looking words, URLs and paths", async () => {
		repo();
		const words = [
			"decade facade deadbeef", // no digit, not a SHA field
			"1234567 20261213", // no letter, not a SHA field
			"/tmp/run-abc1234f/log, report-0badc0de1.md, sol121-1c1c46670e", // inside paths and names
			"https://example.org/?rev=5c3d72c and http://ci/x#c0ffee12", // inside URLs
			"e8bd1d", // too short
			"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", // sha256, too long
		];
		expect(await checkShas(item(`Evidence: ${words.join("; ")}`), dir)).toBeUndefined();
	});

	test("finds a commit only a worker's checkout has, without calling it a contradiction", async () => {
		const { a } = repo();
		remoteRef(BRANCH, a);
		const worker = path.join(root, "worker");
		git(["clone", "-q", dir, worker]);
		git(["commit", "-q", "--allow-empty", "-m", "W"], undefined, worker);
		const w = git(["rev-parse", "HEAD"], undefined, worker);
		const plain = path.join(root, "plain");
		fs.mkdirSync(plain);
		const note = [
			"- **#66 citations**",
			`  - Checkout: ${worker} (branch ${BRANCH})`,
			`  - Last SHA: ${w} (local R8); 0badc0de1`,
			"- **#71 graph**",
			`  - Checkout: ${plain}`,
			"  - Last SHA: 1c1c4667 (local)",
		].join("\n");
		const out = await facts(note);
		expect(out).toContain(`  - ${s8(w)}: commit in ${worker} (worker checkout), not in this clone`);
		expect(out).toContain("  - 0badc0de1: not found in this clone or the item's checkout");
		// A directory that is no git repository is not looked in.
		expect(out).toContain("- #71 graph\n  - 1c1c4667: not found in this clone\n");
		expect(out).not.toContain("! ");
	});

	test("still flags a worker's commit the notes call the remote tip when origin is elsewhere", async () => {
		const { a } = repo();
		remoteRef(BRANCH, a);
		const worker = path.join(root, "worker");
		git(["clone", "-q", dir, worker]);
		git(["commit", "-q", "--allow-empty", "-m", "W"], undefined, worker);
		const w = git(["rev-parse", "HEAD"], undefined, worker);
		const out = await facts(item(`Checkout: ${worker} (branch ${BRANCH})`, `Last SHA: remote ${w.slice(0, 10)}`));
		expect(out).toContain(`  - ! the notes call ${s8(w)} the remote tip, but origin/${BRANCH} is ${s8(a)}\n`);
		expect(out).toContain(`  - ${s8(w)}: commit in ${worker} (worker checkout), not in this clone`);
	});
});

describe("checkShas: labels against the tracking refs", () => {
	test("#60: a stale remote tip is flagged with its ancestry; a local SHA origin has is only noted", async () => {
		const { a, b } = repo();
		remoteRef(BRANCH, b);
		git(["branch", "-q", "-D", BRANCH]);
		for (const shas of [`${b} (local R9); remote ${a}`, `${b} (local R9), remote ${a}`]) {
			const out = await facts(item(`Checkout: /home/u/checkouts/adm60-r10 (branch ${BRANCH})`, `Last SHA: ${shas}`));
			expect(out).toContain(`  - ! the notes call ${s8(a)} the remote tip, but origin/${BRANCH} is ${s8(b)}; ${s8(b)} contains ${s8(a)} (origin moved ahead)`);
			expect(out).toContain(`  - the notes call ${s8(b)} local; origin/${BRANCH} also points at it`);
			expect(out).toContain(`  - branch ${BRANCH}: origin/${BRANCH} ${s8(b)}; local absent`);
			expect(out).toContain(`  - ${s8(a)}: commit, tip of local main`);
			expect(out.match(/^ {2}- ! /gm)).toHaveLength(1);
			expect(out).toContain("FETCH_HEAD was last written 2026-12-13 18:30 UTC (30 min before), a hint of when this clone last fetched.");
		}
	});

	test("a remote tip that origin does not contain says so", async () => {
		const { b, c } = repo();
		remoteRef(BRANCH, b);
		const out = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: remote ${c}`));
		expect(out).toContain(`  - ! the notes call ${s8(c)} the remote tip, but origin/${BRANCH} is ${s8(b)}; ${s8(b)} does not contain ${s8(c)}`);
	});

	test("#66: a pushed commit origin has moved past is history, not a contradiction", async () => {
		const { a, c } = repo();
		remoteRef(BRANCH, c);
		const out = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: ${a} (R7 pushed)`));
		expect(out).toContain(`  - ${s8(a)} pushed; origin/${BRANCH} has since moved ahead to ${s8(c)} (contains ${s8(a)})`);
		expect(out).not.toContain("! ");
	});

	test("a pushed commit origin does not contain is flagged", async () => {
		const { a, c } = repo();
		remoteRef(BRANCH, a);
		const out = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: ${c} (pushed)`));
		expect(out).toContain(`  - ! the notes say ${s8(c)} was pushed, but origin/${BRANCH} (${s8(a)}) does not contain it`);
	});

	test("mixed and exclusive labels: 'local and pushed', 'unpushed', 'not pushed'", async () => {
		const { b, c } = repo();
		remoteRef(BRANCH, b);
		const quiet = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: ${b} (local and pushed)`, `Next: ${c} (not pushed)`));
		expect(quiet).not.toContain("! ");
		expect(quiet).not.toContain("  - the notes");
		const tipAt = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: ${b} (unpushed)`));
		expect(tipAt).toContain(`  - ! the notes call ${s8(b)} unpushed, but origin/${BRANCH} points at it`);
		remoteRef(BRANCH, c);
		const contained = await facts(item(`Checkout: (branch ${BRANCH})`, `Last SHA: ${b} (local only)`));
		expect(contained).toContain(`  - ! the notes call ${s8(b)} unpushed, but origin/${BRANCH} (${s8(c)}) contains it`);
	});

	test("re-checks a tip label the note-taker wrote from earlier facts once origin has moved", async () => {
		const { b, c } = repo();
		remoteRef(BRANCH, c);
		const out = await facts(item(`Last SHA: ${b} (origin/${BRANCH} tip at check time)`));
		expect(out).toContain(`  - ! the notes call ${s8(b)} the remote tip, but origin/${BRANCH} is ${s8(c)}; ${s8(c)} contains ${s8(b)} (origin moved ahead)`);
	});

	test("containment and negated labels are no tip claim; a direct origin/<b> pairing is", async () => {
		const { a, b } = repo();
		remoteRef(BRANCH, b);
		for (const label of [`contained in origin/${BRANCH}`, `ancestor of origin/${BRANCH}`]) {
			const out = await facts(item(`Last SHA: ${a} (${label})`));
			expect(out).toContain(`  - ${s8(a)} pushed; origin/${BRANCH} has since moved ahead to ${s8(b)} (contains ${s8(a)})`);
			expect(out).not.toContain("! ");
		}
		const negated = await facts(item(`Last SHA: ${a} (not the remote tip of origin/${BRANCH})`));
		expect(negated).not.toContain("! ");
		expect(negated).not.toContain("  - the notes");
		for (const paired of [`${a} (origin/${BRANCH})`, `origin/${BRANCH} ${a}`]) {
			const out = await facts(item(`Last SHA: ${paired}`));
			expect(out).toContain(`  - ! the notes call ${s8(a)} the remote tip, but origin/${BRANCH} is ${s8(b)}; ${s8(b)} contains ${s8(a)} (origin moved ahead)`);
		}
	});

	test("a missing tracking ref is noted, not flagged: it says nothing about the server", async () => {
		const { a } = repo();
		const out = await facts(item("Checkout: branch docs/7-guide", `Last SHA: ${a} (MR head)`));
		expect(out).toContain("  - branch docs/7-guide: origin/docs/7-guide no tracking ref; local absent");
		expect(out).toContain(`  - the notes call ${s8(a)} the remote tip; this clone has no tracking ref origin/docs/7-guide`);
		expect(out).not.toContain("! ");
	});
});

describe("checkShas: which branch a SHA goes with", () => {
	test("binds each SHA to the branch named next to it, two pairs on one line", async () => {
		const { b, c } = repo();
		remoteRef(BRANCH, b);
		remoteRef("learn/66-text-field-offsets", c);
		const out = await facts(item(`Last SHA: origin/${BRANCH} ${b}, origin/learn/66-text-field-offsets ${c}`));
		expect(out).not.toContain("! ");
		const swapped = await facts(item(`Last SHA: origin/${BRANCH} ${c}, origin/learn/66-text-field-offsets ${b}`));
		expect(swapped).toContain(`! the notes call ${s8(c)} the remote tip, but origin/${BRANCH} is ${s8(b)}`);
		expect(swapped).toContain(`! the notes call ${s8(b)} the remote tip, but origin/learn/66-text-field-offsets is ${s8(c)}`);
	});

	test("abstains when a SHA's part of the line names two branches", async () => {
		const { a, b, c } = repo();
		remoteRef(BRANCH, b);
		remoteRef("learn/66-text-field-offsets", a);
		const out = await facts(item(`Last SHA: ${c} (remote; ${BRANCH} or learn/66-text-field-offsets)`));
		expect(out).not.toContain("! ");
	});

	test("accepts an explicit origin/<plain word> branch", async () => {
		const { a, b } = repo();
		remoteRef("main", b);
		const out = await facts(item(`Last SHA: origin/main ${a}`));
		expect(out).toContain(`  - ! the notes call ${s8(a)} the remote tip, but origin/main is ${s8(b)}; ${s8(b)} contains ${s8(a)} (origin moved ahead)`);
		expect(out).toContain(`  - branch main: origin/main ${s8(b)}; local ${s8(a)}`);
	});
});

describe("checkShas: failing soft", () => {
	test("starts no git after the time limit, even for a checkout path that resolves late", async () => {
		const { a } = repo();
		const slow = path.join(root, "slow");
		fs.mkdirSync(slow);
		const promises = fs.promises as { realpath: typeof fs.promises.realpath; stat: typeof fs.promises.stat };
		const { realpath, stat } = promises;
		// node's spawn() starts every child through ChildProcess.prototype.spawn (not in the typings).
		const proto = ChildProcess.prototype as unknown as { spawn: (this: ChildProcess, options: { args: string[] }) => unknown };
		const protoSpawn = proto.spawn;
		const { promise: gate, resolve: open } = Promise.withResolvers<void>();
		const { promise: statDone, resolve: onStat } = Promise.withResolvers<void>();
		const spawned: { args: string[]; afterReturn: boolean }[] = [];
		let returned = false;
		try {
			// The slow checkout's realpath answers only when the test says so, after checkShas has returned.
			promises.realpath = (async (p: fs.PathLike) => {
				if (p === slow) await gate;
				return realpath(p);
			}) as typeof realpath;
			promises.stat = (async (p: fs.PathLike) => {
				const s = await stat(p);
				if (p === slow) onStat();
				return s;
			}) as typeof stat;
			proto.spawn = function (this: ChildProcess, options: { args: string[] }) {
				spawned.push({ args: options.args, afterReturn: returned });
				return protoSpawn.call(this, options);
			};
			const result = await checkShas(item(`Checkout: ${slow}`, `Last SHA: ${a}`), dir, { timeoutMs: 300 });
			returned = true;
			expect(result?.checked).toBe(true);
			expect(spawned.length).toBeGreaterThanOrEqual(3);
			open();
			await statDone;
			// Let the late lookup's continuation run to where it would spawn.
			await new Promise(r => setImmediate(r));
			expect(spawned.filter(s => s.afterReturn)).toEqual([]);
		} finally {
			promises.realpath = realpath;
			promises.stat = stat;
			proto.spawn = protoSpawn;
		}
	});

	test("is quiet without a repository path and says 'not checked' when there is no repository at the root", async () => {
		const note = item("Last SHA: 0badc0de1");
		expect(await checkShas(note, undefined)).toBeUndefined();
		expect(await checkShas(note, dir)).toEqual({ checked: false, text: `(Git facts: the SHAs in these notes were not checked: no git repository at ${dir}.)` });
		const gone = path.join(dir, "gone");
		expect((await checkShas(note, gone))?.text).toBe(`(Git facts: the SHAs in these notes were not checked: ${gone} is not a directory.)`);
		// A plain directory inside a repository is not that repository.
		repo();
		const sub = path.join(dir, "src");
		fs.mkdirSync(sub);
		expect(await checkShas(note, sub)).toEqual({ checked: false, text: `(Git facts: the SHAs in these notes were not checked: no git repository at ${sub}.)` });
	});

	test("kills and reaps a git that ignores SIGTERM, with its children, at the time limit", async () => {
		repo();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin);
		const pids = path.join(root, "pids");
		const savedPath = process.env.PATH;
		try {
			process.env.PATH = bin;
			process.env.SHA_CHECK_TEST_PIDS = pids;
			expect((await checkShas(item("Last SHA: 0badc0de1"), dir))?.text).toStartWith("(Git facts: the SHAs in these notes were not checked: git is not available");
			fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\ntrap "" TERM\necho $$ >> "$SHA_CHECK_TEST_PIDS"\n/bin/sleep 5 &\necho $! >> "$SHA_CHECK_TEST_PIDS"\nwait\n', { mode: 0o755 });
			const started = Date.now();
			const result = await checkShas(item("Last SHA: 0badc0de1"), dir, { timeoutMs: 200 });
			expect(Date.now() - started).toBeLessThan(2_000);
			expect(result).toEqual({ checked: false, text: "(Git facts: the SHAs in these notes were not checked: git took longer than 200 ms.)" });
			const started2 = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
			expect(started2.length).toBeGreaterThanOrEqual(2);
			const alive = (pid: number) => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			// The direct children are reaped before checkShas returns; grandchildren are gone once init reaps them.
			for (let i = 0; i < 50 && started2.some(alive); i++) await Bun.sleep(20);
			expect(started2.filter(alive)).toEqual([]);
		} finally {
			process.env.PATH = savedPath;
			delete process.env.SHA_CHECK_TEST_PIDS;
		}
	});

	test("never returns more than 3,000 characters", async () => {
		const { a } = repo();
		const many = Array.from({ length: 25 }, (_, i) => `abc${1000 + i}`).join("; ");
		const big = await facts(`- **${"x".repeat(100)}**\n  - Checkout: branch a/${"b".repeat(760)}\n  - Last SHA: ${a}; ${many}\n`);
		expect(big.length).toBeLessThanOrEqual(3_000);
		expect(big).toContain("(more git facts cut to fit)");
		expect(big).toEndWith("This clone has no FETCH_HEAD, so when it last fetched is unknown.");
		const longPath = `/tmp/${"a".repeat(4_000)}`;
		expect((await checkShas(item("Last SHA: 0badc0de1"), longPath))?.text.length).toBeLessThanOrEqual(3_000);
	});

	test("the handoff calls facts facts only when the check succeeded", async () => {
		const lib = tempLibrary();
		lib.write(activeWorkPath("PM", "acme"), { kind: "active-work" }, item("Last SHA: 0badc0de1"));
		const failed = (await handoffText({ folder: "PM", projectId: "acme", projectPath: dir }, lib)) ?? "";
		expect(failed).not.toContain("the facts win");
		expect(failed).toEndWith(`(Git facts: the SHAs in these notes were not checked: no git repository at ${dir}.)`);
		repo();
		const ok = (await handoffText({ folder: "PM", projectId: "acme", projectPath: dir }, lib)) ?? "";
		expect(ok).toContain("the facts win");
		expect(ok).toContain("## Git facts (local git data of");
		fs.rmSync(lib.root, { recursive: true, force: true });
	});
});

describe("note-taker", () => {
	test("gets the git facts late in its input, after the memories and before the span", async () => {
		const { b, c } = repo();
		remoteRef(BRANCH, b);
		const lib = tempLibrary();
		lib.write(activeWorkPath("PM", "acme"), { kind: "active-work" }, `# Active work\n\n${item(`Checkout: (branch ${BRANCH})`, `Last SHA: remote ${c}`)}\n`);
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
		const facts = user.indexOf("## Git facts (local git data of");
		expect(facts).toBeGreaterThan(user.indexOf("## Existing memories"));
		expect(facts).toBeLessThan(user.indexOf("## Conversation span"));
		expect(user).toContain(`! the notes call ${s8(c)} the remote tip, but origin/${BRANCH} is ${s8(b)}`);
		expect(user).toContain("Checked 2026-12-13 19:00 UTC.");
		fs.rmSync(lib.root, { recursive: true, force: true });
	});
});
