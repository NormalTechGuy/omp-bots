import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Fixture, makeFixture, REPO } from "./launcher-fixture";

let fx: Fixture;
afterEach(() => fx?.cleanup());

/** Every path under `dir` with its type, size and mode: what a dry run must leave untouched. */
function snapshot(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { recursive: true }) as string[]) {
		const st = fs.lstatSync(path.join(dir, entry));
		out.push(`${entry} ${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"} ${st.size} ${st.mode.toString(8)} ${st.mtimeMs}`);
	}
	return out.sort();
}

function install(args: string[]) {
	// No XDG_* or OMP_BOTS_* variables: every path derives from the temp HOME.
	const env = fx.env();
	delete env.OMP_BOTS_SHARE;
	const res = Bun.spawnSync(["bash", path.join(REPO, "install.sh"), ...args], { env, cwd: fx.root, stdout: "pipe", stderr: "pipe" });
	return { status: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

describe("install.sh --dry-run", () => {
	test("prints the plan for a fresh home and changes nothing", () => {
		fx = makeFixture({ withConfig: false });
		const before = snapshot(fx.root);
		const res = install(["--dry-run", "--no-broker"]);
		expect(res.stderr).toBe("");
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("would run: rsync -a --delete");
		expect(res.stdout).toContain("would open Bot Manager");
		expect(res.stdout).not.toContain("omp profile");
		expect(res.stdout).not.toContain("library:");
		expect(res.stdout).not.toContain("fetch-reranker.sh");
		expect(res.stdout).toContain("dry run finished; nothing was changed");
		expect(snapshot(fx.root)).toEqual(before);
		expect(fx.ompCalls()).toEqual([]);
	});

	test("an empty installation can be updated without opening setup or inventing a requested bot", () => {
		fx = makeFixture();
		fs.writeFileSync(fx.config, JSON.stringify({ version: 1, agents: {} }));
		const before = snapshot(fx.root);
		const update = install(["--dry-run", "--no-broker", "--no-tern"]);
		expect(update.status).toBe(0);
		expect(update.stdout).toContain("application files");
		expect(update.stdout).not.toContain("would open Bot Manager");
		expect(install(["--dry-run", "--agent", "pm"]).status).toBe(1);
		expect(snapshot(fx.root)).toEqual(before);
	});

	test("with an existing profile, plans only to add missing settings and does not ask omp", () => {
		fx = makeFixture();
		const adir = path.join(fx.home, ".omp", "profiles", "pm-test", "agent");
		fs.mkdirSync(adir, { recursive: true });
		fs.writeFileSync(path.join(adir, "config.yml"), "memory:\n  backend: mnemopi\n");
		fs.writeFileSync(path.join(adir, "PERSONALITY.md"), "my own edits\n");
		const before = snapshot(fx.root);
		const res = install(["--dry-run", "--no-tern", "--no-broker", "--agent", "pm"]);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("would add only the settings from");
		expect(res.stdout).not.toContain(`would write ${adir}/config.yml`);
		expect(res.stdout).toContain(`would replace ${adir}/PERSONALITY.md (old copy backed up)`);
		expect(res.stdout).not.toContain("auth-broker");
		expect(res.stdout).not.toContain("tern plugin link");
		expect(snapshot(fx.root)).toEqual(before);
		expect(fx.ompCalls()).toEqual([]);
	});

	test("an agent that is not configured stops the install before any profile work", () => {
		fx = makeFixture();
		const before = snapshot(fx.root);
		const res = install(["--dry-run", "--agent", "nobody"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("agent 'nobody' is not in");
		expect(res.stdout).not.toContain("omp profile");
		expect(snapshot(fx.root)).toEqual(before);
	});

	test("an agent with invalid search options is skipped, the others are set up; naming it stops before any change", () => {
		fx = makeFixture();
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.bad = { name: "Bad", profile: "bad-test", projects: {}, brain: { rerank: { maxTokens: 3 } } };
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		const before = snapshot(fx.root);
		const res = install(["--dry-run", "--no-tern", "--no-broker"]);
		expect(res.status).toBe(0);
		expect(res.stderr).toContain("agent 'bad': brain.rerank.maxTokens must be a whole number from 16 to 8192, not 3");
		expect(res.stderr).toContain("agent 'bad' skipped until its search options are fixed");
		expect(res.stdout).toContain("agent 'pm': omp profile 'pm-test'");
		expect(res.stdout).not.toContain("omp profile 'bad-test'");
		const named = install(["--dry-run", "--agent", "bad"]);
		expect(named.status).toBe(1);
		expect(named.stderr).toContain("agent 'bad' has invalid search options");
		expect(named.stdout).not.toContain("application files");
		expect(snapshot(fx.root)).toEqual(before);
	});
});

describe("install.sh --dry-run: shared dependencies come from the valid agents only", () => {
	/** A dry run with these agents' `brain` blocks (undefined = none); the home must stay untouched. */
	function plan(brains: Record<string, unknown>, args: string[] = []) {
		fx = makeFixture();
		const agents: Record<string, unknown> = {};
		for (const [id, brain] of Object.entries(brains)) agents[id] = { name: id, profile: `${id}-test`, projects: {}, ...(brain === undefined ? {} : { brain }) };
		fs.writeFileSync(fx.config, JSON.stringify({ version: 1, library: fx.library, agents }));
		const before = snapshot(fx.root);
		const res = install(["--dry-run", "--no-tern", "--no-broker", ...args]);
		expect(snapshot(fx.root)).toEqual(before);
		return {
			...res,
			onnx: res.stdout.includes("dependencies (with the reranker's ONNX runtime)") && !res.stdout.includes("--omit optional"),
			plain: res.stdout.includes("--omit optional"),
			fetch: res.stdout.includes("fetch-reranker.sh"),
			wrote: res.stdout.includes("application files"),
		};
	}

	test("a valid agent's reranker is planned even when another agent's brain is malformed", () => {
		const r = plan({ good: { rerank: true }, bad: "oops" }, ["--agent", "good"]);
		expect([r.status, r.onnx, r.fetch]).toEqual([0, true, true]);
		expect(r.stderr).toContain("agent 'bad': brain must be an object");
	});

	test("a skipped agent's reranker is not planned, with or without --agent", () => {
		for (const args of [[], ["--agent", "good"]]) {
			const r = plan({ good: {}, bad: { rerank: { maxTokens: 3 } } }, args);
			expect([r.status, r.plain, r.onnx, r.fetch]).toEqual([0, true, false, false]);
		}
	});

	test("valid agents that are not selected still count for the shared installation; --reranker asks for both", () => {
		expect(plan({ good: {}, other: { rerank: true } }, ["--agent", "good"])).toMatchObject({ status: 0, onnx: true, fetch: true });
		expect(plan({ good: {} }, ["--reranker"])).toMatchObject({ status: 0, onnx: true, fetch: true });
		expect(plan({ good: { temporal: true } })).toMatchObject({ status: 0, plain: true, onnx: false, fetch: false });
	});

	test("an agent with its own model directory needs the runtime but not the managed model", () => {
		expect(plan({ good: { rerank: { modelDir: "/models/hs" } } })).toMatchObject({ status: 0, onnx: true, fetch: false });
	});

	test("an unknown setting name is reported, not fatal to the others", () => {
		const r = plan({ good: {}, bad: { rerank: { constructor: 2 } } });
		expect([r.status, r.wrote, r.onnx]).toEqual([0, true, false]);
		expect(r.stderr).toContain('agent \'bad\': brain.rerank has an unknown setting "constructor"');
	});

	test("nothing is written when no requested agent can be set up, or one named does not exist", () => {
		const allBad = plan({ bad: { rerank: { maxTokens: 3 } }, worse: { temporal: "yes" } });
		expect([allBad.status, allBad.wrote, allBad.onnx, allBad.fetch]).toEqual([1, false, false, false]);
		expect(allBad.stderr).toContain("can be set up (see above); nothing was changed");
		const unknown = plan({ good: { rerank: true } }, ["--agent", "nobody"]);
		expect([unknown.status, unknown.wrote]).toEqual([1, false]);
		expect(unknown.stderr).toContain("agent 'nobody' is not in");
	});
});

test("the shell scripts parse", () => {
	for (const script of ["bin/omp-bots", "install.sh", "uninstall.sh", "scripts/fetch-reranker.sh"]) {
		const res = Bun.spawnSync(["bash", "-n", path.join(REPO, script)], { stderr: "pipe" });
		expect({ script, status: res.exitCode, stderr: res.stderr.toString() }).toEqual({ script, status: 0, stderr: "" });
	}
});

describe("scripts/fetch-reranker.sh", () => {
	/** Runs the script against `dir` with a fake curl that writes "partial" (and then fails when `fail`). */
	function fetch(dir: string, fail: boolean) {
		const bin = fs.mkdtempSync(path.join(path.dirname(dir), "bin-"));
		fs.writeFileSync(
			path.join(bin, "curl"),
			'#!/usr/bin/env bash\nout=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\nprintf partial > "$out"\n[ -n "$FAKE_CURL_FAIL" ] && exit 22\nexit 0\n',
			{ mode: 0o755 },
		);
		const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...(fail ? { FAKE_CURL_FAIL: "1" } : {}) };
		const res = Bun.spawnSync(["bash", path.join(REPO, "scripts", "fetch-reranker.sh"), dir], { env, stdout: "pipe", stderr: "pipe" });
		return { status: res.exitCode, out: res.stdout.toString() + res.stderr.toString() };
	}
	const leftovers = (dir: string) => fs.readdirSync(dir).filter(f => f.startsWith(".fetch."));

	test("a stale file that fails its hash is set aside and a failed transfer leaves the model unverified", () => {
		const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-fetch-")), "m");
		fs.mkdirSync(path.join(dir, "onnx"), { recursive: true });
		fs.writeFileSync(path.join(dir, "onnx", "model.onnx"), "an old, different model");
		fs.writeFileSync(path.join(dir, ".verified"), "from an earlier run");
		const res = fetch(dir, true);
		expect(res.status).toBe(1);
		expect(res.out).toContain("did not match its pinned hash");
		expect(fs.existsSync(path.join(dir, "onnx", "model.onnx"))).toBe(false);
		expect(fs.readdirSync(path.join(dir, ".rejected"))).toHaveLength(1);
		expect(fs.existsSync(path.join(dir, ".verified"))).toBe(false);
		expect(leftovers(dir)).toEqual([]);
		fs.rmSync(path.dirname(dir), { recursive: true, force: true });
	});

	test("a download whose hash does not match is not installed and nothing is marked verified", () => {
		const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-fetch-")), "m");
		const res = fetch(dir, false);
		expect(res.status).toBe(1);
		expect(res.out).toContain("onnx/model.onnx has sha256");
		expect(fs.existsSync(path.join(dir, "onnx", "model.onnx"))).toBe(false);
		expect(fs.existsSync(path.join(dir, ".verified"))).toBe(false);
		expect(leftovers(dir)).toEqual([]);
		fs.rmSync(path.dirname(dir), { recursive: true, force: true });
	});
});
