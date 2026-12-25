import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Fixture, makeFixture, launcher, REPO, LAUNCHER } from "./launcher-fixture";
import type { Draft, Request, Result } from "../../src/manager/protocol";
import type { Menu, MenuAction } from "../../src/sessions/types";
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

test("the built-in PM is opt-in, editable and independent of a saved pm template", () => {
	const list = api({ op: "list" });
	expect(list.bots).toEqual([]);
	const pm = list.templates!.find(t => t.name === "Project Manager")!;
	const draft = api({ op: "draft", mode: "fromTemplate", source: pm.id }).draft!;
	expect(fs.existsSync(fx.config)).toBe(false);
	expect(fs.existsSync(path.join(fx.home, ".omp/profiles/pm"))).toBe(false);
	api({ op: "save", draft: fill(draft, { id: "studio-pm", name: "Studio lead" }) });
	expect(run(["run", "--agent", "studio-pm"]).status).toBe(0);
	const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
	expect(cfg.agents["studio-pm"]).toMatchObject({ preset: "assisted", projects: {} });
	expect(cfg.templates).toBeUndefined();
	const identity = fs.readFileSync(path.join(fx.home, ".omp/profiles/studio-pm/agent/APPEND_SYSTEM.md"), "utf8");
	expect(identity).toContain("Studio lead");
	expect(identity).toContain("project manager");
	expect(identity).toContain("acceptance criteria");
	const custom = api({ op: "draft", mode: "template", source: "studio-pm" }).draft!;
	api({ op: "save", draft: fill(custom, { id: "pm", name: "My PM", instructions: "My own workflow." }) });
	expect(api({ op: "list" }).templates).toEqual(expect.arrayContaining([pm, { id: "pm", name: "My PM" }]));
	const role = (source: string) => api({ op: "draft", mode: "fromTemplate", source }).draft!.fields.find(f => f.key === "instructions")!.value;
	expect(role("pm")).toBe("My own workflow.");
	expect(role(pm.id)).toContain("project manager");
});

test("the built-in assistant replaces omp's prompt, lists its tools and keeps both through edits and copies", () => {
	const draft = api({ op: "draft", mode: "fromTemplate", source: "builtin:assistant" }).draft!;
	api({ op: "save", draft: fill(draft, { id: "ada", name: "Ada" }) });
	const saved = () => JSON.parse(fs.readFileSync(fx.config, "utf8")).agents;
	expect(saved().ada).toMatchObject({ systemPrompt: "replace", preset: "custom", template: "general" });
	expect(allowedTools(saved().ada)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(bash|edit|eval|task)$/)]));
	expect(run(["run", "--agent", "ada"]).status).toBe(0);
	const { argv } = fx.agentRuns().at(-1)!;
	const prompt = fs.readFileSync(argv[argv.indexOf("--system-prompt") + 1]!, "utf8");
	expect(prompt).toStartWith("You are Ada");
	expect(prompt).toContain("everyday life");
	const copy = api({ op: "draft", mode: "duplicate", source: "ada" }).draft!;
	api({ op: "save", draft: fill(copy, { id: "bea" }) });
	expect(saved().bea.systemPrompt).toBe("replace");
	const edit = api({ op: "draft", mode: "edit", source: "bea" }).draft!;
	api({ op: "save", draft: fill(edit, { systemPrompt: "append" }) });
	expect(saved().bea).not.toHaveProperty("systemPrompt");
	expect(saved().ada.systemPrompt).toBe("replace");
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

test("new profiles honour the installed broker preference even with a leftover token", () => {
	fs.mkdirSync(path.join(fx.home, ".omp"));
	fs.writeFileSync(path.join(fx.home, ".omp/auth-broker.token"), "");
	fs.mkdirSync(fx.state, { recursive: true });
	for (const [id, enabled] of [["standalone", false], ["connected", true]] as const) {
		fs.writeFileSync(path.join(fx.state, ".broker-enabled"), enabled ? "1\n" : "0\n");
		api({ op: "save", draft: fill(api({ op: "draft", mode: "new" }).draft!, { id, name: id }) });
		const profile = path.join(fx.home, ".omp/profiles", id);
		expect(fs.existsSync(path.join(profile, "auth-broker.token"))).toBe(enabled);
		expect(fs.readFileSync(path.join(profile, "agent/config.yml"), "utf8").includes("broker:")).toBe(enabled);
	}
});

