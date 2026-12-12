/**
 * M3 temporal retrieval (design v2 §2 M3, src/brain/temporal.ts): the window
 * parser on every S-time window (dev and test fixtures, exact), proximity,
 * recency, coverage buckets, and the T-arm / T-prox / T-rec wiring in
 * BrainIndex.search with a table embedder (no model).
 *
 * Kept out of tests/unit so the flags-off unit run stays the 6216bae set (C12).
 *
 * Run: bun test research/hindsight/harness/temporal.test.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BrainIndex } from "../../../src/brain/index";
import { boost, parseWindow, recency, type TemporalCandidate, temporalEntries, temporalFactor, windowProximity } from "../../../src/brain/temporal";
import type { Embedder, SearchQuery, UnitDraft } from "../../../src/core/types";
import { loadFixtures } from "../fixtures/load";
import { ensurePrivateDir, privatePath } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { applyShuffle, ShuffledTimeArm, shufflePermutation } from "./c7-shuffle";
import { type HistoryItem, itemVersion, type RecallQuery } from "./types";

const DAY = 86_400_000;
const at = (iso: string) => Date.parse(iso);
const win = (start: string, end: string) => ({ startMs: at(`${start}T00:00:00Z`), endMs: at(`${end}T00:00:00Z`) + DAY - 1 });

/**
 * Dev fixtures only (design Delta 2): the S-time test windows were checked here once before the
 * freeze (R1 item 2) and are regression fixtures now; blind claims use 1f's fresh held-out family.
 */
describe("T-parse on S-time dev windows", () => {
	test("every dev window is parsed exactly", () => {
		const cases = loadFixtures("s-time", "dev");
		let n = 0;
		for (const c of cases) {
			for (const fq of c.queries) {
				const w = parseWindow(fq.query.text, fq.query.now);
				expect({ q: fq.query.text, now: fq.query.now, w: w && { start: w.start, end: w.end } }).toEqual({
					q: fq.query.text,
					now: fq.query.now,
					w: { start: fq.expected.window!.start, end: fq.expected.window!.end },
				});
				n++;
			}
		}
		expect(n).toBe(40);
	});
});

describe("T-parse rules", () => {
	const now = "2025-06-11T18:00:00Z"; // a Wednesday
	const w = (text: string) => {
		const r = parseWindow(text, now);
		return r && [r.start, r.end];
	};
	test("arithmetic over dates, 'now' and a time of day alone are not windows", () => {
		expect(w("How many days ago did I buy the lamp?")).toBeUndefined();
		expect(w("What do I have to do now?")).toBeUndefined();
		expect(w("What is my favourite colour?")).toBeUndefined();
		expect(w("Which flights did I book for next week?")).toBeUndefined();
	});
	test("days, weeks, months and years relative to now", () => {
		expect(w("What did I eat yesterday?")).toEqual(["2025-06-10", "2025-06-10"]);
		expect(w("What happened 3 days ago?")).toEqual(["2025-06-08", "2025-06-08"]);
		expect(w("What did I do last Tuesday?")).toEqual(["2025-06-10", "2025-06-10"]);
		expect(w("What did I read last week?")).toEqual(["2025-06-02", "2025-06-08"]);
		expect(w("Where was I three weeks ago?")).toEqual(["2025-05-19", "2025-05-25"]);
		expect(w("What did I buy this week?")).toEqual(["2025-06-09", "2025-06-11"]);
		expect(w("What did I buy in the past two weeks?")).toEqual(["2025-05-28", "2025-06-11"]);
		expect(w("Which films did I see last month?")).toEqual(["2025-05-01", "2025-05-31"]);
		expect(w("What did I do two months ago?")).toEqual(["2025-04-01", "2025-04-30"]);
		expect(w("Where did I travel last year?")).toEqual(["2024-01-01", "2024-12-31"]);
	});
	test("named dates without a year take the latest one not after today", () => {
		expect(w("Who called me in March?")).toEqual(["2025-03-01", "2025-03-31"]);
		expect(w("Who called me in September?")).toEqual(["2024-09-01", "2024-09-30"]);
		expect(w("What was my score on the 4th of July?")).toEqual(["2024-07-04", "2024-07-04"]);
		expect(w("What did I do in March 2023?")).toEqual(["2023-03-01", "2023-03-31"]);
		expect(w("What did I cook in 2023?")).toEqual(["2023-01-01", "2023-12-31"]);
		expect(w("Which car did I rent in August last year?")).toEqual(["2024-08-01", "2024-08-31"]);
	});
	test("ranges, since/after, before", () => {
		expect(w("What did I log from May 1 to May 5?")).toEqual(["2025-05-01", "2025-05-05"]);
		expect(w("What did I log between May 1 and May 5?")).toEqual(["2025-05-01", "2025-05-05"]);
		expect(w("What have I bought since May 20?")).toEqual(["2025-05-20", "2025-06-11"]);
		expect(w("What did I buy before May 20?")).toBeUndefined();
	});
});

