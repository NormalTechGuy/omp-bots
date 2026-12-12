import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex, type IndexRerank, type SearchSource } from "../../src/brain/index";
import { missingModelFiles, WorkerReranker } from "../../src/brain/rerank";
import { ContextService } from "../../src/brain/service";
import { brainSettings } from "../../src/core/config";
import { DEFAULT_RERANK, type RerankEvent, type Reranker, type SearchQuery, type Unit, type UnitDraft } from "../../src/core/types";
import { ConceptEmbedder, DirLibrary, removeTempDirs, tempDir } from "./brain-fixtures";

const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

function note(id: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft {
	return { id: `l:${id}.md`, source: "library", path: `${id}.md`, kind: "note", title: id, text, embed: true, ...extra };
}

/** Scores a document by the first "pN" token in it (p7 → 0.7); 0.01 otherwise. Records every call. */
class TagReranker implements Reranker {
	readonly model = "tag";
	warm?: boolean;
	/** Real delay on purpose: scoreOrFallback races the answer against its own real timeout. */
	delayMs = 0;
	calls: { query: string; docs: string[] }[] = [];
	async score(query: string, docs: string[]): Promise<number[]> {
		this.calls.push({ query, docs });
		if (this.delayMs) await Bun.sleep(this.delayMs);
		return docs.map(d => {
			const m = /\bp(\d)\b/.exec(d);
			return m ? Number(m[1]) / 10 : 0.01;
		});
	}
	async close(): Promise<void> {}
}

const failing: Reranker = { model: "down", score: () => Promise.reject(new Error("model failed to load")), close: async () => {} };
const hanging: Reranker = { model: "slow", score: () => new Promise(() => {}), close: async () => {} };

const corpus: UnitDraft[] = [
	note("a", "Deploy pipeline release checklist p2"),
	note("b", "Release the deploy to staging p9"),
	note("c", "The release pipeline ships nightly p5"),
	note("d", "Deploy notes for the cluster migration"),
	note("e", "Release dates and the deploy calendar", { links: [["links-to", "[[f]]"]] }),
	note("f", "Friday lunch is pizza p8"),
];
const texts = new Map(corpus.map(u => [u.id, u.text]));
/** What ContextService supplies: the unit's title and text. */
const source: SearchSource = { rerankDocs: async (units: Unit[]) => units.map(u => `${u.title}\n${texts.get(u.id) ?? ""}`) };

/** A production index (no reranker) and one with `rr`, over the same units. */
async function pair(units: UnitDraft[], rr: Omit<IndexRerank, "timeoutMs" | "coldTimeoutMs"> & Partial<IndexRerank>): Promise<{ a: BrainIndex; b: BrainIndex }> {
	const dir = tempDir("brain-rerank");
	const a = new BrainIndex({ dbPath: path.join(dir, "a.sqlite"), embedder: new ConceptEmbedder() });
	const b = new BrainIndex({ dbPath: path.join(dir, "b.sqlite"), embedder: new ConceptEmbedder(), rerank: { timeoutMs: 2000, coldTimeoutMs: 6000, ...rr } });
	open.push(a, b);
	for (const i of [a, b]) {
		await i.upsert(units);
		await i.embedded();
	}
	return { a, b };
}

const p = (id: string): number => Number(/\bp(\d)\b/.exec(texts.get(id) ?? "")?.[1] ?? 0.1) / 10;

describe("reranked manual search", () => {
	const q: SearchQuery = { text: "deploy release pipeline", limit: 3 };

	test("the head is ordered by probability with score 1 + p; the tail keeps its fused score and order", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(corpus, { reranker: tag, candidates: 3 });
		const base = await a.search({ ...q, limit: 10, expand: false });
		const got = await b.search({ ...q, limit: 10, expand: false }, source);
		expect(tag.calls).toHaveLength(1);
		expect(tag.calls[0]?.query).toBe(q.text);
		const expected = base
			.slice(0, 3)
			.map(h => ({ id: h.unit.id, score: 1 + p(h.unit.id) }))
			.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
		expect(got.slice(0, 3).map(h => ({ id: h.unit.id, score: h.score }))).toEqual(expected);
		expect(got.slice(3)).toEqual(base.slice(3));
		expect(got.slice(3).every(h => h.score < 1)).toBe(true);
	});

	test("links are followed from the reranked top, damped 0.5", async () => {
		const { b } = await pair(corpus, { reranker: new TagReranker(), candidates: 5 });
		const got = await b.search({ text: "dates calendar", limit: 3 }, source);
		const e = got.find(h => h.unit.id === "l:e.md");
		const f = got.find(h => h.unit.id === "l:f.md");
		expect(e?.score).toBeGreaterThan(1);
		// f (no query term) is reached over e's link only, at half of e's reranked score.
		expect(f?.via).toContain("link");
		expect(f?.score).toBeCloseTo((e?.score ?? 0) * 0.5, 10);
	});

	test("automatic recall and a search without a document source never call the reranker", async () => {
		const tag = new TagReranker();
		const { a, b } = await pair(corpus, { reranker: tag, candidates: 20 });
		for (const query of [{ ...q, auto: true }, { text: "release", auto: true }]) expect(await b.search(query, source)).toEqual(await a.search(query));
		expect(await b.search(q)).toEqual(await a.search(q));
		expect(tag.calls).toHaveLength(0);
	});

	for (const [name, reranker, timeoutMs] of [
		["fails", failing, 2000],
		["times out", hanging, 30],
	] as const) {
		test(`when the reranker ${name}, results equal the search without it exactly`, async () => {
			const events: RerankEvent[] = [];
			const { a, b } = await pair(corpus, { reranker, candidates: 20, timeoutMs, onEvent: e => events.push(e) });
			for (const query of [q, { text: "release", limit: 12 }, { text: "deploy cluster", limit: 5, expand: false }]) {
				expect(await b.search(query, source)).toEqual(await a.search(query));
			}
			expect(events).toHaveLength(3);
			expect(events.every(e => e.fallback === (name === "fails" ? "error" : "timeout") && !e.cold)).toBe(true);
		});
	}

	test("a call that has to start the model waits for the cold timeout; a warm one only for the short one", async () => {
		const tag = new TagReranker();
		tag.delayMs = 80;
		const events: RerankEvent[] = [];
		const { a, b } = await pair(corpus, { reranker: tag, candidates: 3, timeoutMs: 20, coldTimeoutMs: 2000, onEvent: e => events.push(e) });
		tag.warm = false;
		expect((await b.search(q, source))[0]?.score).toBeGreaterThan(1);
		tag.warm = true;
		expect(await b.search(q, source)).toEqual(await a.search(q));
		expect(events.map(e => [e.cold, e.fallback])).toEqual([
			[true, undefined],
			[false, "timeout"],
		]);
	});

	test("ContextService gives the reranker each unit's title and the source text around the query terms", async () => {
		const root = tempDir("rerank-service");
		const lib = new DirLibrary(path.join(root, "Agents"));
		lib.write("PM/Notes/rollout.md", null, `${"Filler about other things. ".repeat(120)}The canary rollout needs two approvals p7.`);
		lib.write("PM/Notes/lunch.md", null, "Lunch on Friday.");
		const tag = new TagReranker();
		const index = new BrainIndex({ dbPath: path.join(root, "i.sqlite"), embedder: null, rerank: { reranker: tag, candidates: 20, timeoutMs: 2000, coldTimeoutMs: 6000 } });
		open.push(index);
		const service = new ContextService({ index, lib, agentFolder: "PM", sessionsDirs: [], projects: {} });
		await service.reconcile();
		const items = await service.search({ text: "canary rollout approvals" });
		expect(items[0]?.ref).toBe("l:PM/Notes/rollout.md");
		const doc = tag.calls[0]?.docs[0] ?? "";
		expect(doc.startsWith("rollout\n")).toBe(true);
		expect(doc).toContain("canary rollout needs two approvals p7");
		expect(doc.length).toBeLessThan(1600);
		await service.search({ text: "canary rollout", auto: true });
		expect(tag.calls).toHaveLength(1);
	});
});

