/**
 * C13 replay sentinels (design v2 §6) on fictional fixtures, plus resolver
 * and renderer checks. Run: bun test research/hindsight/harness
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatBundle } from "../../../src/brain/service";
import { ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { type ArmSpec, getArm } from "./arm";
import { type AuthoritySetup, resolve } from "./authority";
import { readQueries } from "./manifest";
import { INFERRED_LABEL, renderBundle, toBundleItem } from "./render";
import { Replay, TimelineIndex } from "./replay";
import { HsrStop } from "./llm";
import { answerQuery, runArm } from "./run";
import { type Candidate, type HistoryItem, type HistoryMemory, itemVersion, type MemoryArm, type QueryRecord, type RecallQuery, type Removal, type Timeline } from "./types";

const ROOT = ensurePrivateDir(privatePath("tmp", `1a-tests-${crypto.randomUUID().slice(0, 8)}`));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const T = (h: number, m = 0) => `2031-03-0${1 + Math.floor(h / 24)}T${String(h % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;

let seq = 0;
function item(p: Partial<HistoryItem> & { id: string; text: string; availableAt: string }): HistoryItem {
	const base = {
		project: "kestrel",
		kind: "owner" as const,
		mentionedAt: p.availableAt,
		order: [0, seq++] as [number, number],
		canonicalKey: `${p.id}@${p.availableAt}`,
		blockId: `b-${p.id}`,
		title: "Owner",
		...p,
	};
	return { ...base, version: itemVersion(base) } as HistoryItem;
}
function memory(id: string, text: string, at: string, m: Partial<HistoryMemory> = {}, extra: Partial<HistoryItem> = {}): HistoryItem {
	return item({ id, text, availableAt: at, kind: "memory", title: `Memory ${id}`, memory: { kind: "decision", basis: "owner-explicit", state: "active", scope: "project:kestrel", ...m }, canonicalKey: id, ...extra });
}

/** Fictional in-memory keyword arm: candidates = items containing any query word, by hit count. */
class KwArm implements MemoryArm {
	readonly id = "kw";
	readonly config = {};
	store = new Map<string, HistoryItem>();
	copies = new Set<string>();
	settleResult = { ok: true, failed: 0, pending: 0 };
	ingested: string[] = [];
	/** Returns these extra candidates verbatim (to test the resolver against a misbehaving arm). */
	inject: Candidate[] = [];
	/** candidates() throws this for the named query ids (once each). */
	failOn = new Map<string, Error>();
	constructor(readonly dir: string) {}
	async ingest(items: HistoryItem[], removed: string[] = [], asOf?: string) {
		for (const it of items) {
			this.store.set(it.id, it);
			this.ingested.push(`${it.id}@${asOf}`);
			for (const c of it.unit?.copies ?? []) if (asOf && Date.parse(c.availableAt) <= Date.parse(asOf)) this.copies.add(c.id);
		}
		for (const id of removed) {
			this.store.delete(id);
			this.copies.delete(id);
		}
	}
	async settle() {
		return this.settleResult;
	}
	async candidates(q: RecallQuery, round: number): Promise<Candidate[]> {
		const fail = this.failOn.get(q.queryId);
		if (fail) {
			this.failOn.delete(q.queryId);
			throw fail;
		}
		const words = q.text.toLowerCase().match(/[a-z0-9-]+/g) ?? [];
		const scored = [...this.store.values()]
			.map(it => ({ it, s: words.filter(w => it.text.toLowerCase().includes(w)).length }))
			.filter(x => x.s > 0)
			.sort((a, b) => b.s - a.s || (a.it.id < b.it.id ? -1 : 1))
			.slice(0, q.limit + 4 * (round + 1));
		const out: Candidate[] = scored.map(({ it, s }) => {
			const c: Candidate = { ref: it.id, text: it.text, label: it.title, when: it.mentionedAt, lineage: [{ source: it.id, version: it.version }], score: s, via: ["keyword"], type: it.memory ? "memory" : "session", project: it.project };
			if (it.memory) c.memory = { kind: it.memory.kind, basis: it.memory.basis, state: it.memory.state, scope: it.memory.scope };
			return c;
		});
		return [...this.inject, ...out];
	}
	async snapshot(tag: string) {
		writePrivate(path.join(this.dir, "snap", `${tag}.json`), JSON.stringify({ store: [...this.store.values()], copies: [...this.copies] }));
	}
	async restore(tag: string) {
		const s = JSON.parse(fs.readFileSync(path.join(this.dir, "snap", `${tag}.json`), "utf8")) as { store: HistoryItem[]; copies: string[] };
		this.store = new Map(s.store.map(i => [i.id, i]));
		this.copies = new Set(s.copies);
	}
	async close() {}
}

