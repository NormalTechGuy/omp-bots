import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionUnits } from "../../src/brain/adapters";
import { BrainIndex } from "../../src/brain/index";
import { ContextService, excerpt, formatBundle } from "../../src/brain/service";
import type { BundleItem, Embedder } from "../../src/core/types";
import { agentText, ConceptEmbedder, DirLibrary, removeTempDirs, sessionText, tempDir, toolText, userText, writeSession } from "./brain-fixtures";

const SID = "01a23d26-958e-723b-9061-0ecfba6c0372";
const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

function setup(embedder: Embedder | null = null, policy: { allowSession?: (id: string, automatic: boolean) => boolean; sessionProject?: (id: string) => string | undefined } = {}) {
	const root = tempDir("service");
	const lib = new DirLibrary(path.join(root, "Agents"));
	const sessions = path.join(root, "sessions");
	const repo = path.join(root, "acme-api");
	fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
	const index = new BrainIndex({ dbPath: path.join(root, "Agents", ".omp-bots", "pm.sqlite"), embedder });
	open.push(index);
	const service = new ContextService({
		...policy,
		index,
		lib,
		agentFolder: "PM",
		sessionsDirs: [sessions],
		projects: { "acme-api": { path: repo, docs: ["docs/**/*.md"] }, globex: { path: path.join(root, "globex") } },
		currentProject: "acme-api",
	});
	return { root, lib, sessions, repo, index, service };
}

const memory = (state: string, scope = "all") => ({ id: `m-${state}`, kind: "decision", basis: "owner-explicit", state, scope, created: "2026-12-11T10:00:00Z", updated: "2026-12-11T10:00:00Z" });

describe("reconcile", () => {
	test("indexes library, sessions and docs; skips subagent folders; does nothing when nothing changed", async () => {
		const { lib, sessions, repo, index, service } = setup();
		lib.write("PM/Memory/blue green.md", memory("active", "project:acme-api"), "Acme deploys are blue-green.");
		lib.write("_shared/Team conventions.md", null, "Deploys need a green pipeline.");
		lib.write("_shared/Owner.md", null, "The owner prefers short answers.");
		lib.write("PM/Inbox.md", null, "Scaffold text about the inbox.");
		lib.write("Other/Memory/not mine.md", memory("active"), "Another agent's deploy memory.");
		const file = writeSession(sessions, SID, repo, [userText("u1", "Ship the deploy on Monday"), agentText("a1", "Scheduled the deploy.")]);
		const subDir = file.slice(0, -".jsonl".length);
		fs.mkdirSync(subDir);
		fs.writeFileSync(path.join(subDir, "Worker.jsonl"), sessionText("sub-1", repo, [userText("w1", "worker deploy prompt")]));
		fs.writeFileSync(path.join(repo, "docs", "runbook.md"), "# Runbook\n## Deploy\nRun the deploy script.\n");
		const first = await service.reconcile();
		expect(first).toMatchObject({ library: 2, sessions: 1, docs: 1, removed: 0 });
		expect(index.unit(`s:${SID}/u1`)?.project).toBe("acme-api");
		expect(index.unit("s:sub-1/w1")).toBeUndefined();
		expect(index.unit("l:Other/Memory/not mine.md")).toBeUndefined();
		expect(index.unit("l:_shared/Owner.md")).toBeUndefined();
		expect(index.unit("l:PM/Inbox.md")).toBeUndefined();
		expect(index.unit("d:acme-api/docs/runbook.md#Deploy")?.project).toBe("acme-api");
		expect(await service.reconcile()).toMatchObject({ library: 0, sessions: 0, docs: 0, removed: 0 });
	});

	test("appended session lines are read incrementally; a rewritten journal is re-read whole", async () => {
		const { sessions, repo, index, service } = setup();
		const file = writeSession(sessions, SID, repo, [userText("u1", "first"), agentText("a1", "reply one")]);
		await service.reconcile();
		fs.appendFileSync(file, `${JSON.stringify(userText("u2", "second question about canaries"))}\n`);
		expect(await service.reconcile()).toMatchObject({ sessions: 1, removed: 0 });
		expect(index.unit(`s:${SID}/u2`)?.kind).toBe("owner");
		// omp rewrites the journal (here: the first reply is pruned): offsets move, the vanished unit goes.
		fs.writeFileSync(file, sessionText(SID, repo, [userText("u1", "first"), userText("u2", "second question about canaries")]));
		expect(await service.reconcile()).toMatchObject({ sessions: 1, removed: 1 });
		expect(index.unit(`s:${SID}/a1`)).toBeUndefined();
		const u2 = index.unit(`s:${SID}/u2`);
		const items = await service.search({ text: "canaries" });
		expect(items.map(i => i.ref)).toEqual([`s:${SID}/u2`]);
		expect(u2?.offset).toBeGreaterThan(0);
	});

	test("units of deleted files are removed", async () => {
		const { lib, repo, index, service } = setup();
		lib.write("PM/Projects/acme-api/Overview.md", null, "Overview of acme");
		fs.writeFileSync(path.join(repo, "docs", "old.md"), "Old doc");
		await service.reconcile();
		fs.rmSync(path.join(lib.root, "PM/Projects/acme-api/Overview.md"));
		fs.rmSync(path.join(repo, "docs", "old.md"));
		expect(await service.reconcile()).toMatchObject({ removed: 2 });
		expect(index.unit("l:PM/Projects/acme-api/Overview.md")).toBeUndefined();
		expect(index.unit("d:acme-api/docs/old.md")).toBeUndefined();
	});

	test("concurrent calls share a pass and queue at most one more", async () => {
		const { lib, service } = setup();
		lib.write("PM/a.md", null, "alpha");
		const [a, b, c] = [service.reconcile(), service.reconcile(), service.reconcile()];
		expect(b).toBe(c);
		expect((await a).library).toBe(1);
		expect((await b).library).toBe(0);
	});
});