describe("T-prox", () => {
	const w = win("2025-06-02", "2025-06-08"); // 7 days, half = 3.5 days
	test("1 inside the window (both edges included)", () => {
		expect(windowProximity(w.startMs, w)).toBe(1);
		expect(windowProximity(w.endMs, w)).toBe(1);
		expect(windowProximity(at("2025-06-05T12:00:00Z"), w)).toBe(1);
	});
	test("linear decay to 0 at half the window length from the nearer edge", () => {
		expect(windowProximity(w.endMs + 1.75 * DAY, w)).toBeCloseTo(0.5, 6);
		expect(windowProximity(w.startMs - 1.75 * DAY, w)).toBeCloseTo(0.5, 6);
		expect(windowProximity(w.endMs + 3.5 * DAY, w)).toBeCloseTo(0, 6);
		expect(windowProximity(w.endMs + 30 * DAY, w)).toBe(0);
	});
	test("a zero-length window has no scale: only its own instant is on time", () => {
		const z = { startMs: 1000, endMs: 1000 };
		expect(windowProximity(1000, z)).toBe(1);
		expect(windowProximity(1001, z)).toBe(0);
	});
});

describe("T-rec", () => {
	const now = at("2025-06-11T00:00:00Z");
	test("linear 365 d: 1 today, 0.5 at half a year, floor 0.1, future counts as fresh", () => {
		expect(recency(now, now, "linear-365d")).toBe(1);
		expect(recency(now - 182.5 * DAY, now, "linear-365d")).toBeCloseTo(0.5, 9);
		expect(recency(now - 400 * DAY, now, "linear-365d")).toBe(0.1);
		expect(recency(now + 5 * DAY, now, "linear-365d")).toBe(1);
	});
	test("exponential: half-life 30 days", () => {
		expect(recency(now, now, "exp-30d")).toBe(1);
		expect(recency(now - 30 * DAY, now, "exp-30d")).toBeCloseTo(0.5, 9);
		expect(recency(now - 60 * DAY, now, "exp-30d")).toBeCloseTo(0.25, 9);
		expect(recency(now + DAY, now, "exp-30d")).toBe(1);
	});
	test("boost is 1 + 0.2·(signal − 0.5); no time and no window are neutral", () => {
		expect(boost(0.5)).toBe(1);
		expect(boost(1)).toBeCloseTo(1.1, 12);
		expect(boost(0)).toBeCloseTo(0.9, 12);
		const w = { ...win("2025-06-02", "2025-06-08"), start: "2025-06-02", end: "2025-06-08", phrase: "last week" };
		expect(temporalFactor({ prox: true, recency: "linear-365d" }, undefined, now, w)).toBe(1);
		expect(temporalFactor({ prox: true }, now, now, undefined)).toBe(1);
		expect(temporalFactor({ prox: true, recency: "exp-30d" }, at("2025-06-03T10:00:00Z"), now, w)).toBeCloseTo(1.1 * boost(0.5 ** (7.583333333 / 30)), 6);
	});
});

