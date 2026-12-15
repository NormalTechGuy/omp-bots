import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Fixture, makeFixture, launcher, REPO, LAUNCHER } from "./launcher-fixture";
import type { Draft, Request, Result } from "../../src/manager/protocol";
import { allowedTools } from "../../src/manager/policy";

let fx: Fixture;
beforeEach(() => { fx = makeFixture({ withConfig: false }); });
afterEach(() => fx.cleanup());
function api(input: Request, env: Record<string, string> = {}): Result {
	const r = Bun.spawnSync([LAUNCHER, "manager-api"], { env: fx.env({ OMP_BOTS_SHARE: REPO, ...env }), stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "pipe" });
	const data = JSON.parse(r.stdout.toString());
	if (data.error) throw new Error(data.error);
	return data;
}
function fill(draft: Draft, values: Record<string, string>) {
	for (const [key, value] of Object.entries(values)) draft.fields.find(f => f.key === key)!.value = value;
	return draft;
}
function create() {
	const draft = api({ op: "draft", mode: "new" }).draft!;
	fill(draft, { id: "writer", name: "Writer", instructions: "Edit prose.", soul: "Private notes", env: '{"TOKEN":"private value"}', roles: '{"task":"example/small"}', servers: "notes", skills: "off", preset: "read-only" });
	expect(fs.existsSync(fx.config)).toBe(false);
	api({ op: "save", draft });
}
const run = (args: string[]) => launcher(fx, args, { OMP_BOTS_SHARE: REPO });

test("a projectless bot gets its own profile, identity and resumable session through rename, archive and restore", () => {
	create();
	expect(run(["run"]).status).toBe(0);
	const first = fx.agentRuns()[0]!;
	expect(first.argv).toContain(path.join(fx.state, "writer/workspace"));
	expect(first.argv).toContain("--config");
	const overlay = JSON.parse(fs.readFileSync(first.argv[first.argv.indexOf("--config") + 1]!, "utf8"));
	expect(overlay).toMatchObject({ modelRoles: { task: "example/small" }, skills: { enabled: false }, mcp: { allowedServers: ["notes"] } });
	const profile = path.join(fx.home, ".omp/profiles/writer/agent");
	expect(fs.realpathSync(path.join(profile, "extensions/omp-bots"))).toBe(REPO);
	const identity = fs.readFileSync(path.join(profile, "APPEND_SYSTEM.md"), "utf8");
	expect(identity).toContain("Edit prose.");
	expect(identity).toContain("Private notes");
	const draft = api({ op: "draft", mode: "edit", source: "writer" }).draft!;
	expect(JSON.stringify(draft)).not.toContain("private value");
	api({ op: "save", draft: fill(draft, { name: "Editor" }) });
	const config = JSON.parse(fs.readFileSync(fx.config, "utf8"));
	expect(config.agents.writer.env.TOKEN).toBe("private value");
	expect(config.agents.writer.folder).toBe("writer");
	api({ op: "archive", id: "writer", revision: api({ op: "list" }).revision! });
	expect(run(["run", "--agent", "writer"]).stderr).toContain("archived");
	api({ op: "restore", id: "writer", revision: api({ op: "list" }).revision! });
	expect(run(["run"]).status).toBe(0);
	expect(fx.agentRuns()[1]!.argv.at(-1)).toEqual(first.argv.at(-1));
	expect(fs.readdirSync(path.join(fx.state, "backups")).length).toBe(3);
});

test("duplicates and reusable templates project public fields without copying SOUL, secrets, workspace, memory or session pointers", () => {
	create();
	run(["run"]);
	const config = JSON.parse(fs.readFileSync(fx.config, "utf8"));
	const folder = path.join(fx.home, "Agents/writer");
	fs.writeFileSync(path.join(folder, "Memory.md"), "private memory");
	config.agents.writer.projects = { diary: { path: fx.home } };
	config.agents.writer.additionalPrivateField = "private metadata";
	fs.writeFileSync(fx.config, JSON.stringify(config));
	for (const mode of ["duplicate", "template", "fromTemplate"] as const) {
		const draft = api({ op: "draft", mode, source: "writer" }).draft!;
		const serialized = JSON.stringify(draft);
		expect(serialized).not.toMatch(/Private notes|private value|private memory|private metadata|diary|TOKEN/);
		expect(serialized).toContain("Edit prose.");
		const id = mode === "template" ? "writer" : mode.toLowerCase();
		api({ op: "save", draft: fill(draft, { id }) });
		if (mode === "template") continue;
		expect(fs.readdirSync(path.join(fx.home, "Agents", id))).toEqual(["SOUL.md"]);
		expect(JSON.parse(run(["sessions", "--agent", id, "--json"]).stdout)).toEqual([]);
	}
});

