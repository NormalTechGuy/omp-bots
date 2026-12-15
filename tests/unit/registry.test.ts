import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { attachChat, createChat, peers, releaseChat, reserveChat, scopeFor, selectChat, selectedChat, session, sessions, updateChat } from "../../src/sessions/registry";
import { type Fixture, makeFixture } from "./launcher-fixture";

let fx: Fixture;
let env: Record<string, string | undefined>;
beforeEach(() => {
	fx = makeFixture();
	const vars = { HOME: fx.home, OMP_BOTS_CONFIG: fx.config, OMP_BOTS_STATE_DIR: fx.state, OMP_BOTS_PANE: "pane-a" };
	env = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
	Object.assign(process.env, vars);
});
afterEach(() => {
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fx.cleanup();
});

function journal(id: string, parentSession?: string) {
	const dir = path.join(fx.home, ".omp/profiles/pm-test/agent/sessions/alpha");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `2026-12-14T00-00-00-000Z_${id}.jsonl`);
	fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd: fx.projects.alpha, parentSession, timestamp: "2026-12-14T00:00:00Z" }) + "\n");
	return file;
}

test("simultaneous first manager opens resolve the same saved chat", async () => {
	const open = () => Bun.spawn([process.execPath, "-e", 'import { resumeChat } from "./src/sessions/registry"; console.log(resumeChat("pm", "alpha").id)'], {
		cwd: path.resolve(import.meta.dir, "../.."), env: fx.env(), stdout: "pipe",
	});
	const clients = [open(), open()];
	const ids = await Promise.all(clients.map(async p => {
		expect(await p.exited).toBe(0);
		return (await new Response(p.stdout).text()).trim();
	}));
	expect(ids[0]).toBe(ids[1]);
	expect(sessions("pm").map(s => s.id)).toEqual([ids[0]!]);
});

test("upgrade imports history and orphan journals once and still hears a live legacy switch", () => {
	const dir = path.join(fx.state, "pm");
	fs.mkdirSync(dir, { recursive: true });
	const pointer = path.join(dir, "alpha.json");
	const old = journal("old");
	journal("orphan");
	fs.writeFileSync(pointer, JSON.stringify({ sessionId: "live", history: [{ sessionId: "old" }] }));
	expect(selectedChat("pm", "alpha")?.id).toBe("live");
	expect(session("pm", "old")?.file).toBe(old);
	expect(scopeFor("pm", "orphan")).toEqual({ project: "alpha", scope: "" });
	journal("unregistered-fork", "live");
	fs.writeFileSync(`${pointer}.new`, JSON.stringify({ sessionId: "switched", history: [{ sessionId: "live" }] }));
	fs.renameSync(`${pointer}.new`, pointer);
	expect(sessions("pm").find(s => s.current)?.id).toBe("switched");
	expect(scopeFor("pm", "unregistered-fork")).toBeUndefined();
});

test("late starts, file updates and observers do not steal selection; archive falls back without terminating a chat", () => {
	const first = reserveChat("pm", "alpha", "", false, process.pid);
	const second = createChat("pm", "alpha", "second", "");
	attachChat("pm", "alpha", first, journal(first));
	updateChat("pm", first, { summary: "latest", activityAt: "2026-12-14T19:00:00Z" });
	expect(selectedChat("pm", "alpha")?.id).toBe(second.id);
	selectChat("pm", first);
	updateChat("pm", first, { archived: true });
	expect(session("pm", first)).toMatchObject({ running: true, current: false, summary: "latest" });
	expect(selectedChat("pm", "alpha")?.id).toBe(second.id);
	expect(peers(second)).toEqual([]);
	updateChat("pm", first, { archived: false });
	expect(peers(second)).toMatchObject([{ id: first, running: true }]);
	expect(selectedChat("pm", "alpha")?.id).toBe(second.id);
});

test("native switches move ownership and pane, keep the source scope on fork and never rebind an existing chat", () => {
	const parent = createChat("pm", "alpha", "private topic", "private");
	const ordinary = createChat("pm", "beta", "public", "");
	attachChat("pm", "alpha", parent.id, journal(parent.id));
	const fork = attachChat("pm", "alpha", "fork", journal("fork", parent.id));
	expect(fork).toMatchObject({ scope: "private", pane: "pane-a", running: true });
	expect(session("pm", parent.id)?.running).toBe(false);
	expect(peers(ordinary)).toEqual([]);
	expect(peers(fork)).toEqual([]);
	const resumed = attachChat("pm", "alpha", ordinary.id, undefined, "private");
	expect(resumed).toMatchObject({ project: "beta", scope: "", pane: "pane-a" });
	expect(session("pm", "fork")?.running).toBe(false);
	releaseChat("pm", ordinary.id);
	expect(session("pm", ordinary.id)?.running).toBe(false);
});