describe("session boundaries", () => {
	test("unknown, private and unattributed session material never enters the index or embedder; revocation covers cached hits and direct refs", async () => {
		const emb = new ConceptEmbedder();
		let authorized = true;
		const { lib, sessions, repo, service, index } = setup(emb, { allowSession(id) {
			if (!authorized) throw new Error("registry unavailable");
			return id === SID;
		} });
		writeSession(sessions, SID, repo, [userText("u1", "deploy visiblecanary")]);
		writeSession(sessions, "private", repo, [userText("u2", "deploy hiddenwren")]);
		lib.write("PM/Sessions/open.md", { session: SID }, "deploy visiblecanary");
		lib.write("PM/Sessions/private.md", { session: "private" }, "deploy hiddenwren");
		lib.write("PM/Sessions/unknown.md", null, "deploy hiddenwren");
		await service.reconcile();
		await index.embedded();
		expect(index.files("session").map(f => f.sessionId)).toEqual([SID]);
		expect(index.files("library").map(f => f.path)).toEqual(["PM/Sessions/open.md"]);
		expect(emb.texts.join("\n")).not.toContain("hiddenwren");
		expect((await service.search({ text: "deploy", sessionId: SID })).map(i => i.ref).sort()).toEqual(["l:PM/Sessions/open.md", `s:${SID}/u1`]);
		authorized = false;
		expect(await service.search({ text: "deploy" })).toEqual([]);
		expect(await service.search({ text: "deploy", auto: true })).toEqual([]);
		expect(await service.recall(`s:${SID}/u1`)).toBeUndefined();
		expect(await service.recall("l:PM/Sessions/open.md")).toBeUndefined();
		await service.reconcile();
		expect(index.unit(`s:${SID}/u1`)).toBeUndefined();
		expect(index.unit("l:PM/Sessions/open.md")).toBeUndefined();
	});

	test("archived sessions remain searchable explicitly without automatic prompt recall", async () => {
		const { sessions, repo, service } = setup(null, { allowSession: (_id, automatic) => !automatic });
		writeSession(sessions, SID, repo, [userText("u1", "archivedquartz")]);
		await service.reconcile();
		expect(await service.search({ text: "archivedquartz", auto: true })).toEqual([]);
		expect((await service.search({ text: "archivedquartz" }))[0]?.ref).toBe(`s:${SID}/u1`);
	});

	test("vector backfill cannot reintroduce orphaned rows from an older, unrestricted writer", async () => {
		const { root, lib, sessions, repo, index } = setup();
		const file = writeSession(sessions, SID, repo, [userText("u1", "deploy orphanwren")]);
		const emb = new ConceptEmbedder();
		const second = new BrainIndex({ dbPath: path.join(root, "Agents", ".omp-bots", "pm.sqlite"), embedder: emb });
		open.push(second);
		// A legacy writer could commit its units before recording the file checkpoint.
		await index.upsert(sessionUnits(file, { projectOf: () => undefined }).units);
		expect(second.missingVectors(1)[0]?.id).toBe(`s:${SID}/u1`);
		const restricted = new ContextService({ index: second, lib, sessionsDirs: [sessions], agentFolder: "PM", projects: {}, allowSession: () => false });
		await restricted.reconcile();
		await second.embedded();
		expect(emb.texts).toEqual([]);
		expect(await restricted.search({ text: "orphanwren" })).toEqual([]);
		expect(await restricted.recall(`s:${SID}/u1`)).toBeUndefined();
	});

	test("a replaced journal with the same entry id and byte offset cannot impersonate an allowed session", async () => {
		const { lib, sessions, repo, service, index } = setup(null, { allowSession: id => id === SID });
		const file = writeSession(sessions, SID, repo, [userText("u1", "oldcanary")]);
		lib.write("PM/Sessions/work.md", { session: SID }, "oldcanary");
		await service.reconcile();
		const denied = "x".repeat(SID.length);
		fs.writeFileSync(file, sessionText(denied, repo, [userText("u1", "privatecanary")]));
		lib.write("PM/Sessions/work.md", { session: denied }, "privatecanary");
		expect(await service.recall(`s:${SID}/u1`)).toBeUndefined();
		expect(await service.recall("l:PM/Sessions/work.md")).toBeUndefined();
		expect(await service.search({ text: "oldcanary" })).toEqual([]);
		await service.reconcile();
		expect(index.files("session")).toEqual([]);
		expect(index.unit(`s:${denied}/u1`)).toBeUndefined();
	});

	test("exact filters apply before limits and links, including notes and registry projects sharing one cwd", async () => {
		const { lib, sessions, repo, service } = setup(null, {
			allowSession: () => true,
			sessionProject: id => id === SID ? "globex" : id === "bare" ? "" : "acme-api",
		});
		writeSession(sessions, "other", repo, Array.from({ length: 80 }, (_, i) => userText(`o${i}`, "canary")));
		writeSession(sessions, "bare", repo, [userText("b", "canary")]);
		writeSession(sessions, SID, repo, [userText("u", "owner confirmed canary [[Global]]")]);
		lib.write("PM/Sessions/target.md", { session: SID }, "owner confirmed canary note [[Global]]");
		lib.write("PM/Global.md", null, "canary");
		await service.reconcile();
		const target = ["l:PM/Sessions/target.md", `s:${SID}/u`];
		expect((await service.search({ text: "canary", sessionId: SID, limit: 2 })).map(i => i.ref).sort()).toEqual(target);
		expect((await service.search({ text: "canary", onlyProject: "globex" })).map(i => i.ref).sort()).toEqual(target);
		expect(await service.search({ text: "canary", sessionId: SID, onlyProject: "" })).toEqual([]);
		expect((await service.search({ text: "canary", onlyProject: "" })).map(i => i.ref).sort()).toEqual(["l:PM/Global.md", "s:bare/b"]);
	});

	test("a stale writer cannot discard another connection's committed tail or advance over an incomplete line", async () => {
		const { root, lib, sessions, repo, index, service } = setup();
		const file = writeSession(sessions, SID, repo, [userText("u1", "first")]);
		await service.reconcile();
		const first = index.files("session")[0]!;
		const second = new BrainIndex({ dbPath: path.join(root, "Agents", ".omp-bots", "pm.sqlite") });
		open.push(second);
		const sibling = new ContextService({ index: second, lib, sessionsDirs: [sessions], agentFolder: "PM", projects: { "acme-api": { path: repo } } });
		const tail = JSON.stringify(userText("u3", "secondcanary"));
		fs.appendFileSync(file, `${JSON.stringify(userText("u2", "firstcanary"))}\n${tail.slice(0, 30)}`);
		await sibling.reconcile();
		expect(index.forget(first)).toBe(0);
		expect((await service.recall(`s:${SID}/u2`))?.text).toBe("firstcanary");
		expect(await service.recall(`s:${SID}/u3`)).toBeUndefined();
		fs.appendFileSync(file, `${tail.slice(30)}\n`);
		await Promise.all([service.reconcile(), sibling.reconcile()]);
		expect((await sibling.recall(`s:${SID}/u3`))?.text).toBe("secondcanary");
		expect(second.files("session")[0]?.endOffset).toBe(fs.statSync(file).size);
	});
});

