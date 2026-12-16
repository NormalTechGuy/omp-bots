import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { directory, resolveContextRef, scopedIdentity, withDirectory } from "../../src/sessions/awareness";
import { attachChat, createChat, updateChat } from "../../src/sessions/registry";
import { createSpace, decide, publications, publish, setDiscovery, setMember } from "../../src/sessions/spaces";
import { loadConfig, resolveIdentity } from "../../src/core/config";
import type { Msg } from "../../src/core/types";
import { makeFixture, type Fixture } from "./launcher-fixture";

let fx: Fixture;
const keys = ["OMP_BOTS_CONFIG", "OMP_BOTS_STATE_DIR", "HOME"];
let original: (string | undefined)[];
beforeEach(() => {
	fx = makeFixture();
	original = keys.map(k => process.env[k]);
	process.env.HOME = fx.home;
	process.env.OMP_BOTS_STATE_DIR = fx.state;
	process.env.OMP_BOTS_CONFIG = fx.config;
	fs.writeFileSync(fx.config, JSON.stringify({ library: fx.library, agents: { writer: { name: "Writer" }, editor: { name: "Editor" } } }));
});
afterEach(() => {
	keys.forEach((key, i) => { if (original[i] === undefined) delete process.env[key]; else process.env[key] = original[i]; });
	fx.cleanup();
});

test("prompt directory is byte-bounded, relevant, scoped and paginates overflow without exposing hidden counts", () => {
	const current = createChat("writer", "alpha", "Current", "");
	const first = createChat("writer", "beta", "Design", "");
	updateChat("writer", first.id, { summary: "Proposed: bronze. Confirmed: platinum", observedAt: "2025-01-01", activityAt: "2025-01-02" });
	for (let i = 0; i < 35; i++) createChat("writer", "alpha", `Notes ${i} ${"本".repeat(80)}`, "");
	const prompt = () => directory(current, { query: "platinum" }, true);
	const snapshot = prompt();
	expect(Buffer.byteLength(snapshot)).toBeLessThanOrEqual(4096);
	expect(snapshot).toContain("more; list or search");
	expect(snapshot.split("\n")[1]).toContain(`chat:${first.id}`);
	expect(snapshot).toContain("(stale)");
	expect(directory(current, { query: "", project: "beta" })).toContain("Confirmed: platinum");
	expect(directory(current, { query: "", offset: 35 })).toContain("Design");
	const privateChat = createChat("writer", "alpha", "Private datum", "private");
	const fork = attachChat("writer", "alpha", "fork", undefined, privateChat.scope);
	const other = createChat("writer", "alpha", "Other datum", "studio");
	const archived = createChat("writer", "alpha", "Archived datum", "");
	updateChat("writer", archived.id, { archived: true });
	expect(prompt()).toEqual(snapshot);
	expect(directory(fork, { query: "" })).toBe("");
	for (const hidden of [privateChat, fork, other, archived]) expect(resolveContextRef(current, `chat:${hidden.id}`)).toBeUndefined();
	expect(resolveContextRef(current, `chat:${first.id}`)).toContain("platinum");
});

test("same bot in two spaces cannot bridge facts; direct references and actual context stop on retraction", () => {
	for (const space of ["studio", "kitchen"]) {
		createSpace(space, space);
		setMember(space, "writer", { read: 0, contribute: 2 });
		setMember(space, "editor", { read: 2, contribute: 0 });
	}
	const writer = createChat("writer", "", "Confidential title", "studio");
	const reader = createChat("editor", "", "Review", "studio");
	const elsewhere = createChat("editor", "", "Menu", "kitchen");
	publish(writer, "finding", "Turquoise cover", "first");
	const pub = publications("studio")[0]!;
	const ref = `share:${pub.id}`;
	const history: Msg[] = [{ role: "user", content: "Choose a colour", timestamp: 1 }];
	const view = () => withDirectory(history, directory(reader, { query: "cover" }, true));
	expect(JSON.stringify(view())).toContain("Turquoise");
	expect(JSON.stringify(view())).not.toContain("Confidential title");
	expect(view().at(-1)).toBe(history[0]);
	expect(history).toHaveLength(1);
	expect(directory(elsewhere, { query: "cover", space: "studio" })).toBe("");
	expect(resolveContextRef(elsewhere, ref)).toBeUndefined();
	expect(resolveContextRef(reader, ref)).toContain("Turquoise");
	decide(pub.id, "retract", pub.revision);
	expect(resolveContextRef(reader, ref)).toBeUndefined();
	expect(view()).toBe(history);
	publish(writer, "finding", "Review. ".repeat(90) + "indigo", "second");
	const last = publications("studio")[0]!;
	expect(directory(reader, { query: "indigo", sources: ["shared"] })).toContain(`share:${last.id}`);
	expect(resolveContextRef(reader, `share:${last.id}`)).toContain("indigo");
});