test("model browsing and saving use the intended profile, not the host catalog", () => {
	const omp = path.join(fx.root, "catalog");
	fs.writeFileSync(omp, `#!/bin/sh
set -eu
test "$1" = --profile && test "$3" = models || exit 1
if test -L "$HOME/.omp/profiles/$2/agent/models.yml"; then
	echo '{"models":[{"selector":"studio/editor"}]}'
else
	echo '{"models":[]}'
fi
`, { mode: 0o755 });
	const env = { OMP_BOTS_OMP: omp };
	fs.mkdirSync(path.join(fx.home, ".omp/agent"), { recursive: true });
	fs.writeFileSync(path.join(fx.home, ".omp/agent/models.yml"), "providers: {}\n");
	expect(api({ op: "models" }, env).models).toEqual([]);
	expect(api({ op: "models", linkModels: true }, env).models).toEqual(["studio/editor"]);
	const draft = fill(api({ op: "draft", mode: "new" }).draft!, { id: "editor", name: "Editor", model: "studio/editor" });
	expect(() => api({ op: "save", draft }, env)).toThrow("Model unavailable");
	expect(fs.readdirSync(path.join(fx.home, ".omp/profiles"))).toEqual([]);
	expect(fs.existsSync(fx.config)).toBe(false);
	api({ op: "save", draft: fill(draft, { linkModels: "on" }) }, env);
	expect(api({ op: "models", source: "editor" }, env).models).toEqual(["studio/editor"]);
	expect(fs.readdirSync(path.join(fx.home, ".omp/profiles"))).toEqual(["editor"]);
});

test("new IDs cannot occupy manager storage or widget names", () => {
	const draft = api({ op: "draft", mode: "new" }).draft!;
	for (const id of ["backups", "bot-manager-panel"]) {
		expect(() => api({ op: "save", draft: fill(draft, { name: "Test", id }) })).toThrow("non-reserved");
	}
	expect(fs.existsSync(fx.config)).toBe(false);
});

function menu(action: MenuAction) {
	return api({ op: "menu", action }).menu!;
}
function choose(screen: Menu, label: string) {
	const row = screen.items.find(x => x.label === label);
	if (!row) throw new Error(`Missing ${label} on ${screen.title}: ${screen.items.map(x => x.label).join(", ")}`);
	return menu(row.action);
}
function enter(screen: Menu, value: string) {
	return menu({ ...screen.input!.action, value });
}

test("colleague settings keep independent exceptions and reject stale selections", () => {
	create();
	const cfg = JSON.parse(fs.readFileSync(fx.config, "utf8"));
	cfg.agents.editor = { name: "Editor", projects: { review: { path: fx.home } } };
	fs.writeFileSync(fx.config, JSON.stringify(cfg));
	const root = { page: "colleagues", agent: "writer" };
	const bots = choose(menu(root), "Individual bots");
	expect(choose(bots, "Add Editor · editor").items[0]?.label).toBe("Remove Editor · editor");
	expect(() => choose(bots, "Add Editor · editor")).toThrow("Choices changed");
	const projects = choose(menu(root), "Additional projects");
	expect(choose(projects, "Add review").items[0]?.label).toBe("Remove review");
	expect(menu({ ...root, agent: "editor" }).items.map(i => i.detail)).toEqual(["0 selected", "0 selected"]);
	choose(choose(menu(root), "Individual bots"), "Remove Editor · editor");
	expect(menu(root).items.map(i => i.detail)).toEqual(["1 selected", "0 selected"]);
});