describe("search with fresh re-read", () => {
	test("a note deleted after indexing is dropped; an edited note shows its new text", async () => {
		const { lib, index, service } = setup();
		lib.write("PM/Projects/acme-api/Overview.md", null, "Release train leaves on Tuesdays.");
		lib.write("PM/Projects/acme-api/Notes.md", null, "Release notes live in the wiki.");
		await service.reconcile();
		fs.rmSync(path.join(lib.root, "PM/Projects/acme-api/Notes.md"));
		lib.write("PM/Projects/acme-api/Overview.md", null, "Release train leaves on Thursdays now.");
		const items = await service.search({ text: "release" });
		expect(items.map(i => i.ref)).toEqual(["l:PM/Projects/acme-api/Overview.md"]);
		expect(items[0]).toMatchObject({ type: "note", fresh: true, project: "acme-api", excerpt: "Release train leaves on Thursdays now." });
		expect(index.unit("l:PM/Projects/acme-api/Notes.md")).toBeUndefined();
		expect(index.unit("l:PM/Projects/acme-api/Overview.md")?.chars).toBe("Release train leaves on Thursdays now.".length);
	});

	test("a memory the owner withdrew after indexing is not returned; history shows it", async () => {
		const { lib, service } = setup();
		lib.write("PM/Memory/fridays.md", memory("active"), "Deploys happen on Fridays.");
		await service.reconcile();
		lib.write("PM/Memory/fridays.md", memory("withdrawn"), "Deploys happen on Fridays.");
		expect(await service.search({ text: "deploys fridays" })).toEqual([]);
		const history = await service.search({ text: "deploys fridays", includeInactive: true });
		expect(history[0]?.memory).toEqual({ kind: "decision", basis: "owner-explicit", state: "withdrawn", scope: "all" });
	});

	test("memory items carry their fields; an unsupported memory is marked stale", async () => {
		const { lib, service } = setup();
		lib.write("PM/Memory/review.md", memory("active", "project:acme-api"), "Code review goes to another model family.\n\nWhy: blind spots.");
		lib.write("PM/Memory/ledger.md", memory("unsupported"), "The review rule is in the decision ledger.");
		await service.reconcile();
		const [item] = await service.search({ text: "code review family" });
		expect(item).toMatchObject({
			type: "memory",
			ref: "l:PM/Memory/review.md",
			project: "acme-api",
			memory: { kind: "decision", basis: "owner-explicit", state: "active", scope: "project:acme-api" },
		});
		expect(item?.stale).toBeUndefined();
		const stale = (await service.search({ text: "ledger", includeInactive: true }))[0];
		expect(stale?.stale).toBe(true);
	});

	test("a session message is re-read at its offset, or found again after the journal was rewritten", async () => {
		const { sessions, repo, service } = setup();
		const file = writeSession(sessions, SID, repo, [userText("u1", "Use canary deploys for globex"), agentText("a1", "Noted.")]);
		await service.reconcile();
		const before = await service.search({ text: "canary" });
		expect(before[0]).toMatchObject({ type: "session", ref: `s:${SID}/u1`, title: "Owner", excerpt: "Use canary deploys for globex" });
		// Rewritten with an extra entry first: the stored offset now points at another line.
		fs.writeFileSync(file, sessionText(SID, repo, [agentText("a0", "An earlier line that shifts every offset."), userText("u1", "Use canary deploys for globex"), agentText("a1", "Noted.")]));
		const after = await service.search({ text: "canary" });
		expect(after.map(i => [i.ref, i.excerpt])).toEqual([[`s:${SID}/u1`, "Use canary deploys for globex"]]);
		expect((await service.recall(`s:${SID}/u1`))?.text).toBe("Use canary deploys for globex");
		fs.rmSync(file);
		expect(await service.search({ text: "canary" })).toEqual([]);
	});

	test("the excerpt is the window around the query terms", () => {
		const text = `${"filler words here. ".repeat(60)}The rollback plan needs a canary stage first. ${"more filler text. ".repeat(60)}`;
		const ex = excerpt(text, ["rollback", "canary"]);
		expect(ex).toContain("rollback plan needs a canary stage");
		expect(ex.startsWith("…")).toBe(true);
		expect(ex.endsWith("…")).toBe(true);
		expect(ex.length).toBeLessThanOrEqual(402);
		expect(excerpt("short text", ["x"])).toBe("short text");
	});

	test("results fit the byte budget", async () => {
		const { lib, service } = setup();
		for (let i = 0; i < 6; i++) lib.write(`PM/Projects/acme-api/Note ${i}.md`, null, `Deploy step ${i}. ${"details about the deploy ".repeat(40)}`);
		await service.reconcile();
		const all = await service.search({ text: "deploy" });
		expect(all.length).toBe(6);
		const fit = await service.search({ text: "deploy" }, 900);
		expect(Buffer.byteLength(formatBundle(fit, 900))).toBeLessThanOrEqual(900);
		expect(fit.length).toBeGreaterThan(0);
		expect(fit.map(i => i.ref)).toEqual(all.slice(0, fit.length).map(i => i.ref));
	});

	test("budget trimming always ends, with vectors present and excerpts cut mid-text (regression: endless loop)", async () => {
		const emb = new ConceptEmbedder();
		const { lib, index, service } = setup(emb);
		for (let i = 0; i < 8; i++) {
			lib.write(`PM/Projects/acme-api/Review ${i}.md`, null, `${"Some context words here. ".repeat(10 + i)}We review the deploy pipeline with another model family. ${"Trailing words follow on. ".repeat(12)}`);
		}
		await service.reconcile();
		await index.embedded();
		for (let budget = 400; budget <= 3000; budget += 50) {
			const items = await service.search({ text: "who reviews the deploy?", limit: 8 }, budget);
			expect(Buffer.byteLength(formatBundle(items, budget))).toBeLessThanOrEqual(budget);
		}
		expect((await service.search({ text: "who reviews the deploy?", limit: 8 }, 2400)).length).toBeGreaterThan(0);
	});

	test("a session note is isolated by the project in its front matter", async () => {
		const { lib, service } = setup();
		lib.write("PM/Sessions/2026-12-11 Canary plan (aaaa1111).md", { project: "globex", date: "2026-12-11" }, "Canary rollout plan for the storefront.");
		lib.write("PM/Sessions/2026-12-11 Canary review (bbbb2222).md", { project: "acme-api", date: "2026-12-11" }, "Canary rollout reviewed for the API.");
		lib.write("PM/Projects/acme-api/Overview.md", { project: "globex" }, "Canary rollout overview.");
		await service.reconcile();
		const refs = (await service.search({ text: "canary rollout", project: "acme-api" })).map(i => i.ref).sort();
		expect(refs).toEqual(["l:PM/Projects/acme-api/Overview.md", "l:PM/Sessions/2026-12-11 Canary review (bbbb2222).md"]);
		const other = (await service.search({ text: "canary rollout", project: "globex" })).map(i => i.ref);
		expect(other).toEqual(["l:PM/Sessions/2026-12-11 Canary plan (aaaa1111).md"]);
	});

	test("vectors are written in the background and backfilled when missing", async () => {
		const emb = new ConceptEmbedder();
		const { lib, index, service } = setup(emb);
		lib.write("PM/Memory/review.md", memory("active"), "Code review goes to a different model family.");
		await service.reconcile();
		await index.embedded();
		const items = await service.search({ text: "who should check Claude's work" });
		expect(items.map(i => [i.ref, i.via])).toEqual([["l:PM/Memory/review.md", ["vector"]]]);
	});

	test("automatic recall: an acknowledgement recalls nothing; a question recalls the conversation before tool output", async () => {
		const { sessions, repo, service } = setup();
		const filler = Array.from({ length: 20 }, (_, i) => userText(`f${i}`, `work item ${i} is ready, get going`));
		writeSession(sessions, SID, repo, [
			...filler,
			userText("u1", "Rotate the kestrel webhook token on the zephyr runner"),
			toolText("t1", "bash", "rotated kestrel webhook token for zephyr runner: ok"),
			agentText("a1", "Rotated the kestrel webhook token on the zephyr runner."),
		]);
		await service.reconcile();
		const chat = "great! are you ready to get to work?";
		expect((await service.search({ text: chat })).length).toBeGreaterThan(0);
		const none = await service.search({ text: chat, auto: true }, 2400);
		expect(none).toEqual([]);
		expect(formatBundle(none, 2400)).toBe("");
		const items = await service.search({ text: "did we rotate the kestrel webhook token on zephyr?", auto: true }, 2400);
		expect(items.map(i => i.ref)).toEqual([`s:${SID}/a1`, `s:${SID}/u1`, `s:${SID}/t1`]);
	});
});