describe("settings", () => {
	const env = { HOME: "/home/u", XDG_DATA_HOME: "/data" };
	test("both features are off unless the agent turns them on", () => {
		expect(brainSettings(undefined, env)).toMatchObject({ rerank: false, temporal: false });
		expect(brainSettings({ rerank: false, temporal: false }, env)).toMatchObject({ rerank: false, temporal: false });
	});
	test("rerank: true takes the defaults and the installed model; an object changes some of them", () => {
		expect(brainSettings({ rerank: true, temporal: true }, env)).toMatchObject({
			temporal: true,
			rerank: { ...DEFAULT_RERANK, modelDir: "/data/omp-bots/models/hs-rerank-1" },
		});
		expect(brainSettings({ rerank: { candidates: 30, modelDir: "~/m" } }, env).rerank).toEqual({ ...DEFAULT_RERANK, candidates: 30, modelDir: "/home/u/m" });
	});
	test("a model directory without the model files is reported", () => {
		const dir = tempDir("rerank-model");
		expect(missingModelFiles(dir)).toEqual(["onnx/model.onnx", "tokenizer.json", "config.json"]);
	});
});

describe("worker process", () => {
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

	test("starts on the first call, answers in order, reports errors, and starts again after an idle exit", async () => {
		const w = new WorkerReranker({ cmd: lengthWorker(150), model: "len" });
		try {
			expect(w.warm).toBe(false);
			expect(w.starts).toBe(0);
			expect(await w.score("q", ["ab", "abcd"])).toEqual([0.02, 0.04]);
			expect(w.warm).toBe(true);
			expect(await Promise.all([w.score("q", ["a"]), w.score("q", ["abc"])])).toEqual([[0.01], [0.03]]);
			await expect(w.score("q", ["boom"])).rejects.toThrow("bad input");
			expect(w.starts).toBe(1);
			await w.exited;
			expect(w.warm).toBe(false);
			expect(await w.score("q", ["abcde"])).toEqual([0.05]);
			expect(w.starts).toBe(2);
		} finally {
			await w.close();
		}
	});

	test("a worker that cannot start is not started again until the back-off has passed", async () => {
		let now = 1_000_000;
		const w = new WorkerReranker({ cmd: script("process.exit(3);"), model: "broken", retryMs: 60_000, now: () => now });
		await expect(w.score("q", ["x"])).rejects.toThrow("exited (3)");
		await expect(w.score("q", ["x"])).rejects.toThrow("unavailable");
		expect(w.starts).toBe(1);
		now += 60_000;
		await expect(w.score("q", ["x"])).rejects.toThrow("exited (3)");
		expect(w.starts).toBe(2);
		await w.close();
	});

	test("close stops a running worker", async () => {
		const w = new WorkerReranker({ cmd: lengthWorker(60_000), model: "len" });
		await w.score("q", ["a"]);
		const exited = w.exited;
		await w.close();
		expect(await exited).not.toBe(0);
		expect(w.warm).toBe(false);
	});

	// The model is not part of the repository; this check runs where install.sh --reranker put it.
	const modelDir = process.env.OMP_BOTS_RERANK_MODEL_DIR ?? path.join(process.env.HOME ?? "", ".local/share/omp-bots/models/hs-rerank-1");
	test.skipIf(missingModelFiles(modelDir).length > 0)("the real worker scores hs-rerank-1 probabilities with one sigmoid", async () => {
		const worker = path.join(import.meta.dir, "../../src/brain/rerank-worker.ts");
		const w = new WorkerReranker({ cmd: [process.execPath, worker, "--model-dir", modelDir, "--threads", "2"], model: "hs-rerank-1" });
		try {
			const [hit, miss] = await w.score("What degree did I graduate with?", [
				"Owner\nI graduated with a degree in Business Administration in 2019.",
				"Owner\nFriday lunch is pizza at the usual place.",
			]);
			expect(hit).toBeGreaterThan(0.5);
			expect(miss).toBeLessThan(0.1);
		} finally {
			await w.close();
		}
	}, 30_000);
});