test("both managers can address same-title projectless sessions, archive without deleting and resume the selected sibling", () => {
	create();
	const list = { page: "sessions", agent: "writer" };
	const resume = { ...list, page: "resume" };
	const first = enter(choose(choose(menu(list), "New session"), "Private"), "Draft").launch!;
	const other = enter(choose(choose(menu(list), "New session"), "Unassigned"), "Draft").launch!;
	expect(first.id).not.toBe(other.id);
	expect(menu(resume).launch?.id).toBe(other.id);
	const rows = menu(list).items.filter(x => x.label === "Draft");
	expect(rows.find(row => row.action.id === other.id)?.detail).toContain("No project");
	const chat = menu(rows.find(row => row.detail?.includes("private"))!.action);
	expect(chat.items.some(x => x.label.includes("Share"))).toBe(false);
	const renamed = enter(choose(chat, "Rename"), "Private edit");
	expect(choose(renamed, "Open session").launch?.id).toBe(first.id);
	expect(menu(resume).launch?.id).toBe(first.id);
	const active = choose(choose(renamed, "Archive session"), "Confirm archive");
	expect(active.items.some(x => x.action.id === first.id)).toBe(false);
	expect(menu(resume).launch?.id).toBe(other.id);
	const restored = choose(choose(choose(active, "Archived sessions"), "Private edit"), "Restore session");
	expect(choose(choose(restored, "Private edit"), "Open session").launch?.id).toBe(first.id);
});

test("host-issued sharing actions preview ceilings, bind approvals to revisions and enforce revocation on stale menus", () => {
	create();
	const home = menu({ page: "spaces" });
	expect(home.detail).toContain("_shared");
	const space = enter(enter(choose(home, "New space"), "editorial"), "Editorial");
	const members = choose(space, "Members");
	const draft = choose(members, "writer");
	expect(draft.detail).toContain("Read: Off · Contribute: Off");
	const limited = choose(choose(draft, "Contribute: Off"), "Knowledge");
	const override = choose(choose(limited, "Publishing: default"), "approval");
	const publishing = override.items.find(i => i.choice?.label === "Publishing")!.choice!;
	expect(publishing.options[publishing.selected]?.label).toBe("approval");
	const inherited = menu(publishing.options[0]!.action);
	expect(inherited.detail).toContain("default (curated)");
	expect(inherited.detail).toContain("Contribute: Knowledge");
	const saved = choose(override, "Add member");
	expect(saved.items[0]?.detail).toContain("Contribute: Knowledge");
	expect(() => choose(draft, "Add member")).toThrow("Permissions changed");
	const list = { page: "sessions", agent: "writer" };
	const chooser = choose(menu(list), "New session");
	enter(choose(chooser, "Editorial"), "Editing");
	const chat = choose(menu(list), "Editing");
	expect(chat.items.some(x => x.label === "Select an excerpt")).toBe(false);
	const share = choose(chat, "Set public topic");
	expect(() => enter(share, "TOKEN=secret")).toThrow();
	const preview = enter(share, "Chapter one");
	expect(preview.detail).toContain("Chapter one");
	choose(preview, "Submit for approval");
	const old = choose(choose(space, "Review shared items"), "pending · activity");
	expect(old.detail).toContain("Chapter one");
	choose(enter(share, "Chapter two"), "Submit for approval");
	expect(() => choose(old, "Approve")).toThrow();
	const feed = choose(space, "Review shared items");
	const approved = choose(choose(feed, "pending · activity"), "Approve");
	const publication = choose(approved, "published · activity");
	expect(publication.detail).toContain("Chapter two");
	expect(publication.detail).toContain("Source: topic");
	expect(choose(publication, "Retract").items[0]?.label).toBe("retracted · activity");
	const original = "Keep the introduction. Trial n=1000.";
	const finding = enter(choose(chat, "Share a finding"), original);
	choose(finding, "Submit for approval");
	choose(finding, "Submit for approval");
	choose(enter(choose(chat, "Share a finding"), original), "Submit for approval");
	const queue = choose(space, "Review shared items");
	expect(queue.items.filter(p => p.label === "pending · finding")).toHaveLength(1);
	const proposal = choose(queue, "pending · finding");
	const published = choose(choose(proposal, "Approve"), "published · finding");
	choose(enter(choose(chat, "Share a finding"), original), "Submit for approval");
	expect(choose(space, "Review shared items").items.filter(p => p.label.endsWith("· finding")).map(p => p.label)).toEqual(["published · finding"]);
	const edit = enter(choose(published, "Edit finding"), "Shorten the introduction.");
	const changed = choose(edit, "Submit for approval");
	expect(changed.items.some(x => x.label === "published · finding")).toBe(false);
	const pending = choose(changed, "pending · finding");
	expect(pending.detail).toContain("Shorten the introduction.");
	expect(pending.detail).toContain("Superseded · published");
	expect(pending.detail).toContain(original);
	expect(() => choose(edit, "Submit for approval")).toThrow("Finding changed");
	expect(() => choose(finding, "Submit for approval")).toThrow("Edit finding");
	expect(choose(pending, "Reject").items.some(x => x.label === "rejected · finding")).toBe(true);
	choose(choose(choose(saved, "writer"), "Remove member…"), "Remove member");
	expect(() => choose(finding, "Submit for approval")).toThrow();
	expect(() => enter(choose(chooser, "Editorial"), "Stale")).toThrow();
});