test("explicit shared search and recall include authorized self publications; automatic and peer-only views do not", () => {
	createSpace("studio", "Studio", "approval");
	for (const agent of ["writer", "editor"]) setMember("studio", agent, { read: 2, contribute: 2 });
	const writer = createChat("writer", "", "Analysis", "studio");
	const sibling = createChat("writer", "", "Review", "studio");
	const peer = createChat("editor", "", "Independent", "studio");
	const query = { query: "", sources: ["shared" as const] };
	publish(writer, "finding", "Cobalt", "mine");
	const own = publications("studio")[0]!;
	const ref = `share:${own.id}`;
	expect(directory(writer, query)).toBe("");
	expect(resolveContextRef(writer, ref)).toBeUndefined();
	decide(own.id, "approve", own.revision);
	publish(peer, "finding", "Ochre", "theirs");
	const other = publications("studio").find(p => p.agent === "editor")!;
	decide(other.id, "approve", other.revision);
	for (const chat of [writer, sibling]) {
		expect(directory(chat, query)).toContain("Cobalt");
		expect(directory(chat, query)).toContain("Ochre");
		expect(resolveContextRef(chat, ref)).toContain("Cobalt");
		expect(directory(chat, { ...query, peersOnly: true })).not.toContain("Cobalt");
		expect(directory(chat, { ...query, peersOnly: true })).toContain("Ochre");
		expect(directory(chat, query, true)).not.toContain("Cobalt");
		expect(directory(chat, { ...query, space: "elsewhere" })).toBe("");
		expect(directory(chat, { ...query, sessionId: writer.id })).not.toContain("Ochre");
	}
	setMember("studio", "writer", { read: 1, contribute: 2 });
	expect(directory(writer, query)).toBe("");
	expect(resolveContextRef(writer, ref)).toBeUndefined();
	setMember("studio", "writer", { read: 2, contribute: 2 });
	decide(own.id, "retract", own.revision);
	expect(resolveContextRef(writer, ref)).toBeUndefined();
	expect(directory(writer, query)).not.toContain("Cobalt");
});

test("live colleague addresses are directional, scoped and distinct from knowledge access", async () => {
	const config = loadConfig()!;
	config.agents.editor!.projects = { book: { path: fx.home }, alt: { path: fx.root } };
	fs.writeFileSync(fx.config, JSON.stringify(config));
	createSpace("studio", "Studio");
	for (const id of ["writer", "editor"]) setMember("studio", id, { read: 0, contribute: 0 });
	const reader = createChat("writer", "", "Draft", "studio");
	const plain = createChat("writer", "", "Other", "");
	const lookup = (chat = reader) => directory(chat, { query: "", sources: ["directory"] }, true);
	const children: Bun.Subprocess[] = [];
	async function open(project: string, scope: string) {
		const chat = createChat("editor", project, "Hidden subject", scope);
		const child = Bun.spawn(["bun", "-e", `import { attachChat } from "./src/sessions/registry";
			attachChat("editor", "${project}", "${chat.id}", undefined, undefined, true);
			console.log("ready"); await Bun.stdin.text();`], { env: process.env, stdin: "pipe", stdout: "pipe" });
		children.push(child);
		expect((await child.stdout.getReader().read()).done).toBe(false);
		return { chat, child, address: `agent://${child.pid} ·` };
	}
	try {
		const first = await open("book", "studio");
		const second = await open("alt", "");
		const hidden = await open("book", "private");
		expect(lookup()).toContain(first.address);
		expect(lookup()).not.toContain("Hidden subject");
		expect(lookup()).not.toContain(second.address);
		expect(lookup(plain)).not.toContain(first.address);
		setMember("studio", "editor", null);
		expect(lookup()).not.toContain(first.address);
		setDiscovery("writer", "project", fs.realpathSync(fx.home), true);
		expect(lookup(plain)).toContain(first.address);
		expect(lookup()).not.toContain(second.address);
		setDiscovery("writer", "bot", "editor", true);
		expect(lookup().split(first.address)).toHaveLength(2);
		expect(lookup()).toContain(second.address);
		expect(lookup()).not.toContain(hidden.address);
		expect(directory(reader, { sources: ["directory"], query: "", project: "alt" })).not.toContain(first.address);
		expect(resolveContextRef(reader, `chat:${first.chat.id}`)).toBeUndefined();
		updateChat("editor", first.chat.id, { archived: true });
		expect(lookup()).not.toContain(first.address);
		second.child.kill();
		await second.child.exited;
		expect(lookup()).not.toContain(second.address);
	} finally {
		for (const c of children) if (c.exitCode === null) c.kill();
		await Promise.all(children.map(c => c.exited));
	}
});

test("private sessions and their forks do not share a derived store; ordinary library paths are preserved", () => {
	const id = resolveIdentity({ config: loadConfig()!, profile: "writer", cwd: fx.home, env: { HOME: fx.home } })!;
	const chat = createChat("writer", "", "Ordinary", "");
	expect(scopedIdentity(id, chat)).toBe(id);
	const roots = ["private", "private", "studio", "kitchen"].map(scope => scopedIdentity(id, createChat("writer", "", "test", scope)));
	expect(new Set(roots.map(r => r.stateDir)).size).toBe(4);
	for (const r of roots) {
		expect(r.observer.autoCommit).toBe(false);
		expect(path.relative(fx.library, r.libraryRoot)).toStartWith("..");
	}
});
