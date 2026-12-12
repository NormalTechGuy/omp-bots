import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex } from "../../src/brain/index";
import { datePrefix, FallbackReranker, mergeGateEntries, OnnxReranker, pairDoc, WorkerReranker } from "../../src/brain/rerank";
import type { BrainExperiments, RerankEvent, RerankExperiment, Reranker, SearchQuery, UnitDraft } from "../../src/core/types";
import { ConceptEmbedder, removeTempDirs, tempDir } from "./brain-fixtures";

const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

const ids = (hits: { unit: { id: string } }[]) => hits.map(h => h.unit.id);

function note(id: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft {
	return { id: `l:${id}.md`, source: "library", path: `${id}.md`, kind: "note", title: id, text, embed: true, ...extra };
}

/** Scores a document by the first "pN" token in it (p7 → 0.7); 0.01 otherwise. Records every call. */
class TagReranker implements Reranker {
	readonly model = "tag";
	calls: { query: string; docs: string[] }[] = [];
	async score(query: string, docs: string[]): Promise<number[]> {
		this.calls.push({ query, docs });
		return docs.map(d => {
			const m = /\bp(\d)\b/.exec(d);
			return m ? Number(m[1]) / 10 : 0.01;
		});
	}
}

const failing: Reranker = { model: "down", score: () => Promise.reject(new Error("model failed to load")) };
const hanging: Reranker = { model: "slow", score: () => new Promise(() => {}) };

/** Two indexes over the same units: production (no experiments) and one with `ex`. */
async function pair(units: UnitDraft[], ex: (texts: Map<string, string>) => BrainExperiments): Promise<{ a: BrainIndex; b: BrainIndex }> {
	const texts = new Map(units.map(u => [u.id, u.text]));
	const dir = tempDir("brain-rerank");
	const a = new BrainIndex({ dbPath: path.join(dir, "a.sqlite"), embedder: new ConceptEmbedder() });
	const b = new BrainIndex({ dbPath: path.join(dir, "b.sqlite"), embedder: new ConceptEmbedder(), experiments: ex(texts) });
	open.push(a, b);
	for (const i of [a, b]) {
		await i.upsert(units);
		await i.embedded();
	}
	return { a, b };
}

function rerank(reranker: Reranker, texts: Map<string, string>, extra: Partial<RerankExperiment> = {}): RerankExperiment {
	return { reranker, text: u => texts.get(u.id), ...extra };
}

const corpus: UnitDraft[] = [
	note("a", "Deploy pipeline release checklist p2"),
	note("b", "Release the deploy to staging p9"),
	note("c", "The release pipeline ships nightly p5"),
	note("d", "Deploy notes for the cluster migration"),
	note("e", "Release dates and the deploy calendar", { links: [["links-to", "[[f]]"]] }),
	note("f", "Friday lunch is pizza p8"),
];

describe("rerank documents", () => {
	test("date prefix and pair document follow Hindsight's format", () => {
		expect(datePrefix("2023-05-20T00:36:00.000Z")).toBe("[Date: May 20, 2023 (2023-05-20)] ");
		expect(datePrefix(undefined)).toBe("");
		expect(datePrefix("not a date")).toBe("");
		expect(pairDoc("Owner", "short text", [], "2023-01-02T10:00:00Z", true)).toBe("[Date: January 2, 2023 (2023-01-02)] Owner\nshort text");
		expect(pairDoc("Owner", "short text", [], "2023-01-02T10:00:00Z")).toBe("Owner\nshort text");
		const long = `${"filler words here. ".repeat(200)}the kestrel token rotates weekly. ${"more filler. ".repeat(200)}`;
		const doc = pairDoc("T", long, ["kestrel"]);
		expect(doc).toContain("kestrel token rotates");
		expect(doc.length).toBeLessThan(1600);
	});
});

describe("M1 reranked manual search", () => {
	const q: SearchQuery = { text: "deploy release pipeline", limit: 3 };

	test("the head is ordered by probability with score 1 + p; the tail keeps its fused score and order", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(corpus, t => ({ rerank: rerank(tag, t, { candidates: 3 }) }));
		const base = await a.search({ ...q, limit: 10, expand: false });
		const got = await b.search({ ...q, limit: 10, expand: false });
		expect(tag.calls).toHaveLength(1);
		expect(tag.calls[0]?.query).toBe(q.text);
		// Scores are the reranker's probabilities plus one, no second sigmoid.
		const p = (id: string): number => Number(/\bp(\d)\b/.exec(corpus.find(u => u.id === id)?.text ?? "")?.[1] ?? 0.1) / 10;
		const expected = base
			.slice(0, 3)
			.map(h => ({ id: h.unit.id, score: 1 + p(h.unit.id) }))
			.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
		expect(got.slice(0, 3).map(h => ({ id: h.unit.id, score: h.score }))).toEqual(expected);
		expect(got.slice(3)).toEqual(base.slice(3));
		expect(got.slice(3).every(h => h.score < 1)).toBe(true);
	});

	test("links are followed from the reranked top, damped 0.5", async () => {
		const tag = new TagReranker();
		const { b } = await pair(corpus, t => ({ rerank: rerank(tag, t, { candidates: 5 }) }));
		const got = await b.search({ text: "dates calendar", limit: 3 });
		const e = got.find(h => h.unit.id === "l:e.md");
		const f = got.find(h => h.unit.id === "l:f.md");
		expect(e).toBeDefined();
		// f (no query term) is reached over e's link only, at half of e's reranked score.
		expect(f?.via).toContain("link");
		expect(f?.score).toBeCloseTo((e?.score ?? 0) * 0.5, 10);
	});

	test("with the date prefix the documents carry the unit's time", async () => {
		const tag = new TagReranker();
		const units = [note("x", "Deploy the release p3", { ts: "2023-05-20T00:36:00.000Z" })];
		const { b } = await pair(units, t => ({ rerank: rerank(tag, t, { candidates: 5, datePrefix: true }) }));
		await b.search({ text: "deploy release" });
		expect(tag.calls[0]?.docs).toEqual(["[Date: May 20, 2023 (2023-05-20)] x\nDeploy the release p3"]);
	});

	for (const [name, reranker, timeoutMs] of [
		["fails", failing, 2000],
		["times out", hanging, 30],
	] as const) {
		test(`when the reranker ${name}, manual and automatic results equal production exactly`, async () => {
			const events: RerankEvent[] = [];
			const { a, b } = await pair(corpus, t => ({
				rerank: rerank(reranker, t, { candidates: 20, timeoutMs, auto: { mode: "replace", threshold: 0.5 }, onEvent: e => events.push(e) }),
			}));
			for (const query of [q, { ...q, auto: true }, { text: "release", limit: 12 }, { text: "release", auto: true }]) {
				expect(await b.search(query)).toEqual(await a.search(query));
			}
			expect(events.length).toBe(4);
			expect(events.every(e => e.fallback === (name === "fails" ? "error" : "timeout"))).toBe(true);
		});
	}

	test("a group without candidates or auto leaves search as production", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(corpus, t => ({ rerank: rerank(tag, t) }));
		for (const query of [q, { ...q, auto: true }]) expect(await b.search(query)).toEqual(await a.search(query));
		expect(tag.calls).toHaveLength(0);
	});

	test("a query's experiments replace the index's own", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(corpus, t => ({ rerank: rerank(tag, t, { candidates: 3 }) }));
		expect(await b.search({ ...q, experiments: {} })).toEqual(await a.search(q));
		expect(tag.calls).toHaveLength(0);
	});
});