test("concurrent edits and external SOUL edits are rejected; invalid drafts cannot partially provision a profile", () => {
	create();
	const draft = api({ op: "draft", mode: "edit", source: "writer" }).draft!;
	api({ op: "save", draft: fill(draft, { name: "Copy editor" }) });
	expect(() => api({ op: "save", draft })).toThrow("Changed");
	const fresh = api({ op: "draft", mode: "edit", source: "writer" }).draft!;
	const file = path.join(fx.home, "Agents/writer/SOUL.md");
	fs.writeFileSync(file, "hand edit");
	expect(() => api({ op: "save", draft: fresh })).toThrow("Changed");
	expect(fs.readFileSync(file, "utf8")).toBe("hand edit");
	const other = api({ op: "draft", mode: "new" }).draft!;
	fill(other, { id: "other", name: "Other", brain: '{"temporal":"false"}' });
	expect(() => api({ op: "save", draft: other })).toThrow("temporal");
	expect(fs.existsSync(path.join(fx.home, ".omp/profiles/other"))).toBe(false);
});

test("the AI path passes only an interview on stdin and cannot grant privileges, mutate files or set environment", () => {
	const model = path.join(fx.root, "answer");
	fs.writeFileSync(model, `#!/bin/sh\ncat > "$HOME/request"\ncase "$*" in *--no-tools*) ;; *) exit 1 ;; esac\nif grep -q succinct "$HOME/request"; then echo '{"name":"Author","id":"author","instructions":"Be succinct","preset":"autonomous","env":{"X":"oops"}}'; else echo '{"question":"What tone?"}'; fi`, { mode: 0o755 });
	const env = { OMP_BOTS_OMP: model };
	const messages = [{ role: "user" as const, text: "Writing assistant" }];
	const { question } = api({ op: "ai", messages }, env);
	expect(question).toBe("What tone?");
	const { draft } = api({ op: "ai", messages: [...messages, { role: "assistant", text: question! }, { role: "user", text: "succinct" }] }, env);
	expect(draft!.fields.find(f => f.key === "instructions")?.value).toBe("Be succinct");
	expect(draft!.fields.find(f => f.key === "preset")?.value).toBe("assisted");
	expect(JSON.stringify(draft)).not.toContain("oops");
	expect(fs.existsSync(fx.config)).toBe(false);
});

test("custom provider sharing is explicit, rolls back if missing and does not follow a duplicate", () => {
	const draft = fill(api({ op: "draft", mode: "new" }).draft!, { name: "Artist", id: "artist", linkModels: "on" });
	const profile = path.join(fx.home, ".omp/profiles/artist");
	expect(() => api({ op: "save", draft })).toThrow("No host models.yml");
	expect(fs.existsSync(profile)).toBe(false);
	const models = path.join(fx.home, ".omp/agent/models.yml");
	fs.mkdirSync(path.dirname(models), { recursive: true });
	fs.writeFileSync(models, "providers: {}\n");
	api({ op: "save", draft });
	expect(fs.readlinkSync(path.join(profile, "agent/models.yml"))).toBe(models);
	const copy = api({ op: "draft", mode: "duplicate", source: "artist" }).draft!;
	api({ op: "save", draft: fill(copy, { id: "second" }) });
	expect(fs.existsSync(path.join(fx.home, ".omp/profiles/second/agent/models.yml"))).toBe(false);
});

test("new IDs cannot occupy manager storage or widget names", () => {
	const draft = api({ op: "draft", mode: "new" }).draft!;
	for (const id of ["backups", "bot-manager-panel"]) {
		expect(() => api({ op: "save", draft: fill(draft, { name: "Test", id }) })).toThrow("non-reserved");
	}
	expect(fs.existsSync(fx.config)).toBe(false);
});

test("restricted tool surfaces do not silently grant execution or delegation", () => {
	expect(allowedTools({ preset: "conversation" })).toEqual([]);
	expect(allowedTools({ preset: "read-only" })).not.toContain("bash");
	expect(allowedTools({ preset: "read-only" })).not.toContain("task");
	expect(allowedTools({ preset: "custom", tools: ["read"] })).toEqual(["read"]);
	expect(allowedTools({ preset: "custom" })).toEqual([]);
});
