import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Fixture, LAUNCHER, launcher, makeFixture, REPO } from "./launcher-fixture";
import { createChat } from "../../src/sessions/registry";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function readPointer(project: string): { sessionId?: string; sessionFile?: string | null; history?: { sessionId: string; endedAt?: string }[] } {
	return JSON.parse(fs.readFileSync(path.join(fx.state, "pm", `${project}.json`), "utf8"));
}

describe("omp-bots status", () => {
	test("reports the default agent and project with no session yet, without calling omp", () => {
		fx = makeFixture();
		const res = launcher(fx, ["status", "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			agent: "pm",
			name: "PM",
			project: "alpha",
			path: fx.projects.alpha,
			sessionId: null,
			sessionFile: null,
			running: false,
			sessionLeased: false,
		});
		expect(fx.ompCalls()).toEqual([]);
	});

	test("an empty catalog directs scripts to Bot Manager without prompting or launching OMP", () => {
		fx = makeFixture();
		fs.writeFileSync(fx.config, JSON.stringify({ version: 1, agents: {} }));
		for (const args of [[], ["status", "--json"], ["run"]]) {
			const res = launcher(fx, args);
			expect(res.status).toBe(1);
			expect(res.stderr).toContain("omp-bots bots");
			expect(res.stdout).toBe("");
		}
		expect(fx.ompCalls()).toEqual([]);
	});

	test("fails clearly without a config", () => {
		fx = makeFixture({ withConfig: false });
		const res = launcher(fx, ["status", "--json"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain(`no config at ${fx.config}`);
	});
});

describe("omp-bots doctor", () => {
	beforeEach(() => {
		fx = makeFixture();
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		delete cfg.agents.pm.env;
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		fs.mkdirSync(path.join(fx.library, "PM"), { recursive: true });
		const extensions = path.join(fx.home, ".omp/profiles/pm-test/agent/extensions");
		fs.mkdirSync(extensions, { recursive: true });
		fs.symlinkSync(REPO, path.join(extensions, "omp-bots"));
	});

	test("a healthy profile needs neither a first session nor a brain index", () => {
		const res = launcher(fx, ["doctor"], { OMP_BOTS_SHARE: REPO });
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("brain index not built yet");
		expect(res.stdout).toContain("running=false session=none");
		expect(res.stdout.trim()).toMatch(/\d+ passed, 0 failed$/);
	});

	test("counts all failures and still reports session status after failed checks", () => {
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.pm.brain = { temporal: "yes", rerank: -1 };
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		fs.rmdirSync(fx.projects.alpha);
		const res = launcher(fx, ["doctor"], { OMP_BOTS_SHARE: REPO, OMP_BOTS_OMP: "/bin/false" });
		expect(res.status).toBe(1);
		expect(res.stdout).toContain("--version failed");
		expect(res.stdout).toContain("brain.temporal must be");
		expect(res.stdout).toContain("brain.rerank must be");
		expect(res.stdout).toContain(`project dir missing: ${fx.projects.alpha}`);
		expect(res.stdout).toContain("running=false session=none");
		expect(res.stdout.trim()).toMatch(/\d+ passed, 4 failed$/);
	});
});

describe("omp-bots run", () => {
	test("with only archived bots, a bare terminal opens the manager but scripts never prompt", async () => {
		fx = makeFixture();
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.pm.archived = true;
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		const scripted = launcher(fx, []);
		expect(scripted.status).toBe(1);
		expect(scripted.stderr).toContain("no active bots");

		let output = "";
		let answered = false;
		const child = Bun.spawn(["bash", LAUNCHER], {
			env: fx.env({ OMP_BOTS_SHARE: REPO }),
			cwd: fx.root,
			timeout: 3000,
			terminal: {
				data(term, data) {
					output += Buffer.from(data).toString();
					if (!answered && output.includes("Enter to go back")) {
						answered = true;
						term.write("\r");
					}
				},
			},
		});
		try {
			expect(await child.exited).toBe(0);
			expect(output).toContain("Bot Manager");
			expect(output).toContain("Archived bots");
			expect(fx.agentRuns()).toEqual([]);
		} finally {
			child.terminal!.close();
		}
	});

	test("creates a pointer and reopens the same fixed session id on the next run", () => {
		fx = makeFixture();
		const first = launcher(fx, ["run", "--", "--verbose"]);
		expect(first.status).toBe(0);
		const sid = readPointer("alpha").sessionId;
		expect(sid).toMatch(UUID);

		const [run] = fx.agentRuns();
		expect(run?.argv).toEqual([
			"--profile",
			"pm-test",
			"--cwd",
			fx.projects.alpha,
			"--model",
			"acme/model-1",
			"--thinking",
			"high",
			"--session-id",
			sid as string,
			"--verbose",
		]);
		expect(run?.env).toMatchObject({
			OMP_BOTS_AGENT: "pm",
			OMP_BOTS_AGENT_NAME: "PM",
			OMP_BOTS_PROJECT: "alpha",
			OMP_BOTS_POINTER: path.join(fx.state, "pm", "alpha.json"),
			OMP_BOTS_CONFIG: fx.config,
			GLAB_CONFIG_DIR: path.join(fx.home, "glab"),
		});

		expect(launcher(fx, []).status).toBe(0);
		const runs = fx.agentRuns();
		expect(runs).toHaveLength(2);
		expect(runs[1]?.argv.slice(-2)).toEqual(["--session-id", sid as string]);
		expect(readPointer("alpha").sessionId).toBe(sid);
	});

	test("a second launch exits 3 while the first still holds the lock", async () => {
		fx = makeFixture();
		const first = Bun.spawn(["bash", path.join(REPO, "bin", "omp-bots"), "run"], {
			env: fx.env({ FAKE_OMP_SLEEP: "30" }),
			stdout: "ignore",
			stderr: "ignore",
		});
		const pidFile = path.join(fx.calls, "pid");
		try {
			// A real child process: wait for the fake omp to report it holds the lock (no fake clock can stand in).
			for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await Bun.sleep(50);
			expect(fs.existsSync(pidFile)).toBe(true);

			const second = launcher(fx, ["run"]);
			expect(second.status).toBe(3);
			expect(second.stderr).toContain("PM is already running for project alpha");
			expect(JSON.parse(launcher(fx, ["status", "--json"]).stdout).running).toBe(true);
			expect(fx.agentRuns()).toHaveLength(1);
		} finally {
			if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");
			else first.kill();
			await first.exited;
		}
		expect(JSON.parse(launcher(fx, ["status", "--json"]).stdout).running).toBe(false);
	});

	for (const project of ["alpha", ""]) {
		test(`independent opens and racing writers ${project || "without a project"}`, async () => {
			fx = makeFixture();
			if (!project) {
				const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
				delete cfg.agents.pm.projects;
				delete cfg.agents.pm.defaultProject;
				fs.writeFileSync(fx.config, JSON.stringify(cfg));
			}
			expect(launcher(fx, []).status).toBe(0);
			const id = readPointer(project || "_general").sessionId!;
			const open = (args: string[], pane: string) => Bun.spawn(["bash", path.join(REPO, "bin", "omp-bots"), ...args], {
				env: fx.env({ FAKE_OMP_SLEEP: "30", OMP_BOTS_PANE: pane }), stdout: "pipe", stderr: "ignore",
			});
			const racers = [open(["--session", id], "one"), open(["--session", id], "two")];
			const sibling = open(["--new"], "three");
			try {
				expect(await Promise.race(racers.map(p => p.exited))).toBe(3);
				await Promise.all([...racers, sibling].map(p => p.stdout.getReader().read()));
				const listed = JSON.parse(launcher(fx, ["sessions", "--json"]).stdout) as { id: string; running: boolean; pane: string }[];
				expect(listed).toHaveLength(2);
				expect(listed.every(row => row.running)).toBe(true);
				expect(listed.find(row => row.id !== id)?.pane).toBe("three");
				const status = JSON.parse(launcher(fx, ["status", "--session", id, "--json"]).stdout);
				expect(status).toMatchObject({ running: true, sessionId: id, project });
				expect(["one", "two"]).toContain(status.pane);
				expect(fx.agentRuns()).toHaveLength(3);
			} finally {
				for (const child of [...racers, sibling]) if (child.exitCode === null) child.kill();
				await Promise.all([...racers, sibling].map(p => p.exited));
			}
			expect(launcher(fx, ["run", "--session", id]).status).toBe(0);
			expect(launcher(fx, []).status).toBe(0);
			expect(fx.agentRuns().at(-1)?.argv.slice(-2)).toEqual(["--session-id", id]);
		});
	}

	test("an explicit session resolves its own project and refuses conflicting project selection", () => {
		fx = makeFixture();
		expect(launcher(fx, ["--project", "beta"]).status).toBe(0);
		const id = readPointer("beta").sessionId!;
		expect(launcher(fx, ["--session", id]).status).toBe(0);
		expect(fx.agentRuns().at(-1)?.argv.slice(2, 4)).toEqual(["--cwd", fx.projects.beta]);
		expect(launcher(fx, ["--session", id, "--project", "alpha"]).status).toBe(1);
		expect(launcher(fx, ["--session", "missing"]).status).toBe(1);
		expect(fx.agentRuns()).toHaveLength(2);
	});

	test("a legacy live flock blocks any same-project writer, even --new", async () => {
		fx = makeFixture();
		const dir = path.join(fx.state, "pm");
		fs.mkdirSync(dir, { recursive: true });
		const previous = { HOME: process.env.HOME, OMP_BOTS_CONFIG: process.env.OMP_BOTS_CONFIG, OMP_BOTS_STATE_DIR: process.env.OMP_BOTS_STATE_DIR };
		const scoped: string[] = [];
		try {
			Object.assign(process.env, { HOME: fx.home, OMP_BOTS_CONFIG: fx.config, OMP_BOTS_STATE_DIR: fx.state });
			for (const scope of ["private", "team"]) scoped.push(createChat("pm", "beta", scope, scope).id);
		} finally {
			for (const [k, v] of Object.entries(previous)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
		const lock = Bun.spawn(["flock", "-F", path.join(dir, "alpha.lock"), "bash", "-c", "echo ready; exec sleep 30"], { stdout: "pipe" });
		try {
			await lock.stdout.getReader().read();
			expect(launcher(fx, ["--new"]).status).toBe(3);
			expect(JSON.parse(launcher(fx, ["status", "--json"]).stdout).running).toBe(true);
			expect(fx.agentRuns()).toHaveLength(0);
			for (const id of scoped) {
				const res = launcher(fx, ["--session", id]);
				expect(res.status).toBe(3);
				expect(res.stderr).toContain("entire history");
			}
			expect(launcher(fx, ["--project", "beta", "--new"]).status).toBe(0);
		} finally {
			lock.kill();
			await lock.exited;
		}
	});

	test("refuses with exit 3 when another omp process holds the session lease", () => {
		fx = makeFixture();
		expect(launcher(fx, ["run"]).status).toBe(0);
		const res = launcher(fx, ["run"], { FAKE_OMP_HELD: "1" });
		expect(res.status).toBe(3);
		expect(res.stderr).toContain("is open in another omp process");
		expect(fx.agentRuns()).toHaveLength(1);
	});

	test("--new keeps the previous session in history and starts a fresh id", () => {
		fx = makeFixture();
		expect(launcher(fx, ["run"]).status).toBe(0);
		const old = readPointer("alpha").sessionId as string;
		expect(launcher(fx, ["run", "--new"]).status).toBe(0);
		const ptr = readPointer("alpha");
		expect(ptr.sessionId).toMatch(UUID);
		expect(ptr.sessionId).not.toBe(old);
		expect(ptr.history?.map(h => h.sessionId)).toEqual([old]);
		expect(ptr.history?.[0]?.endedAt).toBeString();
		expect(fx.agentRuns()[1]?.argv.slice(-2)).toEqual(["--session-id", ptr.sessionId as string]);

		const sessions = JSON.parse(launcher(fx, ["sessions", "--json"]).stdout) as { sessionId: string; current?: boolean }[];
		expect(sessions.map(s => [s.sessionId, s.current === true])).toEqual([
			[old, false],
			[ptr.sessionId as string, true],
		]);
	});

	test("--resume passes the file to omp and leaves the pointer alone", () => {
		fx = makeFixture();
		expect(launcher(fx, ["run", "--resume", "/tmp/some-session.jsonl"]).status).toBe(0);
		expect(fx.agentRuns()[0]?.argv.slice(-2)).toEqual(["--resume", "/tmp/some-session.jsonl"]);
		expect(fs.existsSync(path.join(fx.state, "pm", "alpha.json"))).toBe(false);
	});

	test("Tern restore selects the journal reached after a switch, not the launch command's old ID", () => {
		fx = makeFixture();
		expect(launcher(fx, []).status).toBe(0);
		const old = readPointer("alpha").sessionId!;
		const file = path.join(fx.root, "switched.jsonl");
		const id = crypto.randomUUID();
		fs.writeFileSync(file, JSON.stringify({ type: "session", id, cwd: fx.projects.alpha }) + "\n");
		expect(launcher(fx, ["--session", old, "--restore", file]).status).toBe(0);
		expect(readPointer("alpha")).toMatchObject({ sessionId: id, sessionFile: file });
		expect(fx.agentRuns().at(-1)?.argv.slice(-2)).toEqual(["--restore", file]);
	});

	test("an ephemeral conversation neither claims nor replaces the selected chat", () => {
		fx = makeFixture();
		expect(launcher(fx, []).status).toBe(0);
		const before = readPointer("alpha");
		expect(launcher(fx, ["--new", "--", "--no-session"]).status).toBe(0);
		expect(fx.agentRuns().at(-1)?.argv).not.toContain("--session-id");
		expect(readPointer("alpha")).toEqual(before);
		expect(JSON.parse(launcher(fx, ["sessions", "--json"]).stdout)).toHaveLength(1);
	});

	test("an unknown project fails clearly and starts nothing", () => {
		fx = makeFixture();
		const res = launcher(fx, ["run", "--project", "nope"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("project 'nope' is not configured for agent 'pm' (configured: alpha, beta)");
		expect(fx.ompCalls()).toEqual([]);
	});

	test("a missing project directory fails before taking the lock", () => {
		fx = makeFixture();
		fs.rmSync(fx.projects.alpha, { recursive: true });
		const res = launcher(fx, ["run"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain(`project directory ${fx.projects.alpha} does not exist`);
		expect(fx.agentRuns()).toEqual([]);
	});
});

describe("omp-bots use", () => {
	test("switches the project that status and run open by default", () => {
		fx = makeFixture();
		const res = launcher(fx, ["use", "beta"]);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("PM now opens project beta");
		expect(JSON.parse(launcher(fx, ["status", "--json"]).stdout).project).toBe("beta");

		expect(launcher(fx, ["run"]).status).toBe(0);
		expect(fx.agentRuns()[0]?.argv.slice(2, 4)).toEqual(["--cwd", fx.projects.beta]);
		expect(readPointer("beta").sessionId).toMatch(UUID);
		expect(fs.existsSync(path.join(fx.state, "pm", "alpha.json"))).toBe(false);

		const projects = JSON.parse(launcher(fx, ["projects", "--json"]).stdout) as { id: string; current: boolean }[];
		expect(projects.map(p => [p.id, p.current])).toEqual([
			["alpha", false],
			["beta", true],
		]);
	});

	test("rejects a project that is not configured", () => {
		fx = makeFixture();
		const res = launcher(fx, ["use", "gamma"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("project 'gamma' is not configured");
		expect(fs.existsSync(path.join(fx.state, "pm", "current-project"))).toBe(false);
	});
});

describe("omp-bots render", () => {
	test("replaces every placeholder literally, even with & and backslashes in the name", () => {
		fx = makeFixture({ name: "R&D \\1 Bot", template: "I am {{NAME}}.\nConfig: {{CONFIG}}\nLibrary: {{LIBRARY}}\n{{NAME}} {{NAME}}\n" });
		const res = launcher(fx, ["render"]);
		expect(res.status).toBe(0);
		const out = fs.readFileSync(path.join(fx.home, ".omp", "profiles", "pm-test", "agent", "APPEND_SYSTEM.md"), "utf8");
		expect(out).toBe(
			`I am R&D \\1 Bot.\nConfig: ${fx.config}\nLibrary: ${path.join(fx.library, "R&D \\1 Bot")}\nR&D \\1 Bot R&D \\1 Bot\n`,
		);
	});

	test("copies the template SOUL into the library once and renders it without comments", () => {
		fx = makeFixture({ template: "Base {{NAME}}\n\n{{SOUL}}\n\nEnd\n", soul: "<!--\nHow to edit this.\n-->\n\n# Character\n\nKind {{NAME}}.\n\n\n\nEnd of soul\n" });
		expect(launcher(fx, ["render"]).status).toBe(0);
		const out = fs.readFileSync(path.join(fx.home, ".omp", "profiles", "pm-test", "agent", "APPEND_SYSTEM.md"), "utf8");
		expect(out).toBe("Base PM\n\n# Character\n\nKind PM.\n\nEnd of soul\n\nEnd\n");
		expect(fs.readFileSync(path.join(fx.library, "PM", "SOUL.md"), "utf8")).toBe(fs.readFileSync(path.join(fx.share, "agents", "pm", "SOUL.md"), "utf8"));
	});

	test("the agent's own SOUL wins over the template and is never overwritten", () => {
		fx = makeFixture({ template: "Base {{NAME}}\n\n{{SOUL}}\n\nEnd\n", soul: "# Template soul\n" });
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.pm.folder = "Manager";
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		const mine = "---\ntags: [agent]\n---\n# Mine\n<!-- a note to myself -->\nShort answers.\n";
		fs.mkdirSync(path.join(fx.library, "Manager"), { recursive: true });
		fs.writeFileSync(path.join(fx.library, "Manager", "SOUL.md"), mine);
		expect(launcher(fx, ["render"]).status).toBe(0);
		const out = fs.readFileSync(path.join(fx.home, ".omp", "profiles", "pm-test", "agent", "APPEND_SYSTEM.md"), "utf8");
		expect(out).toBe("Base PM\n\n# Mine\n\nShort answers.\n\nEnd\n");
		expect(fs.readFileSync(path.join(fx.library, "Manager", "SOUL.md"), "utf8")).toBe(mine);
	});

	test("the shipped pm template renders with no placeholder or comment left", () => {
		fx = makeFixture();
		const res = launcher(fx, ["render"], { OMP_BOTS_SHARE: REPO });
		expect(res.status).toBe(0);
		const out = fs.readFileSync(path.join(fx.home, ".omp", "profiles", "pm-test", "agent", "APPEND_SYSTEM.md"), "utf8");
		expect(out).not.toContain("{{");
		expect(out).not.toContain("<!--");
		expect(out).toContain("You are PM, the owner's persistent project manager");
		expect(out).toContain("# Character");
		expect(out).toContain(path.join(fx.library, "PM", "SOUL.md"));
		expect(out).toContain(fx.config);
	});

	test("a bot can replace the system prompt; workers never see the file and switching back restores the default", () => {
		fx = makeFixture({ template: "You are {{NAME}}.\n" });
		const profile = path.join(fx.home, ".omp/profiles/pm-test/agent");
		const set = (systemPrompt?: string) => {
			const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
			cfg.agents.pm.systemPrompt = systemPrompt;
			fs.writeFileSync(fx.config, JSON.stringify(cfg));
		};
		expect(launcher(fx, ["run"]).status).toBe(0);
		expect(fx.agentRuns().at(-1)!.argv).not.toContain("--system-prompt");
		expect(fs.readdirSync(profile)).toEqual(["APPEND_SYSTEM.md"]);

		set("replace");
		expect(launcher(fx, ["run", "--", "--mode", "rpc"]).status).toBe(0);
		const { argv } = fx.agentRuns().at(-1)!;
		const file = argv[argv.indexOf("--system-prompt") + 1]!;
		expect(fs.readFileSync(file, "utf8")).toBe("You are PM.\n");
		expect(argv.slice(-2)).toEqual(["--mode", "rpc"]);
		// omp gives a discovered SYSTEM.md or APPEND_SYSTEM.md to other sessions of the profile too.
		expect(fs.readdirSync(profile)).toEqual(["BOT_SYSTEM.md"]);

		set("append");
		expect(launcher(fx, ["run"]).status).toBe(0);
		expect(fx.agentRuns().at(-1)!.argv).not.toContain("--system-prompt");
		expect(fs.readdirSync(profile)).toEqual(["APPEND_SYSTEM.md"]);

		set("only");
		const bad = launcher(fx, ["run"]);
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain('systemPrompt must be "append" or "replace"');
	});

	test("replacing the prompt without an identity fails instead of launching the default prompt", () => {
		fx = makeFixture();
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.pm.systemPrompt = "replace";
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		const res = launcher(fx, ["run"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("no rendered identity");
		expect(fx.agentRuns()).toEqual([]);
	});

	test("fails clearly when the agent has no template", () => {
		fx = makeFixture();
		const res = launcher(fx, ["render"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain(`no identity template at ${path.join(fx.share, "agents", "pm", "APPEND_SYSTEM.md.tpl")}`);
	});
});

describe("omp-bots tern-plugin", () => {
	test("copies the plugin with its agents as a Luau module: labels escaped, no paths", () => {
		fx = makeFixture();
		const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
		cfg.agents.pm.tern = { label: 'PM "v2" \\ new\nline', keys: ["ctrl+alt+shift+p"] };
		fs.writeFileSync(fx.config, JSON.stringify(cfg));
		const res = launcher(fx, ["tern-plugin", path.join(fx.root, "phone")], { OMP_BOTS_SHARE: REPO });
		expect(res.status).toBe(0);
		const dest = path.join(fx.root, "phone", "omp-bots");
		expect(res.stdout.trim()).toBe(dest);
		for (const f of ["plugin.toml", "window.luau", "host.luau"]) {
			expect(fs.readFileSync(path.join(dest, f), "utf8")).toBe(fs.readFileSync(path.join(REPO, "tern-plugin", f), "utf8"));
		}
		const agents = fs.readFileSync(path.join(dest, "agents.luau"), "utf8");
		expect(agents.split("\n").filter(l => l.includes("{ id"))).toEqual([
			'\t{ id = "pm", name = "PM \\"v2\\" \\\\ new\\nline", keys = {"ctrl+alt+shift+p"}, projects = {"alpha", "beta"}, defaultProject = "alpha" },',
		]);
		expect(agents).toStartWith("-- Written by `omp-bots tern-plugin`");
		expect(agents).toEndWith("\n}\n");
		expect(agents).not.toContain(fx.root);
	});
});