describe("M2 reranker gate for automatic recall", () => {
	const unit = (id: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft => ({
		id,
		source: "session",
		path: `/${id.slice(2, id.indexOf("/"))}.jsonl`,
		kind: "owner",
		title: "owner",
		text,
		embed: false,
		...extra,
	});
	const filler = Array.from({ length: 20 }, (_, i) => unit(`s:f/e${String(i).padStart(2, "0")}`, `work item ${i} is ready, get going`));
	const units = [
		...filler,
		unit("s:k/e1", "Rotate the kestrel webhook token on the zephyr runner p9"),
		unit("s:k/e2", "The kestrel webhook token lives in the vault p3"),
		unit("s:k/e3", "rotate kestrel webhook token zephyr p7", { kind: "tool" }),
	];
	const query: SearchQuery = { text: "when do we rotate the kestrel webhook token on zephyr?", auto: true };

	test("replace: kept at p ≥ τ, ordered by p × origin weight", async () => {
		const tag = new TagReranker();
		const { b } = await pair(units, t => ({ rerank: rerank(tag, t, { auto: { mode: "replace", threshold: 0.3 } }) }));
		const got = await b.search(query);
		// Tool output weighs 0.6: 0.7 × 0.6 = 0.42 < 0.9 and > 0.3 × 1.
		expect(got.map(h => [h.unit.id, Number(h.score.toFixed(6))])).toEqual([
			["s:k/e1", 0.9],
			["s:k/e3", 0.42],
			["s:k/e2", 0.3],
		]);
		// Filler units share no informative term: not candidates.
		expect(tag.calls[0]?.docs.every(d => !d.includes("work item"))).toBe(true);
	});

	test("and: a unit must also pass today's absolute floor", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(units, t => ({ rerank: rerank(tag, t, { auto: { mode: "and", threshold: 0.5 } }) }));
		const floor = ids(await a.search(query));
		const got = ids(await b.search(query));
		expect(got.every(id => floor.includes(id))).toBe(true);
		expect(got).not.toContain("s:k/e2");
	});

	test("all below τ: the bundle is empty", async () => {
		const { b } = await pair(units, t => ({ rerank: rerank(new TagReranker(), t, { auto: { mode: "replace", threshold: 0.95 } }) }));
		expect(await b.search(query)).toEqual([]);
	});

	test("a successor reached on several paths passes the floor when any path does and keeps every path", () => {
		const row = (rowid: number) => ({ rowid });
		const merged = mergeGateEntries([
			{ row: row(7), floor: false, via: new Set(["link"]) },
			{ row: row(3), floor: false, via: new Set(["keyword"]) },
			{ row: row(7), floor: true, via: new Set(["vector"]) },
		]);
		expect(merged.map(e => [e.row.rowid, e.floor, [...e.via].sort()])).toEqual([
			[7, true, ["link", "vector"]],
			[3, false, ["keyword"]],
		]);
	});

	test("a superseded memory is scored as its current successor", async () => {
		const tag = new TagReranker();
		const mem = [
			note("old", "Kestrel webhook token rotates monthly on zephyr", { kind: "memory", state: "superseded", links: [["superseded-by", "[[new]]"]] }),
			note("new", "Rotation policy changed p6", { kind: "memory", state: "active" }),
		];
		const { b } = await pair([...filler, ...mem], t => ({ rerank: rerank(tag, t, { auto: { mode: "replace", threshold: 0.5 } }) }));
		const got = await b.search(query);
		expect(ids(got)).toEqual(["l:new.md"]);
		expect(got[0]?.score).toBeCloseTo(0.6, 10);
		expect(tag.calls[0]?.docs).toEqual(["new\nRotation policy changed p6"]);
	});
});

