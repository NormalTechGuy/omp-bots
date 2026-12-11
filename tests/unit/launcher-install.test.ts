import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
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
		const res = install(["--dry-run"]);
		expect(res.stderr).toBe("");
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("would run: rsync -a --delete");
		expect(res.stdout).toContain(`would run: install -m 600 ${path.join(REPO, "config.example.json")} ${path.join(fx.home, ".config", "omp-bots", "config.json")}`);
		const adir = path.join(fx.home, ".omp", "profiles", "pm", "agent");
		expect(res.stdout).toContain(`would write ${adir}/config.yml from agents/pm/config.yml`);
		expect(res.stdout).toContain(`would create ${adir}/PERSONALITY.md`);
		expect(res.stdout).toContain(`would create ${adir}/skills/pm-gitlab/SKILL.md`);
		expect(res.stdout).toContain(`would run: ln -sfn ${path.join(fx.home, ".local", "share", "omp-bots")} ${adir}/extensions/omp-bots`);
		expect(res.stdout).toContain(`library: ${path.join(fx.home, "Agents", "PM")}`);
		expect(res.stdout).toContain("dry run finished; nothing was changed");
		expect(snapshot(fx.root)).toEqual(before);
		expect(fx.ompCalls()).toEqual([]);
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
});

test("the shell scripts parse", () => {
	for (const script of ["bin/omp-bots", "install.sh", "uninstall.sh"]) {
		const res = Bun.spawnSync(["bash", "-n", path.join(REPO, script)], { stderr: "pipe" });
		expect({ script, status: res.exitCode, stderr: res.stderr.toString() }).toEqual({ script, status: 0, stderr: "" });
	}
});
