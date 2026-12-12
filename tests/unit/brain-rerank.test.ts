import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex, type IndexRerank, type SearchSource } from "../../src/brain/index";
import { modelProblems, RerankTimeout, scoreOrFallback, VERIFIED_MARK, WorkerReranker } from "../../src/brain/rerank";
import { ContextService } from "../../src/brain/service";
import { brainProblems, brainSettings, ConfigError, parseConfig, resolveIdentity } from "../../src/core/config";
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

	test("documents that cannot be read leave the results as they are, traced as a fallback", async () => {
		const tag = new TagReranker();
		const events: RerankEvent[] = [];
		const { a, b } = await pair(corpus, { reranker: tag, candidates: 20, onEvent: e => events.push(e) });
		const unreadable: SearchSource = { rerankDocs: () => Promise.reject(new Error("EACCES: permission denied, open 'PM/Notes/x.md'")) };
		expect(await b.search({ ...q, limit: 1 }, unreadable)).toEqual(await a.search({ ...q, limit: 1 }));
		expect(tag.calls).toHaveLength(0);
		expect(events).toEqual([{ scored: 0, ms: expect.any(Number), cold: false, fallback: "error", error: "documents: EACCES: permission denied, open 'PM/Notes/x.md'" }]);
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
	test("only true (or a settings object) turns an option on; other values and bad limits are reported by name", () => {
		expect(brainProblems({ temporal: true, rerank: { candidates: 30, idleMinutes: 0.5 } })).toEqual([]);
		expect(brainProblems({ temporal: false, rerank: false })).toEqual([]);
		expect(brainProblems(undefined)).toEqual([]);
		const refused: [unknown, string][] = [
			[{ temporal: "false" }, 'brain.temporal must be true or false, not "false"'],
			[{ rerank: "true" }, 'brain.rerank must be true, false or an object of settings, not "true"'],
			[{ rerank: null }, "brain.rerank must be true, false or an object of settings, not null"],
			[{ rerank: 1 }, "brain.rerank must be true, false or an object of settings, not 1"],
			[{ rerank: { candidates: 0 } }, "brain.rerank.candidates must be a whole number from 1 to 100, not 0"],
			[{ rerank: { timeoutMs: 2.5 } }, "brain.rerank.timeoutMs must be a whole number from 100 to 60000, not 2.5"],
			[{ rerank: { maxTokens: "512" } }, 'brain.rerank.maxTokens must be a whole number from 16 to 8192, not "512"'],
			[{ rerank: { modelDir: "" } }, "brain.rerank.modelDir must be a directory path"],
			[{ rerank: { candidate: 20 } }, 'brain.rerank has an unknown setting "candidate"'],
			[{ rerank: { constructor: 2 } }, 'brain.rerank has an unknown setting "constructor"'],
			[{ rerank: { "a\tb": 1 } }, 'brain.rerank has an unknown setting "a\\tb"'],
			["on", 'brain must be an object, not "on"'],
		];
		for (const [brain, message] of refused) expect(brainProblems(brain).join("\n")).toContain(message);
	});
	test("one agent's invalid search options turn omp-bots off for that agent only", () => {
		for (const brain of [{ temporal: "false" }, { rerank: { maxTokens: 3 } }, { rerank: null }]) {
			const config = parseConfig(JSON.stringify({ agents: { good: { name: "Good" }, bad: { name: "Bad", brain } } }));
			const resolve = (agent: string) => resolveIdentity({ config, cwd: "/demo", env: { HOME: "/demo", OMP_BOTS_AGENT: agent } });
			expect(resolve("good")?.agentId).toBe("good");
			expect(() => resolve("bad")).toThrow(ConfigError);
			expect(() => resolve("bad")).toThrow('agent "bad": brain.');
		}
	});
	test("scripts/check-config.ts lists each bad agent's problems, and only those", () => {
		const file = path.join(tempDir("check-config"), "config.json");
		fs.writeFileSync(file, JSON.stringify({ agents: { good: { name: "Good", brain: { temporal: true } }, bad: { name: "Bad", brain: { rerank: { maxTokens: 3 } } } } }));
		const run = (...args: string[]) => Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../../scripts/check-config.ts"), file, ...args], { stdout: "pipe" });
		const all = run();
		expect(all.exitCode).toBe(0);
		expect(all.stdout.toString()).toBe("bad\tbrain.rerank.maxTokens must be a whole number from 16 to 8192, not 3\n");
		expect(run("--agent", "good").stdout.toString()).toBe("");
	});
	test("the model can be used only with every file, and the managed one only once verified", () => {
		const dir = tempDir("rerank-model");
		expect(modelProblems(dir, false)).toEqual(["onnx/model.onnx is missing", "tokenizer.json is missing", "config.json is missing"]);
		fs.mkdirSync(path.join(dir, "onnx"));
		for (const f of ["onnx/model.onnx", "config.json"]) fs.writeFileSync(path.join(dir, f), "x");
		expect(modelProblems(dir, false)).toEqual(["tokenizer.json is missing"]);
		fs.writeFileSync(path.join(dir, "tokenizer.json"), "x");
		expect(modelProblems(dir, false)).toEqual([]);
		expect(modelProblems(dir, true)).toEqual(["the download was not verified (rerun install.sh --reranker)"]);
		fs.writeFileSync(path.join(dir, VERIFIED_MARK), "x");
		expect(modelProblems(dir, true)).toEqual([]);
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

	test("an executable that cannot be spawned fails once, then rests for the back-off", async () => {
		const w = new WorkerReranker({ cmd: ["/nonexistent/omp-bots-test-binary"], model: "none" });
		await expect(w.score("q", ["x"])).rejects.toThrow("could not be started");
		await expect(w.score("q", ["x"])).rejects.toThrow("unavailable");
		expect(w.starts).toBe(0);
	});

	/** The reviewer's stalling worker: ready, then never answers. */
	const stalling = () => [process.execPath, "-e", "console.log(JSON.stringify({ready:true}));setInterval(()=>{},1000)"];

	test("a ready worker that stalls is stopped at the caller's deadline; every waiting call fails; it rests, then starts again", async () => {
		let now = 1_000_000;
		const w = new WorkerReranker({ cmd: stalling(), model: "stall", retryMs: 60_000, now: () => now });
		// Two calls wait on one stalled worker (it is ready well within the 1 s deadline, then never answers).
		const calls = [w.score("q", ["a"], 1_000), w.score("q", ["b"], 1_000)];
		const pid = w.pid;
		const exited = w.exited;
		expect(pid).toBeNumber();
		const settled = await Promise.allSettled(calls);
		expect(settled.map(s => s.status === "rejected" && s.reason instanceof RerankTimeout)).toEqual([true, true]);
		expect(w.pid).toBeUndefined();
		await exited; // the stalled process was killed and has exited
		expect(w.starts).toBe(1);
		await expect(w.score("q", ["x"], 1_000)).rejects.toThrow("unavailable");
		expect(w.starts).toBe(1);
		now += 60_000;
		await expect(w.score("q", ["c"], 1_000)).rejects.toBeInstanceOf(RerankTimeout);
		expect(w.starts).toBe(2);
		await w.close();
	});

	test("through scoreOrFallback: one timeout stops the worker, the next calls fall back at once without a new start", async () => {
		const w = new WorkerReranker({ cmd: stalling(), model: "stall" });
		const events: RerankEvent[] = [];
		const rr = { reranker: w, timeoutMs: 35, coldTimeoutMs: 1_500, onEvent: (e: RerankEvent) => events.push(e) };
		for (let i = 0; i < 3; i++) expect(await scoreOrFallback(rr, "q", async () => ["d"])).toBeUndefined();
		expect(events.map(e => [e.cold, e.fallback])).toEqual([
			[true, "timeout"],
			[true, "error"],
			[true, "error"],
		]);
		expect(events[1]?.error).toContain("unavailable");
		expect(w.starts).toBe(1);
		expect(w.pid).toBeUndefined();
		await w.close();
	});

	test("a stalled worker that ignores SIGTERM is killed after the grace period", async () => {
		const stubborn = [process.execPath, "-e", 'process.on("SIGTERM",()=>{});console.log(JSON.stringify({ready:true}));setInterval(()=>{},1000)'];
		const w = new WorkerReranker({ cmd: stubborn, model: "stubborn" });
		const call = w.score("q", ["a"], 1_000);
		const exited = w.exited;
		await expect(call).rejects.toBeInstanceOf(RerankTimeout);
		const t0 = performance.now();
		await exited;
		expect(performance.now() - t0).toBeLessThan(2_000);
		await w.close();
	});

	test("a reranker that throws synchronously falls back like any other failure", async () => {
		const events: RerankEvent[] = [];
		const throwing: Reranker = {
			model: "sync",
			score: () => {
				throw new Error("sync failure");
			},
			close: async () => {},
		};
		expect(await scoreOrFallback({ reranker: throwing, timeoutMs: 100, coldTimeoutMs: 100, onEvent: e => events.push(e) }, "q", async () => ["d"])).toBeUndefined();
		expect(events.map(e => [e.fallback, e.error])).toEqual([["error", "sync failure"]]);
	});

	test("a worker still loading at the deadline is stopped before any request is sent to it", async () => {
		const file = path.join(tempDir("rerank-worker"), "requests.log");
		const slow = script(`
import * as fs from "node:fs";
setTimeout(() => process.stdout.write(JSON.stringify({ ready: true }) + "\\n"), 5000);
for await (const c of Bun.stdin.stream()) fs.appendFileSync(${JSON.stringify(file)}, new TextDecoder().decode(c));`);
		const w = new WorkerReranker({ cmd: slow, model: "slow" });
		await expect(w.score("q", ["x"], 150)).rejects.toBeInstanceOf(RerankTimeout);
		expect(w.pid).toBeUndefined();
		expect(fs.existsSync(file)).toBe(false);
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
	const worker = path.join(import.meta.dir, "../../src/brain/rerank-worker.ts");
	const withModel = test.skipIf(modelProblems(modelDir, false).length > 0);
	withModel("the real worker scores hs-rerank-1 probabilities with one sigmoid", async () => {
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

	withModel("the real worker drops a request whose deadline has passed and exits at once when its parent goes away mid-work", async () => {
		const child = Bun.spawn([process.execPath, worker, "--model-dir", modelDir, "--threads", "2"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const lines: string[] = [];
		const reading = (async () => {
			const dec = new TextDecoder();
			for await (const chunk of child.stdout) lines.push(...dec.decode(chunk).split("\n").filter(Boolean));
		})();
		while (!lines.length) await Bun.sleep(50); // real wait on purpose: the model load of a real process
		child.stdin.write(`${JSON.stringify({ id: 1, query: "q", docs: ["d"], deadline: Date.now() - 1 })}\n`);
		child.stdin.flush();
		while (lines.length < 2) await Bun.sleep(20);
		expect(JSON.parse(lines[1] as string)).toEqual({ id: 1, error: "deadline passed before scoring" });
		// A long request, then the parent's end of stdin closes before it is answered.
		const docs = Array.from({ length: 40 }, (_, i) => `Doc ${i}\n${"words about deploys and releases ".repeat(60)}`);
		child.stdin.write(`${JSON.stringify({ id: 2, query: "deploy", docs })}\n`);
		child.stdin.flush();
		const t0 = performance.now();
		child.stdin.end();
		expect(await child.exited).toBe(0);
		expect(performance.now() - t0).toBeLessThan(1_000);
		await reading;
		expect(lines).toHaveLength(2);
	}, 30_000);
});