describe("reranker runtimes", () => {
	const script = (body: string): string[] => {
		const file = path.join(tempDir("rerank-worker"), "w.ts");
		fs.writeFileSync(file, body);
		return [process.execPath, file];
	};
	/** A worker scoring each document by its length / 100; exits after `idle` ms without a request. */
	const lengthWorker = (idle: number) =>
		script(`
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
let t = setTimeout(() => process.exit(0), ${idle});
let buf = "";
for await (const c of Bun.stdin.stream()) {
	buf += new TextDecoder().decode(c);
	let nl;
	while ((nl = buf.indexOf("\\n")) >= 0) {
		const r = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
		clearTimeout(t);
		process.stdout.write(JSON.stringify(r.docs[0] === "boom" ? { id: r.id, error: "bad input" } : { id: r.id, scores: r.docs.map(d => d.length / 100) }) + "\\n");
		t = setTimeout(() => process.exit(0), ${idle});
	}
}`);

	test("a worker answers in order, reports errors, and is started again after it exits when idle", async () => {
		const w = new WorkerReranker({ cmd: lengthWorker(150), name: "len" });
		try {
			expect(await w.score("q", ["ab", "abcd"])).toEqual([0.02, 0.04]);
			expect(await Promise.all([w.score("q", ["a"]), w.score("q", ["abc"])])).toEqual([[0.01], [0.03]]);
			await expect(w.score("q", ["boom"])).rejects.toThrow("bad input");
			expect(w.starts).toBe(1);
			await w.exited;
			expect(await w.score("q", ["abcde"])).toEqual([0.05]);
			expect(w.starts).toBe(2);
		} finally {
			await w.close();
		}
	});

	test("a worker that cannot start rejects; the fallback chain uses the next reranker", async () => {
		const broken = new WorkerReranker({ cmd: script("process.exit(3);"), name: "broken" });
		const chain = new FallbackReranker([broken, new TagReranker()]);
		expect(await chain.score("q", ["x p4"])).toEqual([0.4]);
		expect(chain.last).toBe(1);
		// The failed worker is not started again for every query.
		expect(await chain.score("q", ["y p2"])).toEqual([0.2]);
		expect(broken.starts).toBe(1);
		await broken.close();
	});

	// The real model is private research data; this check runs where it is present.
	const modelDir = process.env.HSR_RERANK_MODEL_DIR;
	test.skipIf(!modelDir || !fs.existsSync(path.join(modelDir ?? "", "onnx", "model.onnx")))("hs-rerank-1 ONNX scores are probabilities with one sigmoid", async () => {
		const rr = new OnnxReranker({ modelDir: modelDir as string, threads: 2 });
		try {
			const [hit, miss] = await rr.score("What degree did I graduate with?", [
				"Owner\nI graduated with a degree in Business Administration in 2019.",
				"Owner\nFriday lunch is pizza at the usual place.",
			]);
			expect(hit).toBeGreaterThan(0.5);
			expect(miss).toBeLessThan(0.1);
		} finally {
			await rr.close();
		}
	});
});