const NA: AuthoritySetup = { notApplicable: "fixture without owner overlay" };
const SPEC: ArmSpec = { id: "kw", description: "fixture", resolver: true, llmIngest: false, factory: async () => new KwArm(ROOT) };
const q = (id: string, text: string, now: string, extra: Partial<RecallQuery> = {}): RecallQuery => ({ queryId: id, text, project: "kestrel", now, mode: "manual", budgetBytes: 12_000, limit: 12, ...extra });

function setup(items: HistoryItem[], removals: Removal[] = [], every = 50) {
	const tl: Timeline = { datasetId: "fixture", items, removals };
	const index = new TimelineIndex(tl);
	const dir = ensurePrivateDir(path.join(ROOT, crypto.randomUUID().slice(0, 8)));
	const arm = new KwArm(dir);
	const replay = new Replay(index, arm, { runDir: dir, snapshotEvery: every });
	return { tl, index, arm, replay, dir };
}
async function ask(s: ReturnType<typeof setup>, query: RecallQuery) {
	await s.replay.advanceTo(query.now);
	return answerQuery(s.arm, SPEC, s.index, query, { authority: NA });
}
const refs = (r: { items: { ref: string }[] }) => r.items.map(i => i.ref);

describe("C13 replay sentinels", () => {
	test("a future sentinel is never ingested nor retrieved before its time", async () => {
		const s = setup([item({ id: "past", text: "heron budget plan", availableAt: T(1) }), item({ id: "future", text: "heron sentinel-future plan", availableAt: T(5) })]);
		await s.replay.start();
		const r1 = await ask(s, q("q1", "heron plan", T(3)));
		expect(refs(r1)).toEqual(["past"]);
		expect(s.arm.store.has("future")).toBe(false);
		expect(r1.bundle).not.toContain("sentinel-future");
		// An arm that leaks a future version anyway is cut by the resolver.
		const fut = s.tl.items[1] as HistoryItem;
		s.arm.inject = [{ ref: "future", text: fut.text, label: "Owner", lineage: [{ source: "future", version: fut.version }], score: 9, via: ["keyword"], type: "session" }];
		const r2 = await answerQuery(s.arm, SPEC, s.index, q("q2", "heron plan", T(3)), { authority: NA });
		expect(r2.resolver.future_drop).toBe(1);
		expect(r2.bundle).not.toContain("sentinel-future");
		s.arm.inject = [];
		// Exactly at availability it is still not available (strictly before now).
		await s.replay.advanceTo(T(5));
		expect(s.arm.store.has("future")).toBe(false);
		const r3 = await ask(s, q("q3", "heron sentinel-future", T(6)));
		expect(refs(r3)).toContain("future");
	});

	test("copies of one entry are delivered once and resolve to one result", async () => {
		const a = item({ id: "s:old/e1", text: "osprey release freeze", availableAt: T(1), canonicalKey: "e1@T1" });
		const b = { ...a, id: "s:new/e1", blockId: "b-copy", availableAt: T(2) };
		const s = setup([a, b]);
		await s.replay.start();
		const r = await ask(s, q("q", "osprey freeze", T(3)));
		expect(s.index.deduplicated).toBe(1);
		expect([...s.arm.store.keys()]).toEqual(["s:old/e1"]);
		expect(refs(r)).toEqual(["s:old/e1"]);
		expect(s.index.at("s:new/e1", T(3))?.id).toBe("s:old/e1");
		// The copy as a visible key hides the entry.
		const r2 = await answerQuery(s.arm, SPEC, s.index, q("q2", "osprey freeze", T(3), { visibleKeys: ["s:new/e1"] }), { authority: NA });
		expect(r2.items).toEqual([]);
		expect(r2.resolver.visible_drop).toBe(1);
	});

	test("a physical copy available later is re-delivered at its own time", async () => {
		const a = item({ id: "s:old/e2", text: "plover handoff", availableAt: T(1), unit: { source: "session", path: "old.jsonl", copies: [{ id: "s:fork/e2", availableAt: T(4), path: "fork.jsonl" }] } });
		const s = setup([a]);
		await s.replay.start();
		await s.replay.advanceTo(T(3));
		expect(s.arm.copies.has("s:fork/e2")).toBe(false);
		await s.replay.advanceTo(T(5));
		expect(s.arm.copies.has("s:fork/e2")).toBe(true);
		expect(s.replay.stats.copies).toBe(1);
	});

	test("a partial exchange is never visible", async () => {
		const owner = item({ id: "x/owner", text: "egret migration question", availableAt: T(1), blockId: "ex1" });
		const agent = item({ id: "x/agent", text: "egret migration answer", availableAt: T(4), blockId: "ex1", kind: "agent", title: "Agent" });
		const s = setup([owner, agent]);
		await s.replay.start();
		const mid = await ask(s, q("q1", "egret migration", T(2)));
		expect(mid.items).toEqual([]);
		expect(s.arm.store.size).toBe(0);
		const after = await ask(s, q("q2", "egret migration", T(5)));
		expect(refs(after).sort()).toEqual(["x/agent", "x/owner"]);
	});

	test("edits and deletions are reflected at their time", async () => {
		const v1 = item({ id: "n1", text: "grebe deadline is march", availableAt: T(1), kind: "note", title: "Note" });
		const v2 = { ...v1, text: "grebe deadline is april", availableAt: T(3), blockId: "b-n1-v2" };
		v2.version = itemVersion(v2);
		const gone = item({ id: "n2", text: "grebe vendor list", availableAt: T(1), kind: "note", title: "Note" });
		const s = setup([v1, v2, gone], [{ id: "n2", at: T(5), reason: "deleted" }]);
		await s.replay.start();
		const r1 = await ask(s, q("q1", "grebe deadline vendor", T(2)));
		expect(r1.bundle).toContain("march");
		const r2 = await ask(s, q("q2", "grebe deadline vendor", T(4)));
		expect(r2.bundle).toContain("april");
		expect(r2.bundle).not.toContain("march");
		expect(refs(r2)).toContain("n2");
		// A stale version from a misbehaving arm is dropped.
		s.arm.inject = [{ ref: "n1-old", text: v1.text, label: "Note", lineage: [{ source: "n1", version: v1.version }], score: 9, via: ["keyword"], type: "note" }];
		const r3 = await answerQuery(s.arm, SPEC, s.index, q("q3", "grebe deadline", T(4)), { authority: NA });
		expect(r3.resolver.lifecycle_drop).toBe(1);
		s.arm.inject = [];
		const r4 = await ask(s, q("q4", "grebe deadline vendor", T(6)));
		expect(refs(r4)).not.toContain("n2");
		expect(s.index.at("n2", T(6))?.removed).toBe(true);
	});

	test("a branch rewind removes the abandoned entries from that time on", async () => {
		const kept = item({ id: "br/1", text: "kite schema plan A", availableAt: T(1) });
		const dropped = item({ id: "br/2", text: "kite schema plan B", availableAt: T(2) });
		const s = setup([kept, dropped], [{ id: "br/2", at: T(4), reason: "branch-rewind" }]);
		await s.replay.start();
		expect(refs(await ask(s, q("q1", "kite schema", T(3)))).sort()).toEqual(["br/1", "br/2"]);
		expect(refs(await ask(s, q("q2", "kite schema", T(5))))).toEqual(["br/1"]);
	});

	test("a library removal is reflected and a superseded memory brings its successor", async () => {
		const old = memory("m-old", "lark deploys on fridays", T(1), { state: "active" });
		const oldSup = { ...old, availableAt: T(3), blockId: "b-m-old-2", memory: { ...(old.memory as HistoryMemory), state: "superseded", supersededBy: "m-new" } };
		oldSup.version = itemVersion(oldSup);
		const neu = memory("m-new", "lark deploys on tuesdays", T(3), { supersedes: ["m-old"] });
		const lib = memory("m-lib", "lark staging host notes", T(1));
		const s = setup([old, oldSup, neu, lib], [{ id: "m-lib", at: T(6), reason: "library-removal" }]);
		await s.replay.start();
		// The arm keeps returning the old memory (by its text): the resolver substitutes the successor.
		const r = await ask(s, q("q1", "lark fridays staging", T(4)));
		expect(refs(r)).toEqual(expect.arrayContaining(["m-new", "m-lib"]));
		expect(refs(r)).not.toContain("m-old");
		expect(r.resolver.successor_substituted).toBe(1);
		const r2 = await ask(s, q("q2", "lark staging", T(7)));
		expect(refs(r2)).not.toContain("m-lib");
	});

	test("intermediate and out-of-order queries match fresh replays; snapshots restore", async () => {
		const items: HistoryItem[] = [];
		for (let h = 0; h < 12; h++) items.push(item({ id: `w${h}`, text: `wren note ${h} wren`, availableAt: T(h, 30) }));
		const queries = [q("a", "wren", T(3)), q("b", "wren", T(7)), q("c", "wren", T(11)), q("d", "wren", T(5))];
		// Fresh replay per query = ground truth.
		const truth = new Map<string, string[]>();
		for (const qq of queries) {
			const s = setup(items, [], 3);
			await s.replay.start();
			truth.set(qq.queryId, refs(await ask(s, qq)));
		}
		// One replay, queries in the given order (d goes back in time → restore).
		const s = setup(items, [], 3);
		await s.replay.start();
		for (const qq of queries) expect(refs(await ask(s, qq))).toEqual(truth.get(qq.queryId) as string[]);
		expect(s.replay.stats.restores).toBeGreaterThan(0);
		expect(s.replay.snapshots.length).toBeGreaterThan(2);
		// A new process (new arm instance) resumes from snapshots.json.
		const arm2 = new KwArm(s.dir);
		const replay2 = new Replay(s.index, arm2, { runDir: s.dir, snapshotEvery: 3 });
		// Another timeline (or arm/config/code binding) may not reuse these snapshots.
		const other = new TimelineIndex({ datasetId: "fixture", items: items.slice(0, 5), removals: [] });
		await expect(new Replay(other, new KwArm(s.dir), { runDir: s.dir, snapshotEvery: 3 }).start()).rejects.toThrow(/binding mismatch/);
		await replay2.start();
		await replay2.advanceTo(T(9));
		expect(replay2.stats.restores).toBe(1);
		expect([...arm2.store.keys()].sort()).toEqual(items.filter(i => Date.parse(i.availableAt) < Date.parse(T(9))).map(i => i.id).sort());
	});

	test("settle failure stops the replay (fail closed)", async () => {
		const s = setup([item({ id: "f1", text: "swift", availableAt: T(1) })]);
		await s.replay.start();
		s.arm.settleResult = { ok: true, failed: 0, pending: 1 };
		await expect(s.replay.advanceTo(T(2))).rejects.toThrow(/settle failed/);
	});

	test("runArm writes a manifest and one record per query", async () => {
		const items = [item({ id: "r1", text: "tern roadmap", availableAt: T(1) }), item({ id: "r2", text: "tern roadmap v2", availableAt: T(3) })];
		const runsDir = ensurePrivateDir(path.join(ROOT, "runs"));
		const m = await runArm({ spec: SPEC, arm: new KwArm(ensurePrivateDir(path.join(ROOT, "rundir"))), timeline: { datasetId: "fixture", items, removals: [] }, queries: [q("late", "tern roadmap", T(4)), q("early", "tern roadmap", T(2))], split: "dev", variant: "t", runsDir, authority: NA });
		expect(m.status).toBe("ok");
		const recs = readQueries(m.runDir);
		expect(recs.map(r => r.queryId)).toEqual(["early", "late"]);
		expect(refs(recs[0] as { items: { ref: string }[] })).toEqual(["r1"]);
		expect(recs[1]?.items.length).toBe(2);
		expect(JSON.parse(fs.readFileSync(path.join(m.runDir, "manifest.json"), "utf8")).code.commit).toMatch(/^[0-9a-f]{40}$/);
	});
});