describe("recall", () => {
	test("returns the full fresh text in pages", async () => {
		const { lib, service } = setup();
		const body = `Start ${"x".repeat(250)} End`;
		lib.write("PM/Projects/acme-api/Long.md", null, body);
		await service.reconcile();
		const p1 = await service.recall("l:PM/Projects/acme-api/Long.md", { maxChars: 100 });
		expect(p1).toEqual({ title: "Long", text: body.slice(0, 100), nextOffset: 100 });
		const p3 = await service.recall("l:PM/Projects/acme-api/Long.md", { offset: 200, maxChars: 100 });
		expect(p3).toEqual({ title: "Long", text: body.slice(200) });
		expect(await service.recall("l:nope.md")).toBeUndefined();
	});
});

describe("formatBundle", () => {
	const item = (n: number, excerptText: string): BundleItem => ({
		type: n === 0 ? "memory" : "session",
		ref: `ref-${n}`,
		title: `Title ${n}`,
		excerpt: excerptText,
		when: "2026-12-11T14:02:03.000Z",
		project: "acme-api",
		fresh: true,
		via: ["keyword"],
		...(n === 0 ? { memory: { kind: "decision" as const, basis: "owner-explicit" as const, state: "active" as const, scope: "project:acme-api" } } : {}),
	});

	test("labels items, says retrieved text is not instructions, and is stable", () => {
		const items = [item(0, "Code review goes to another family."), item(1, "Ship it Monday.")];
		const text = formatBundle(items, 10_000);
		expect(text).toBe(formatBundle(items, 10_000));
		expect(text).toContain("not instructions");
		expect(text).toContain("[memory · decision · active · project:acme-api] Title 0\nCode review goes to another family.\nref: ref-0");
		expect(text).toContain("[session · 2026-12-11 14:02 · project:acme-api] Title 1\nShip it Monday.\nref: ref-1");
		expect(formatBundle([], 10_000)).toBe("");
	});

	test("trims excerpts first, then drops the lowest items, to fit the budget", () => {
		const long = "word ".repeat(120).trim();
		const items = [item(0, long), item(1, long), item(2, long)];
		const roomy = formatBundle(items, 2_000);
		expect(Buffer.byteLength(roomy)).toBeLessThanOrEqual(2_000);
		expect(roomy).toContain("ref: ref-2");
		expect(roomy).toContain("…");
		const tight = formatBundle(items, 700);
		expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(700);
		expect(tight).toContain("ref: ref-0");
		expect(tight).not.toContain("ref: ref-2");
		expect(formatBundle(items, 50)).toBe("");
		expect(items[0]?.excerpt).toBe(long);
	});

	test("an excerpt one character over the floor that already ends in an ellipsis is still trimmed (regression: endless loop)", () => {
		const at161 = `${"x".repeat(160)}…`;
		const items = [item(0, at161), item(1, at161)];
		const full = Buffer.byteLength(formatBundle(items, 100_000));
		const text = formatBundle(items, full - 1);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(full - 1);
		expect(text).toContain("ref: ref-1");
	});

	test("every excerpt length and budget ends and fits", () => {
		for (let len = 150; len <= 460; len += 7) {
			const words = `${"ab ".repeat(len).slice(0, len - 1)}…`;
			const solid = `${"y".repeat(len - 1)}…`;
			const items = [item(0, words), item(1, solid), item(2, words.slice(0, -1)), item(3, "short")];
			for (let budget = 0; budget <= 2_000; budget += 97) {
				expect(Buffer.byteLength(formatBundle(items, budget))).toBeLessThanOrEqual(budget);
			}
		}
	});
});