describe("T-arm coverage buckets", () => {
	const w = win("2025-06-01", "2025-06-08"); // 8 days: one bucket per day
	const cand = (id: string, day: number, cos: number): TemporalCandidate => ({ key: Number(id.slice(1)), id, whenMs: w.startMs + day * DAY + 3_600_000, cos });
	test("10 or fewer pool members come back in similarity order, ties by id", () => {
		const out = temporalEntries([cand("u3", 0, 0.5), cand("u1", 1, 0.9), cand("u2", 2, 0.5)], w);
		expect(out.map(c => c.id)).toEqual(["u1", "u2", "u3"]);
	});
	test("outside the window or below minCos is left out", () => {
		const out = temporalEntries([cand("u1", -1, 0.9), cand("u2", 8, 0.9), cand("u3", 3, 0.2), cand("u4", 3, 0.05)], w, 0.1);
		expect(out.map(c => c.id)).toEqual(["u3"]);
		expect(temporalEntries([cand("u3", 3, 0.2)], w, 0.3)).toEqual([]);
	});
	test("round-robin over buckets: every populated bucket's best before any bucket's second", () => {
		// Day 0 holds the 9 most similar units (11 in all); days 5 and 7 one weaker unit each.
		const day0 = Array.from({ length: 9 }, (_, i) => cand(`u${10 + i}`, 0, 0.9 - i * 0.01));
		const out = temporalEntries([...day0, cand("u5", 5, 0.3), cand("u7", 7, 0.2)], w);
		expect(out.map(c => c.id)).toEqual(["u10", "u5", "u7", "u11", "u12", "u13", "u14", "u15", "u16", "u17"]);
		expect(out.map(c => c.id)).not.toContain("u18");
	});
	test("the pool keeps the 60 most similar before buckets are drawn", () => {
		const strong = Array.from({ length: 60 }, (_, i) => cand(`u${100 + i}`, 0, 0.9));
		const weakOtherDay = cand("u7", 7, 0.15);
		const out = temporalEntries([...strong, weakOtherDay], w);
		expect(out).toHaveLength(10);
		expect(out.map(c => c.id)).not.toContain("u7");
		expect(temporalEntries([...strong.slice(0, 59), weakOtherDay], w).map(c => c.id)).toContain("u7");
	});
	test("a window of one instant puts everything in one bucket (plain similarity order)", () => {
		const z = { startMs: w.startMs, endMs: w.startMs };
		const pts = Array.from({ length: 12 }, (_, i): TemporalCandidate => ({ key: i, id: `u${String(i).padStart(2, "0")}`, whenMs: w.startMs, cos: 0.5 + i / 100 }));
		expect(temporalEntries(pts, z).map(c => c.key)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
	});
});

// ---- BrainIndex wiring ---------------------------------------------------------------------------

/** Vectors by text from a table (2-d); unknown texts get [0, 1]. */
class TableEmbedder implements Embedder {
	readonly model = "table";
	constructor(readonly table: Record<string, [number, number]>) {}
	async embed(texts: string[]): Promise<Float32Array[]> {
		return texts.map(t => Float32Array.from(this.table[t] ?? [0, 1]));
	}
	async close(): Promise<void> {}
}

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

async function indexWith(units: UnitDraft[], table: Record<string, [number, number]>): Promise<BrainIndex> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "temporal-test-"));
	dirs.push(dir);
	const index = new BrainIndex({ dbPath: path.join(dir, "i.sqlite"), embedder: new TableEmbedder(table) });
	await index.upsert(units);
	await index.embedded();
	return index;
}

const unit = (id: string, text: string, ts: string): UnitDraft => ({ id: `s:h/${id}`, source: "session", path: "/h.jsonl", kind: "owner", title: "Owner", text, ts, embed: true });
const cosVec = (c: number): [number, number] => [c, Math.sqrt(1 - c * c)];