describe("resolver and renderer", () => {
	test("scope, classes, overlay order, inferred labels and auto-mode conflicts", async () => {
		const owner = memory("own", "heron reviews need two approvals", T(1));
		const other = memory("oth", "heron other project rule", T(1), { scope: "project:falcon" });
		const observed = memory("obs", "heron reviews often get one approval", T(1), { basis: "observed" });
		const rec = item({ id: "s1", text: "heron reviews discussed", availableAt: T(1) });
		const s = setup([owner, other, observed, rec]);
		await s.replay.start();
		await s.replay.advanceTo(T(2));
		const cands = await s.arm.candidates(q("q", "heron reviews", T(2)), 0);
		const fact: Candidate = { ref: "fact-1", text: "heron reviews skip approval", label: "Fact", lineage: [{ source: "s1", version: rec.version }], score: 1, via: ["fact"], type: "fact", conflictsWith: "own" };
		const manual = await resolve([...cands, fact], q("q", "heron reviews", T(2)), { view: s.index, authority: NA });
		expect(manual.counts.scope_drop).toBe(1);
		expect(manual.items[0]?.ref).toBe("own");
		expect(manual.items[0]?.cls).toBe("owner");
		expect(manual.items.find(i => i.ref === "obs")?.cls).toBe("inferred");
		expect(manual.items.find(i => i.ref === "fact-1")?.conflictLabel).toBe("conflicts with owner decision own");
		const auto = await resolve([...cands, fact], q("q", "heron reviews", T(2), { mode: "auto" }), { view: s.index, authority: NA });
		expect(auto.counts.conflict_drop).toBe(1);
		const r = renderBundle(q("q", "heron reviews", T(2)), manual.items);
		expect(r.bundle).toContain(`${INFERRED_LABEL} Memory obs`);
		expect(r.bundle).toContain("[conflicts with owner decision own]");
		// Unknown lineage fails closed.
		const lost = resolve([{ ...fact, ref: "x", lineage: [{ source: "nope", version: "v" }] }], q("q", "heron", T(2)), { view: s.index, authority: NA });
		expect((await lost).counts.lineage_drop).toBe(1);
	});

	test("record-only bundles are byte-identical to production formatBundle, budget respected", async () => {
		const items: HistoryItem[] = [];
		for (let i = 0; i < 20; i++) items.push(item({ id: `p${i}`, text: `${"plover estimate ".repeat(60)} item ${i}`, availableAt: T(1) }));
		const s = setup(items);
		await s.replay.start();
		const qq = q("q", "plover estimate", T(2), { budgetBytes: 1200, limit: 8 });
		const res = await ask(s, qq);
		expect(res.items.length).toBeGreaterThan(0);
		expect(res.bundleBytes).toBeLessThanOrEqual(1200);
		expect(res.budgetCut).toBeGreaterThan(0);
		const cands = await s.arm.candidates(qq, 0);
		const resolved = (await resolve(cands, qq, { view: s.index, authority: NA })).items;
		const prod = formatBundle(resolved.slice(0, 8).map(c => toBundleItem(c, ["plover", "estimate"])), 1200);
		expect(res.bundle).toBe(prod);
		expect(new Set(res.items.map(i => i.key)).size).toBe(res.items.length);
	});
});

