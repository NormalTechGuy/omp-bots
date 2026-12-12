import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { BrainIndex } from "../../src/brain/index";
import { loadWindowParser, proximityFactor, type TemporalCandidate, temporalEntries, type WindowParser, windowProximity } from "../../src/brain/temporal";
import type { Embedder, SearchQuery, UnitDraft } from "../../src/core/types";
import { removeTempDirs, tempDir } from "./brain-fixtures";

const DAY = 86_400_000;
const at = (iso: string) => Date.parse(iso);
const win = (start: string, end: string) => ({ startMs: at(`${start}T00:00:00Z`), endMs: at(`${end}T00:00:00Z`) + DAY - 1 });

const parse = (await loadWindowParser()) as WindowParser;

describe("windows named in a query", () => {
	const now = at("2025-06-11T18:00:00Z"); // a Wednesday
	const w = (text: string, off = 0) => {
		const r = parse(text, now, off);
		return r && [r.start, r.end];
	};
	test("arithmetic over dates, 'now', no date and future periods are not windows", () => {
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
		expect(w("Where did I travel last year?")).toEqual(["2024-01-01", "2024-12-31"]);
		expect(w("What did we decide last weekend?")).toEqual(["2025-06-07", "2025-06-08"]);
	});
	test("named dates without a year take the latest one not after today", () => {
		expect(w("Who called me in March?")).toEqual(["2025-03-01", "2025-03-31"]);
		expect(w("Who called me in September?")).toEqual(["2024-09-01", "2024-09-30"]);
		expect(w("What did I do in March 2023?")).toEqual(["2023-03-01", "2023-03-31"]);
		expect(w("What did I cook in 2023?")).toEqual(["2023-01-01", "2023-12-31"]);
		expect(w("Which car did I rent in August last year?")).toEqual(["2024-08-01", "2024-08-31"]);
	});
	test("ranges, since/after, before", () => {
		expect(w("What did I log between May 1 and May 5?")).toEqual(["2025-05-01", "2025-05-05"]);
		expect(w("What have I bought since May 20?")).toEqual(["2025-05-20", "2025-06-11"]);
		expect(w("What did I buy before May 20?")).toBeUndefined();
	});
	test("days are the owner's local days: late evening west of UTC is still that day there", () => {
		// 2025-06-12 01:30 UTC is 2025-06-11 20:30 at UTC−5.
		const late = at("2025-06-12T01:30:00Z");
		const utc = parse("What did I eat yesterday?", late, 0);
		const local = parse("What did I eat yesterday?", late, -300);
		expect([utc?.start, local?.start]).toEqual(["2025-06-11", "2025-06-10"]);
		// The local window covers local midnight to midnight, i.e. 05:00 UTC to 04:59:59.999 UTC the next day.
		expect(local?.startMs).toBe(at("2025-06-10T05:00:00Z"));
		expect(local?.endMs).toBe(at("2025-06-11T05:00:00Z") - 1);
	});
});

describe("closeness to the window", () => {
	const w = win("2025-06-02", "2025-06-08"); // 7 days, half = 3.5 days
	test("1 inside (edges included), linear decay to 0 at half the window length", () => {
		expect(windowProximity(w.startMs, w)).toBe(1);
		expect(windowProximity(w.endMs, w)).toBe(1);
		expect(windowProximity(w.endMs + 1.75 * DAY, w)).toBeCloseTo(0.5, 6);
		expect(windowProximity(w.startMs - 3.5 * DAY, w)).toBeCloseTo(0, 6);
		expect(windowProximity(w.endMs + 30 * DAY, w)).toBe(0);
		expect(windowProximity(1001, { startMs: 1000, endMs: 1000 })).toBe(0);
	});
	test("score factor 1 + 0.2·(proximity − 0.5); an undated unit is neutral", () => {
		expect(proximityFactor(w.startMs, w)).toBeCloseTo(1.1, 12);
		expect(proximityFactor(w.endMs + 30 * DAY, w)).toBeCloseTo(0.9, 12);
		expect(proximityFactor(undefined, w)).toBe(1);
	});
});