describe("BrainIndex with temporal experiments", () => {
	const query = "Which bakery did I visit last week?";
	const now = "2025-06-11T18:00:00Z";
	const units = [
		unit("old", "Visited the Crumb bakery near the station.", "2025-05-10T10:00:00Z"),
		unit("in", "Stopped at Rye House for bread.", "2025-06-04T10:00:00Z"),
		unit("near", "Went to the Loaf Lab bakery again.", "2025-06-09T10:00:00Z"),
	];
	const table: Record<string, [number, number]> = {
		[query]: [1, 0],
		"Visited the Crumb bakery near the station.": cosVec(0.9),
		"Stopped at Rye House for bread.": cosVec(0.2), // below the 0.4 vector floor: only the T-arm finds it
		"Went to the Loaf Lab bakery again.": cosVec(0.8),
	};
	const base: SearchQuery = { text: query, now, limit: 12 };

	test("absent or empty experiments give production's result", async () => {
		const index = await indexWith(units, table);
		const prod = await index.search(base);
		expect((await index.search({ ...base, experiments: {} })).map(h => [h.unit.id, h.score])).toEqual(prod.map(h => [h.unit.id, h.score]));
		expect((await index.search({ ...base, experiments: { temporal: {} } })).map(h => [h.unit.id, h.score])).toEqual(prod.map(h => [h.unit.id, h.score]));
		expect(prod.map(h => h.unit.id)).not.toContain("s:h/in");
		index.close();
	});

	test("T-arm adds the in-window unit below the vector floor; minCos above its cosine keeps it out", async () => {
		const index = await indexWith(units, table);
		const hits = await index.search({ ...base, experiments: { temporal: { arm: true, minCos: 0.1 } } });
		expect(hits.map(h => h.unit.id)).toContain("s:h/in");
		const strict = await index.search({ ...base, experiments: { temporal: { arm: true, minCos: 0.3 } } });
		expect(strict.map(h => h.unit.id)).not.toContain("s:h/in");
		index.close();
	});

	test("T-prox ranks the unit nearer the window first at equal similarity; T-rec ranks the newer one first", async () => {
		const t: Record<string, [number, number]> = { [query]: [1, 0], "Visited the Crumb bakery near the station.": cosVec(0.8), "Went to the Loaf Lab bakery again.": cosVec(0.8) };
		const index = await indexWith([units[0]!, units[2]!], t);
		const prod = new Map((await index.search(base)).map(h => [h.unit.id, h.score]));
		// "near" (June 9, 10:00) is 10 hours after last week (June 2-8), "old" (May 10) 23 days before it.
		const prox = await index.search({ ...base, experiments: { temporal: { prox: true } } });
		expect(prox.map(h => h.unit.id)).toEqual(["s:h/near", "s:h/old"]);
		expect(prox[0]!.score).toBeCloseTo(prod.get("s:h/near")! * boost(1 - 10 / 24 / 3.5), 9);
		expect(prox[1]!.score).toBeCloseTo(prod.get("s:h/old")! * boost(0), 12);
		const rec = await index.search({ ...base, text: "Which bakery did I visit?", experiments: { temporal: { recency: "exp-30d" } } });
		expect(rec.map(h => h.unit.id)[0]).toBe("s:h/near");
		index.close();
	});
});

// ---- arm B.temp (session units carry their mention time) and the C7 shuffle --------------------------------

function lmeItem(slot: number, turn: number, date: string, text: string): HistoryItem {
	const id = `qq/s${String(slot).padStart(3, "0")}/t${String(turn).padStart(3, "0")}`;
	const base = { id, project: "lme-qq", kind: (turn % 2 ? "agent" : "owner") as "owner" | "agent", availableAt: date, mentionedAt: date, order: [slot, turn] as [number, number], canonicalKey: id, blockId: `qq/s${String(slot).padStart(3, "0")}`, title: turn % 2 ? "Agent" : "Owner", text, unit: { source: "session" as const, path: `sessions/qq-${slot}.jsonl`, embed: true } };
	return { ...base, version: itemVersion(base) };
}

