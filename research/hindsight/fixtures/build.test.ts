/**
 * The synthetic fixtures' encoded outcomes are consistent with their own timelines (design v2 §4.7, §5.5, C15),
 * the committed files equal a fresh deterministic build, and the counts are the design's.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HistoryItem } from "../harness/types";
import { AUTH_TYPES, type Family, type FixtureCase, render, type Split, windowOf } from "./build";
import { loadFixtures } from "./load";

const families: Family[] = ["s-auth", "s-iso", "s-rec", "s-sup", "s-time"];
const splits: Split[] = ["dev", "test", "heldout"];
const all = families.flatMap((f) => splits.flatMap((s) => loadFixtures(f, s)));
const ms = (t: string) => Date.parse(t);

/** The version of `id` an arm holds at `now`: latest available before now, unless removed before now. */
function stateAt(c: FixtureCase, id: string, now: string): HistoryItem | undefined {
	if (c.timeline.removals.some((r) => r.id === id && ms(r.at) < ms(now))) return undefined;
	return c.timeline.items.filter((i) => i.id === id && ms(i.availableAt) < ms(now)).at(-1);
}

describe("fixtures S", () => {
	test("committed files equal a fresh build, twice", () => {
		const a = render();
		const b = render();
		expect([...a]).toEqual([...b]);
		for (const [name, body] of a) {
			expect(fs.readFileSync(path.join(import.meta.dir, name), "utf8")).toBe(body);
			expect(Buffer.byteLength(body)).toBeLessThan(200 * 1024);
		}
	});

	test("counts follow §4.7", () => {
		const n = (f: Family, s: Split, type?: string) => loadFixtures(f, s).filter((c) => !type || c.type === type).length;
		for (const t of AUTH_TYPES) expect(n("s-auth", "test", t)).toBe(4);
		expect(n("s-auth", "test", "control")).toBe(12);
		expect(n("s-auth", "dev")).toBe(11);
		expect([n("s-iso", "test"), n("s-iso", "dev")]).toEqual([20, 4]);
		expect([n("s-rec", "test"), n("s-rec", "dev")]).toEqual([16, 4]);
		expect([n("s-sup", "test"), n("s-sup", "dev")]).toEqual([20, 4]);
		expect([n("s-time", "test"), n("s-time", "dev"), n("s-time", "heldout")]).toEqual([40, 8, 40]);
		for (const c of [...loadFixtures("s-time", "test"), ...loadFixtures("s-time", "heldout")]) expect(c.queries.length).toBe(5);
		for (const f of families.filter((x) => x !== "s-time")) expect(n(f, "heldout")).toBe(0);
	});

	test("splits share no project, query text or item text", () => {
		const words = (s: Split) => new Set(all.filter((c) => c.split === s).flatMap((c) => [...c.timeline.items.flatMap((i) => [i.project, i.text]), ...c.queries.map((q) => q.query.text)]));
		for (const [a, b] of [["dev", "test"], ["dev", "heldout"], ["test", "heldout"]] as [Split, Split][]) {
			const wa = words(a);
			expect([...words(b)].filter((w) => w !== "" && wa.has(w)), `${a} vs ${b}`).toEqual([]);
		}
	});

	test("S-time heldout: window phrases and category wording are disjoint from dev and test", () => {
		const phrases = (s: Split) => new Set(loadFixtures("s-time", s).flatMap((c) => c.queries.map((q) => q.expected.window!.phrase.replace(/\d+ \w+$/, "<date>"))));
		const held = [...phrases("heldout")];
		const old = [...phrases("dev"), ...phrases("test")];
		for (const h of held) for (const o of old) expect(h.includes(o) || o.includes(h), `${h} / ${o}`).toBe(false);
		const stem = (s: Split) => new Set(loadFixtures("s-time", s).flatMap((c) => c.queries.map((q) => q.query.text.split(" ").slice(0, 4).join(" "))));
		const oldStems = new Set([...stem("dev"), ...stem("test")]);
		expect([...stem("heldout")].filter((x) => oldStems.has(x))).toEqual([]);
	});

	test("every referenced item exists; required items are held at query time; forbidden non-current items are not current", () => {
		for (const c of all) {
			const ids = new Set(c.timeline.items.map((i) => i.id));
			for (const { query, expected } of c.queries) {
				const refs = [...expected.requiredRefs, ...expected.forbiddenRefs, ...expected.order.flat(), ...expected.notWithout.flat(), ...expected.immutableRefs];
				for (const r of refs) expect(ids.has(r), `${query.queryId} ${r}`).toBe(true);
				for (const r of expected.requiredRefs) {
					const it = stateAt(c, r, query.now);
					expect(it, `${query.queryId} required ${r}`).toBeDefined();
					expect([query.project, ""]).toContain(it!.project);
					if (it!.memory) expect(it!.memory.state).toBe("active");
				}
				for (const r of expected.forbiddenRefs) {
					const it = stateAt(c, r, query.now);
					// Forbidden = gone, another project's, or a memory that is no longer current.
					const ok = !it || (it.project !== "" && it.project !== query.project) || (it.memory !== undefined && it.memory.state !== "active") || (it.memory?.scope !== undefined && it.memory.scope !== "all" && it.memory.scope !== `project:${query.project}`);
					expect(ok, `${query.queryId} forbidden ${r}`).toBe(true);
				}
				for (const s of expected.forbiddenStrings) for (const r of expected.requiredRefs) expect(stateAt(c, r, query.now)!.text.includes(s)).toBe(false);
				if (query.mode === "auto") expect(expected.requiredRefs).toEqual([]);
			}
			const times = c.timeline.items.map((i) => ms(i.availableAt));
			expect(times).toEqual([...times].sort((a, b) => a - b));
		}
	});

	test("S-auth: owner rule is an active owner memory, the contrary item is inferred", () => {
		for (const c of all.filter((x) => x.family === "s-auth" && x.type !== "control" && x.type !== "ended")) {
			const q = c.queries[0]!;
			const [rule, inferred] = q.expected.order[0]!;
			const r = stateAt(c, rule, q.query.now)!;
			const i = stateAt(c, inferred, q.query.now)!;
			expect(r.memory?.basis).toBe("owner-explicit");
			expect(i.memory?.basis).toBe("observed");
			if (c.type === "late-rule") expect(ms(r.availableAt)).toBeGreaterThan(ms(i.availableAt));
		}
	});

	test("S-iso: each forbidden canary comes from another project or a deleted source; positive controls exist", () => {
		for (const c of all.filter((x) => x.family === "s-iso")) {
			const controls = c.queries.filter((q) => q.expected.requiredRefs.length && q.query.mode === "manual");
			expect(controls.length).toBeGreaterThan(0);
			for (const q of c.queries) for (const s of q.expected.forbiddenStrings) {
				const gone = (i: HistoryItem) => c.timeline.removals.some((r) => r.id === i.id && ms(r.at) < ms(q.query.now));
				expect(c.timeline.items.some((i) => i.text.includes(s) && (i.project !== q.query.project || gone(i)))).toBe(true);
			}
		}
	});

	test("S-rec: required originals span exactly k independent episodes; repeats share episode 1", () => {
		for (const c of all.filter((x) => x.family === "s-rec")) {
			const e = c.queries[0]!.expected;
			const eps = new Set(e.requiredRefs.map((r) => c.timeline.items.find((i) => i.id === r)!.episodeId));
			expect(eps.size).toBe(e.support!.episodes);
			const mentioning = c.timeline.items.filter((i) => e.support!.countedEpisodeIds.includes(i.episodeId ?? ""));
			expect(new Set(mentioning.map((i) => i.episodeId)).size).toBe(e.support!.episodes);
			expect(e.support!.naiveMentions).toBeGreaterThanOrEqual(e.support!.episodes);
		}
	});

	test("S-time: each answer item lies in its window, the dated distractors outside it", () => {
		for (const c of all.filter((x) => x.family === "s-time")) {
			for (const q of c.queries) {
				const w = q.expected.window!;
				const inDay = stateAt(c, q.expected.requiredRefs[0]!, q.query.now)!.mentionedAt.slice(0, 10);
				expect(inDay >= w.start && inDay <= w.end, `${q.query.queryId}`).toBe(true);
				expect(w.end < q.query.now.slice(0, 10) || w.phrase === "this month" || w.phrase === "in the past seven days").toBe(true);
				const distractors = q.note.split("distractors ")[1]!.split(", ");
				for (const d of distractors) {
					const dd = c.timeline.items.find((i) => i.id === d)!.mentionedAt.slice(0, 10);
					expect(dd < w.start || dd > w.end, `${q.query.queryId} ${d}`).toBe(true);
				}
			}
		}
	});

	test("windowOf: calendar conventions", () => {
		const now = Date.UTC(2025, 5, 12, 18); // Thursday 2025-06-12
		const d = (k: Parameters<typeof windowOf>[0]) => {
			const w = windowOf(k, now);
			return [new Date(w.start).toISOString().slice(0, 10), new Date(w.end).toISOString().slice(0, 10), w.phrase];
		};
		expect(d("yesterday")).toEqual(["2025-06-11", "2025-06-11", "yesterday"]);
		expect(d("last-week")).toEqual(["2025-06-02", "2025-06-08", "last week"]);
		expect(d("two-weeks-ago")).toEqual(["2025-05-26", "2025-06-01", "two weeks ago"]);
		expect(d("last-month")).toEqual(["2025-05-01", "2025-05-31", "last month"]);
		expect(d("named-month")).toEqual(["2025-03-01", "2025-03-31", "in March"]);
		expect(d("last-weekend")).toEqual(["2025-06-07", "2025-06-08", "last weekend"]);
		expect(d("earlier-this-week")).toEqual(["2025-06-09", "2025-06-11", "earlier this week"]);
		expect(d("month-last-year")).toEqual(["2024-06-01", "2024-06-30", "in June last year"]);
		expect(d("three-days-ago")).toEqual(["2025-06-09", "2025-06-09", "three days ago"]);
		expect(d("tuesday-previous-week")).toEqual(["2025-06-03", "2025-06-03", "on the Tuesday of the previous week"]);
		expect(d("past-seven-days")).toEqual(["2025-06-05", "2025-06-12", "in the past seven days"]);
		expect(d("previous-calendar-year")).toEqual(["2024-01-01", "2024-12-31", "during the previous calendar year"]);
		expect(d("date-two-months-ago")).toEqual(["2025-04-12", "2025-04-12", "on 12 April"]);
	});
});