test("project selection binds new sessions to a valid workspace and resumes independently", () => {
	create();
	const config = JSON.parse(fs.readFileSync(fx.config, "utf8"));
	config.agents.writer.projects = { alpha: { path: fx.projects.alpha }, beta: { path: fx.projects.beta } };
	config.agents.writer.defaultProject = "alpha";
	fs.writeFileSync(fx.config, JSON.stringify(config));
	const projects = choose(menu({ page: "sessions", agent: "writer" }), "New session");
	const alpha = enter(choose(choose(projects, "alpha"), "Unassigned"), "First").launch!;
	const beta = enter(choose(choose(projects, "beta"), "Unassigned"), "Second").launch!;
	expect(alpha.id).not.toBe(beta.id);
	const list = menu({ page: "sessions", agent: "writer" });
	expect(choose(list, "Second").detail).toContain("beta");
	expect(choose(list, "First").detail).toContain("alpha");
	expect(() => menu({ page: "create", agent: "writer", project: "deleted", scope: "", value: "New" })).toThrow("configured project");
	expect(run(["use", "beta", "--agent", "writer"]).status).toBe(0);
	expect(menu({ page: "resume", agent: "writer" }).launch?.id).toBe(beta.id);
	expect(run(["use", "alpha", "--agent", "writer"]).status).toBe(0);
	expect(menu({ page: "resume", agent: "writer" }).launch?.id).toBe(alpha.id);
});

test("project removal protects active and archived sessions but permits unused projects and folder changes", () => {
	create();
	const edit = (projects: Record<string, { path: string }>) => fill(api({ op: "draft", mode: "edit", source: "writer" }).draft!, { projects: JSON.stringify(projects) });
	api({ op: "save", draft: edit({ alpha: { path: fx.projects.alpha }, beta: { path: fx.projects.beta } }) });
	const removal = edit({});
	const list = { page: "sessions", agent: "writer" };
	const chat = enter(choose(choose(choose(menu(list), "New session"), "alpha"), "Private"), "Keep me").launch!;
	expect(() => api({ op: "save", draft: removal })).toThrow('Cannot remove project "alpha"');
	choose(choose(choose(menu(list), "Keep me"), "Archive session"), "Confirm archive");
	expect(() => api({ op: "save", draft: removal })).toThrow("archived");
	api({ op: "save", draft: edit({ alpha: { path: fx.projects.beta } }) });
	const restored = choose(choose(choose(menu(list), "Archived sessions"), "Keep me"), "Restore session");
	expect(choose(choose(restored, "Keep me"), "Open session").launch?.id).toBe(chat.id);
	expect(run(["run", "--agent", "writer", "--session", chat.id]).status).toBe(0);
	expect(fx.agentRuns().at(-1)?.argv).toContain(fx.projects.beta);
});

test("restricted tool surfaces do not silently grant execution or delegation", () => {
	expect(allowedTools({ preset: "conversation" })).toEqual([]);
	expect(allowedTools({ preset: "read-only" })).not.toContain("bash");
	expect(allowedTools({ preset: "read-only" })).not.toContain("task");
	expect(allowedTools({ preset: "custom", tools: ["read"] })).toEqual(["read"]);
	expect(allowedTools({ preset: "custom" })).toEqual([]);
});