describe("arm B.temp: session units carry their mention time in every arm", () => {
	const ROOT = ensurePrivateDir(privatePath("tmp", `2b-tests-${crypto.randomUUID().slice(0, 8)}`));
	afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
	const query = "Which bakery did I visit last week?";
	const items = [lmeItem(0, 0, "2025-05-10T00:00:00.000Z", "Visited the Crumb bakery near the station."), lmeItem(1, 0, "2025-06-04T00:00:00.000Z", "Stopped at Rye House for bread.")];
	const table: Record<string, [number, number]> = { [query]: [1, 0], [items[0]!.text]: cosVec(0.9), [items[1]!.text]: cosVec(0.2) };
	const q: RecallQuery = { queryId: "q", text: query, project: "lme-qq", now: "2025-06-11T18:00:00.000Z", mode: "manual", budgetBytes: 12000, limit: 12 };

	test("A and B.temp index LME turns with their mention time and render it; only B.temp finds the in-window turn", async () => {
		const mk = (id: string, extra: Partial<ConstructorParameters<typeof ProductionArm>[0]>) =>
			new ProductionArm({ id, dir: path.join(ROOT, id), embedder: new TableEmbedder(table), caps: { tool: 2000, custom: 6000 }, overfetch: true, ...extra });
		const a = mk("A", {});
		const b = mk("B.temp", { experiments: { temporal: { arm: true, minCos: 0.1 } } });
		for (const arm of [a, b]) {
			await arm.ingest(items);
			expect((await arm.settle()).ok).toBe(true);
		}
		for (const arm of [a, b]) expect(arm.index.unit(items[1]!.id)?.ts).toBe(items[1]!.mentionedAt);
		const ca = await a.candidates(q, 0);
		const cb = await b.candidates(q, 0);
		expect(ca.map(c => c.ref)).not.toContain(items[1]!.id);
		expect(cb.map(c => c.ref)).toContain(items[1]!.id);
		for (const c of [...ca, ...cb]) expect(c.when).toBe(items.find(i => i.id === c.ref)?.mentionedAt);
		await a.close();
		await b.close();
	});

	test("C7 wrapper: B.temp scores with the swapped dates (in-window turn lost) and still shows the true dates", async () => {
		const inner = new ProductionArm({ id: "B.temp", dir: path.join(ROOT, "c7"), embedder: new TableEmbedder(table), caps: { tool: 2000, custom: 6000 }, overfetch: true, experiments: { temporal: { arm: true, minCos: 0.1 } } });
		const swap = { "lme-qq": { [items[0]!.blockId]: items[1]!.mentionedAt, [items[1]!.blockId]: items[0]!.mentionedAt } };
		const arm = new ShuffledTimeArm(inner, items, swap, "test");
		await arm.ingest(items);
		expect((await arm.settle()).ok).toBe(true);
		expect(inner.index.unit(items[1]!.id)?.ts).toBe(items[0]!.mentionedAt);
		const cands = await arm.candidates(q, 0);
		expect(cands.map(c => c.ref)).not.toContain(items[1]!.id);
		expect(cands.length).toBeGreaterThan(0);
		for (const c of cands) expect(c.when).toBe(items.find(i => i.id === c.ref)?.mentionedAt);
		expect(arm.config.c7).toEqual({ seed: "test" });
		await arm.close();
	});

	test("the registered B.temp refuses a config without a temporal part", async () => {
		await expect(getArm("B.temp").factory({ runDir: ensurePrivateDir(path.join(ROOT, "reg")), config: { caps: { tool: 2000, custom: 6000 }, temporal: {} } } as never)).rejects.toThrow(/names no part/);
	});
});

describe("C7 shuffle", () => {
	const items = [
		lmeItem(0, 0, "2025-01-01T00:00:00.000Z", "a"),
		lmeItem(0, 1, "2025-01-01T00:00:00.000Z", "b"),
		lmeItem(1, 0, "2025-02-01T00:00:00.000Z", "c"),
		lmeItem(2, 0, "2025-03-01T00:00:00.000Z", "d"),
		lmeItem(3, 0, "2025-04-01T00:00:00.000Z", "e"),
		lmeItem(4, 0, "2025-05-01T00:00:00.000Z", "f"),
	];
	test("block times are permuted within the history, deterministically by seed", () => {
		const p = shufflePermutation(items, "20261212");
		expect(shufflePermutation(items, "20261212")).toEqual(p);
		expect(shufflePermutation(items, "other")).not.toEqual(p);
		const times = Object.values(p["lme-qq"]!).sort();
		expect(times).toEqual(["2025-01-01", "2025-02-01", "2025-03-01", "2025-04-01", "2025-05-01"].map(d => `${d}T00:00:00.000Z`));
	});
	test("only the times move (by the block's shift); availability, text, versions and order stay", () => {
		const p = shufflePermutation(items, "20261212");
		const out = applyShuffle(items, p);
		out.forEach((it, i) => {
			const src = items[i]!;
			expect({ ...it, mentionedAt: src.mentionedAt }).toEqual(src);
			expect(it.mentionedAt).toBe(p["lme-qq"]![src.blockId]!);
		});
		expect(out[0]!.mentionedAt).toBe(out[1]!.mentionedAt);
		expect(out.some((it, i) => it.mentionedAt !== items[i]!.mentionedAt)).toBe(true);
	});
	test("a production time (unit.ts) moves with the mention time", () => {
		const it = { ...items[2]!, unit: { ...items[2]!.unit!, ts: "2025-02-01T09:30:00.000Z" } };
		const [moved] = applyShuffle([it], { "lme-qq": { [it.blockId]: "2025-04-01T00:00:00.000Z" } });
		expect(moved!.mentionedAt).toBe("2025-04-01T00:00:00.000Z");
		expect(moved!.unit!.ts).toBe("2025-04-01T09:30:00.000Z");
		expect(moved!.availableAt).toBe(it.availableAt);
	});
});