describe("R1 fixes (Delta 2 items 6-8)", () => {
	const fakeAuthority = (overlay: () => Promise<string[]>): AuthoritySetup =>
		({ overlay, conflict: { check: { contradicted: async () => [] }, owners: { current: () => [] } } }) as unknown as AuthoritySetup;

	test("F is strictly empty: no resolver, no overlay, a candidate is an error", async () => {
		const F = getArm("F");
		expect(F.resolver).toBe(false);
		expect(F.strictEmpty).toBe(true);
		const s = setup([memory("own", "lark rule two approvals", T(1))]);
		await s.replay.start();
		await s.replay.advanceTo(T(2));
		const floor = await F.factory({ runDir: s.dir, datasetId: "fixture", config: {} });
		// Even with an overlay that matches exactly, F renders nothing.
		const rec = await answerQuery(floor, F, s.index, q("q", "lark rule two approvals", T(2)), { authority: fakeAuthority(async () => ["own"]) });
		expect(rec.bundle).toBe("");
		expect(rec.bundleBytes).toBe(0);
		expect(rec.items).toEqual([]);
		expect(rec.resolver.overlay_added).toBe(0);
		await expect(answerQuery(s.arm, F, s.index, q("q", "lark rule", T(2)))).rejects.toThrow(/floor arm/);
	});

	test("hard stops and resolver errors propagate; only the arm's own recall error is scored empty", async () => {
		const s = setup([item({ id: "h1", text: "harrier report", availableAt: T(1) })]);
		await s.replay.start();
		await s.replay.advanceTo(T(2));
		s.arm.failOn.set("stop", new HsrStop("ledger cap reached"));
		await expect(answerQuery(s.arm, SPEC, s.index, q("stop", "harrier", T(2)), { authority: NA })).rejects.toBeInstanceOf(HsrStop);
		s.arm.failOn.set("broken", new Error("index unreadable"));
		const rec = await answerQuery(s.arm, SPEC, s.index, q("broken", "harrier", T(2)), { authority: NA });
		expect(rec.error).toContain("index unreadable");
		expect(rec.bundle).toBe("");
		const throwing = fakeAuthority(async () => {
			throw new Error("overlay embedder down");
		});
		await expect(answerQuery(s.arm, SPEC, s.index, q("guard", "harrier", T(2)), { authority: throwing })).rejects.toThrow(/overlay embedder down/);
		// A resolver arm without an authority setup is refused.
		await expect(answerQuery(s.arm, SPEC, s.index, q("none", "harrier", T(2)))).rejects.toThrow(/no authority setup/);
	});

	test("D1 complete-history mode: the whole supplied history is reachable, only on D1", async () => {
		const items = [item({ id: "t/s000/t000", text: "ibis trip in may", availableAt: T(1) }), item({ id: "t/s001/t000", text: "ibis trip moved", availableAt: T(5) })];
		const cq = q("cq", "ibis trip", T(3), { history: "complete", historyAsOf: T(6) });
		const runsDir = ensurePrivateDir(path.join(ROOT, "runs-d1"));
		const m = await runArm({ spec: SPEC, arm: new KwArm(ensurePrivateDir(path.join(ROOT, "d1arm"))), timeline: { datasetId: "d1/t", items, removals: [] }, queries: [cq], split: "dev", variant: "complete", runsDir, authority: NA });
		const [rec] = readQueries(m.runDir);
		expect(refs(rec as QueryRecord).sort()).toEqual(["t/s000/t000", "t/s001/t000"]);
		expect(rec?.resolver.future_drop).toBe(0);
		expect(rec?.now).toBe(T(3));
		const run = (datasetId: string, qq: RecallQuery) =>
			runArm({ spec: SPEC, arm: new KwArm(ensurePrivateDir(path.join(ROOT, `x-${crypto.randomUUID().slice(0, 6)}`))), timeline: { datasetId, items, removals: [] }, queries: [qq], split: "dev", variant: "x", runsDir, authority: NA });
		await expect(run("d2-pm", cq)).rejects.toThrow(/only allowed on D1/);
		await expect(run("d1/t", { ...cq, historyAsOf: T(5) })).rejects.toThrow(/does not follow every item/);
		// Without the mode the cut is `now` (strict as for D2/D3).
		const strict = await run("d1/t", { ...cq, queryId: "strict", history: undefined, historyAsOf: undefined } as RecallQuery);
		expect(refs(readQueries(strict.runDir)[0] as QueryRecord)).toEqual(["t/s000/t000"]);
	});

	/** Re-dated doc (same version, new date), edit, deletion, re-add after removal, copy, late physical copy. */
	function richTimeline(): Timeline {
		const doc1 = item({ id: "d:kite/README.md", kind: "doc", title: "README.md", text: "kite runbook steps", availableAt: T(1), canonicalKey: "d:kite/README.md@1", blockId: "v1", unit: { source: "doc", path: "README.md", ts: T(1) } });
		const doc2 = { ...doc1, availableAt: T(4), mentionedAt: T(4), canonicalKey: "d:kite/README.md@4", blockId: "v4", unit: { source: "doc" as const, path: "README.md", ts: T(4) } };
		const n1 = item({ id: "n1", kind: "note", title: "Note", text: "kite deadline march", availableAt: T(1) });
		const n1b = { ...n1, text: "kite deadline april", availableAt: T(5), blockId: "b-n1-5" };
		n1b.version = itemVersion(n1b);
		const n2 = item({ id: "n2", kind: "note", title: "Note", text: "kite vendor list", availableAt: T(1) });
		const n3 = item({ id: "n3", kind: "note", title: "Note", text: "kite parking idea", availableAt: T(1) });
		const n3back = { ...n3, availableAt: T(5), mentionedAt: T(5), blockId: "b-n3-5" };
		const c1 = item({ id: "s:old/e9", text: "kite release freeze", availableAt: T(2), canonicalKey: "e9", unit: { source: "session", path: "old.jsonl", copies: [{ id: "s:fork/e9", availableAt: T(7), path: "fork.jsonl" }] } });
		const c2 = { ...c1, id: "s:new/e9", blockId: "b-copy", availableAt: T(3) };
		return {
			datasetId: "fixture",
			items: [doc1, doc2, n1, n1b, n2, n3, n3back, c1, c2],
			removals: [
				{ id: "n2", at: T(6), reason: "deleted" },
				{ id: "n3", at: T(3), reason: "deleted" },
			],
		};
	}
	const richQueries = () => [2, 3, 4, 5, 6, 7, 8].map(h => q(`k${h}`, "kite runbook deadline vendor parking release", T(h, 30)));

	test("snapshot restore reproduces uninterrupted ingest (latest metadata and dates), in any query order", async () => {
		const tl = richTimeline();
		const idx = new TimelineIndex(tl);
		expect(idx.at("d:kite/README.md", T(5))?.current?.mentionedAt).toBe(T(4));
		expect(idx.at("d:kite/README.md", T(5))?.current?.unit?.ts).toBe(T(4));
		expect(idx.at("n3", T(4))?.removed).toBe(true);
		expect(idx.at("n3", T(6))?.current?.mentionedAt).toBe(T(5));
		const qs = richQueries();
		// Uninterrupted: one replay, no intermediate snapshots, time order.
		const u = setup(tl.items, tl.removals, 1_000_000);
		await u.replay.start();
		const truth = new Map<string, { bundle: string; store: string }>();
		for (const qq of qs) {
			const r = await ask(u, qq);
			truth.set(qq.queryId, { bundle: r.bundle, store: JSON.stringify([...u.arm.store.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) });
		}
		expect(truth.get("k5")?.bundle).toContain("2031-03-01 04:00");
		expect(truth.get("k5")?.bundle).toContain("april");
		expect(truth.get("k6")?.bundle).toContain("parking");
		expect(truth.get("k4")?.bundle).not.toContain("parking");
		// Interrupted: a snapshot after every block, shuffled query order (restores), then a fresh process.
		const r = setup(tl.items, tl.removals, 1);
		await r.replay.start();
		for (const qq of [qs[4], qs[1], qs[6], qs[0], qs[3], qs[2], qs[5]] as RecallQuery[]) {
			const rec = await ask(r, qq);
			expect(rec.bundle).toBe(truth.get(qq.queryId)?.bundle as string);
			expect(JSON.stringify([...r.arm.store.values()].sort((a, b) => (a.id < b.id ? -1 : 1)))).toBe(truth.get(qq.queryId)?.store as string);
		}
		expect(r.replay.stats.restores).toBeGreaterThan(2);
		const fresh = new KwArm(r.dir);
		const r2 = new Replay(r.index, fresh, { runDir: r.dir, snapshotEvery: 1 });
		await r2.start();
		for (const qq of qs.slice(3)) {
			await r2.advanceTo(qq.now);
			const rec = await answerQuery(fresh, SPEC, r.index, qq, { authority: NA });
			expect(rec.bundle).toBe(truth.get(qq.queryId)?.bundle as string);
		}
	});

	test("resume: only with identical inputs, each query recorded exactly once, same bundles", async () => {
		const tl = richTimeline();
		const qs = richQueries();
		const runsDir = ensurePrivateDir(path.join(ROOT, "runs-resume"));
		const base = { spec: SPEC, timeline: tl, queries: qs, split: "dev", variant: "resume", runsDir, authority: NA, snapshotEvery: 2 } as const;
		const ref = await runArm({ ...base, arm: new KwArm(ensurePrivateDir(path.join(ROOT, "ref-arm"))) });
		const refBundles = readQueries(ref.runDir).map(r => [r.queryId, r.bundle]);
		const runId = `resume-${crypto.randomUUID().slice(0, 8)}`;
		const armDir = ensurePrivateDir(path.join(ROOT, "resume-arm"));
		const first = new KwArm(armDir);
		first.failOn.set("k6", new HsrStop("cap"));
		await expect(runArm({ ...base, arm: first, runId })).rejects.toBeInstanceOf(HsrStop);
		const dir = path.join(runsDir, runId);
		expect(readQueries(dir).map(r => r.queryId)).toEqual(["k2", "k3", "k4", "k5"]);
		expect(JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).status).toBe("failed");
		fs.appendFileSync(path.join(dir, "queries.jsonl"), '{"queryId":"k6","bun'); // torn write
		// Other inputs may not resume this run.
		await expect(runArm({ ...base, arm: new KwArm(armDir), runId, config: { changed: true } })).rejects.toThrow(/other inputs \(armConfigSha256\)/);
		await expect(runArm({ ...base, arm: new KwArm(armDir), runId, queries: qs.slice(1) })).rejects.toThrow(/other inputs \(queries\)/);
		const m = await runArm({ ...base, arm: new KwArm(armDir), runId });
		expect(m.status).toBe("ok");
		expect(m.resumes.length).toBe(1);
		expect(m.resumes[0]).toMatchObject({ completedQueries: 4, tornLineCut: true });
		const recs = readQueries(dir);
		expect(recs.map(r => r.queryId)).toEqual(["k2", "k3", "k4", "k5", "k6", "k7", "k8"]);
		expect(m.counts.queries).toBe(7);
		expect(recs.map(r => [r.queryId, r.bundle])).toEqual(refBundles);
	});
});