describe("entry points spread over the window", () => {
	const w = win("2025-06-01", "2025-06-08"); // 8 days: one bucket per day
	const cand = (id: string, day: number, cos: number): TemporalCandidate => ({ key: Number(id.slice(1)), id, whenMs: w.startMs + day * DAY + 3_600_000, cos });
	test("10 or fewer come back in similarity order; outside the window or below 0.1 is left out", () => {
		expect(temporalEntries([cand("u3", 0, 0.5), cand("u1", 1, 0.9), cand("u2", 2, 0.5)], w).map(c => c.id)).toEqual(["u1", "u2", "u3"]);
		expect(temporalEntries([cand("u1", -1, 0.9), cand("u2", 8, 0.9), cand("u3", 3, 0.2), cand("u4", 3, 0.05)], w).map(c => c.id)).toEqual(["u3"]);
	});
	test("round-robin over buckets: every populated bucket's best before any bucket's second", () => {
		const day0 = Array.from({ length: 9 }, (_, i) => cand(`u${10 + i}`, 0, 0.9 - i * 0.01));
		const out = temporalEntries([...day0, cand("u5", 5, 0.3), cand("u7", 7, 0.2)], w);
		expect(out.map(c => c.id)).toEqual(["u10", "u5", "u7", "u11", "u12", "u13", "u14", "u15", "u16", "u17"]);
	});
	test("the pool keeps the 60 most similar before buckets are drawn", () => {
		const strong = Array.from({ length: 60 }, (_, i) => cand(`u${100 + i}`, 0, 0.9));
		expect(temporalEntries([...strong, cand("u7", 7, 0.15)], w).map(c => c.id)).not.toContain("u7");
		expect(temporalEntries([...strong.slice(0, 59), cand("u7", 7, 0.15)], w).map(c => c.id)).toContain("u7");
	});
});

/** Vectors by text from a table (2-d); unknown texts get [0, 1]. */
class TableEmbedder implements Embedder {
	readonly model = "table";
	constructor(readonly table: Record<string, [number, number]>) {}
	async embed(texts: string[]): Promise<Float32Array[]> {
		return texts.map(t => Float32Array.from(this.table[t] ?? [0, 1]));
	}
	async close(): Promise<void> {}
}

const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

async function indexWith(units: UnitDraft[], table: Record<string, [number, number]>, temporal?: { utcOffsetMinutes: number }): Promise<BrainIndex> {
	const index = new BrainIndex({ dbPath: path.join(tempDir("temporal"), "i.sqlite"), embedder: new TableEmbedder(table), ...(temporal ? { temporal } : {}) });
	open.push(index);
	await index.upsert(units);
	await index.embedded();
	return index;
}

const unit = (id: string, text: string, ts: string): UnitDraft => ({ id: `s:h/${id}`, source: "session", path: "/h.jsonl", kind: "owner", title: "Owner", text, ts, embed: true });
const cosVec = (c: number): [number, number] => [c, Math.sqrt(1 - c * c)];

describe("time-aware search", () => {
	const query = "Which bakery did I visit last week?";
	const now = "2025-06-11T18:00:00Z";
	const units = [
		unit("old", "Visited the Crumb bakery near the station.", "2025-05-10T10:00:00Z"),
		unit("in", "Stopped at Rye House for bread.", "2025-06-04T10:00:00Z"),
		unit("near", "Went to the Loaf Lab bakery again.", "2025-06-09T10:00:00Z"),
	];
	const table: Record<string, [number, number]> = {
		[query]: [1, 0],
		"Visited the Crumb bakery near the station.": cosVec(0.8),
		"Stopped at Rye House for bread.": cosVec(0.2), // below the 0.4 vector floor: only the in-window list finds it
		"Went to the Loaf Lab bakery again.": cosVec(0.8),
	};
	const utc = { utcOffsetMinutes: 0 };
	const base: SearchQuery = { text: query, now, limit: 12 };

	test("off, or a query naming no period, gives the same results as without it", async () => {
		const off = await indexWith(units, table);
		const on = await indexWith(units, table, utc);
		const plain = { ...base, text: "Which bakery did I visit?" };
		expect(await on.search(plain)).toEqual(await off.search(plain));
		expect(await on.search({ ...plain, auto: true })).toEqual(await off.search({ ...plain, auto: true }));
		expect((await off.search(base)).map(h => h.unit.id)).not.toContain("s:h/in");
	});

	test("finds the unit dated in the period below the similarity floor and ranks by closeness to it", async () => {
		const off = await indexWith(units, table);
		const on = await indexWith(units, table, utc);
		const prod = new Map((await off.search(base)).map(h => [h.unit.id, h.score]));
		const hits = await on.search(base);
		// "in" is reached by the in-window list alone; the others by keywords and vectors too.
		expect(hits.map(h => h.unit.id)).toEqual(["s:h/near", "s:h/old", "s:h/in"]);
		expect(hits[2]?.via).toEqual(["vector"]);
		// "near" (June 9, 10:00) is 10 hours after last week (June 2-8); "old" (May 10) is far before it.
		expect(hits[0]?.score).toBeCloseTo((prod.get("s:h/near") as number) * proximityFactor(at("2025-06-09T10:00:00Z"), win("2025-06-02", "2025-06-08")), 12);
		expect(hits[1]?.score).toBeCloseTo((prod.get("s:h/old") as number) * 0.9, 12);
	});

	test("in automatic recall the period's units still have to pass the recall gate", async () => {
		const on = await indexWith(units, table, utc);
		const hits = await on.search({ ...base, auto: true });
		expect(hits.map(h => h.unit.id)).toEqual(["s:h/near", "s:h/old"]);
		expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score as number);
	});
});
