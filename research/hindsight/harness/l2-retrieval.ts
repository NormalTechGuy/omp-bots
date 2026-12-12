#!/usr/bin/env bun
/**
 * Lean step L2 (design Delta 4): local retrieval comparison, no model calls.
 *
 * Every arm of one run shares one index per history (production BrainIndex fed
 * by `ProductionArm`, paired caps, graph tables maintained), and each query
 * carries the arm's own experiment group (`SearchQuery.experiments`, which
 * replaces the index's own; `{}` = production, as the experiment tests show).
 * Arm C7 (design §6) gets its own index, ingested through `ShuffledTimeArm`
 * (scoring times shuffled, shown dates true). Queries run through the
 * runner's `answerQuery` (resolver with the dataset's not-applicable
 * authority setup, renderer, overfetch), exactly as for a single-arm run.
 *
 *   bun research/hindsight/harness/l2-retrieval.ts --dataset lme|stime --split dev|test|heldout
 *       --arms <arms.json> --label L [--shard i/n] [--questions K] [--latency] [--only tl,tl…]
 *     → P/batchL/L2/runs/<label>/shard-<i>.jsonl (one record per query × arm × mode) + manifest-<i>.json
 *
 * arms.json: [{ id, rerank?: { model: "hs"|"minilm", candidates, datePrefix, maxTokens?, auto?: { mode, threshold } },
 *               temporal?: TemporalExperiment, graph?: { ent, adj, sem, typed, seedMinCos }, c7?: true }]
 *
 * Test splits are refused until P/batchL/L2/params.json and its sha256 file exist (frozen on dev).
 * Reranker scores are memoised per history by (model, query, document): the
 * model is deterministic, so repeated pairs (overfetch rounds, arms sharing
 * a head) are scored once. `--latency` runs one arm per process without the
 * memo, times one search per query (overfetch round 0, what production runs)
 * and reports the process's peak RSS.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { OnnxReranker } from "../../../src/brain/rerank";
import type { BrainExperiments, Embedder, GraphExperiment, RerankEvent, RerankExperiment, Reranker, SearchQuery, TemporalExperiment, Unit } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { ARM as LME_ARM, type D1Item, type D1Query } from "../datasets/lme.common";
import { CachedEmbedder as LmeCache } from "../datasets/lme.embed-cache";
import { CachedEmbedder as DiskCache } from "../datasets/pm.embedcache";
import { loadFixtures } from "../fixtures/load";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { draftOf, ProductionArm } from "./arm-a";
import { type Permutation, ShuffledTimeArm, shufflePermutation } from "./c7-shuffle";
import { codeState } from "./manifest";
import { Replay, TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import type { Candidate, HistoryItem, MemoryArm, RecallMode, RecallQuery } from "./types";

export interface ArmDef {
	id: string;
	/** `maxTokens`: pair token cap (default 8,192 for hs-rerank-1, 512 for MiniLM). */
	rerank?: { model: "hs" | "minilm"; candidates: number; datePrefix: boolean; maxTokens?: number; auto?: { mode: "replace" | "and"; threshold: number } };
	temporal?: TemporalExperiment;
	graph?: Omit<GraphExperiment, "position">;
	c7?: boolean;
	/** Production search exactly (no experiment group, no view); only in a run without graph arms (identity check of the shared-index views). */
	plain?: boolean;
}

export interface L2Record {
	tl: string;
	queryId: string;
	arm: string;
	mode: RecallMode;
	refs: string[];
	bytes: number;
	rounds: number;
	candidates: number;
	candidatesMs: number;
	/** --latency: one search (overfetch round 0), ms. */
	searchMs?: number;
	rerankCalls: number;
	fallbacks: number;
	error?: string;
}

const CAPS = { tool: 2000, custom: 6000 };
const LME_AUTHORITY = { notApplicable: "LongMemEval: session turns only; no memory notes, owner decisions, inferred items, project docs or library versions" };
const STIME_AUTHORITY = { notApplicable: "S-time timelines hold only owner session messages: no owner memory notes for the overlay and no inferred items for the conflict check" };
const C7_SEED = "20261212";
/** Scoring runs never let a slow reranker fall back to A (fallbacks are counted and must be 0). */
const SCORING_TIMEOUT_MS = 120_000;
const MODEL_DIRS = { hs: "hs-rerank-1", minilm: "ms-marco-MiniLM-L6-v2" } as const;
const MAX_TOKENS = { hs: 8192, minilm: 512 } as const;

function arg(name: string, def?: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : def;
	if (v === undefined) throw new Error(`--${name} is required`);
	return v;
}

const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

/** Scores each (query, document) pair once per history. */
class MemoReranker implements Reranker {
	readonly model: string;
	readonly #inner: Reranker;
	#memo = new Map<string, number>();
	constructor(inner: Reranker) {
		this.#inner = inner;
		this.model = inner.model;
	}
	clear(): void {
		this.#memo = new Map();
	}
	async score(query: string, docs: string[]): Promise<number[]> {
		const keys = docs.map(d => `${query}\u0000${d}`);
		const missing = [...new Set(keys.filter(k => !this.#memo.has(k)))];
		if (missing.length) {
			const scores = await this.#inner.score(
				query,
				missing.map(k => k.slice(query.length + 1)),
			);
			missing.forEach((k, i) => this.#memo.set(k, scores[i] as number));
		}
		return keys.map(k => this.#memo.get(k) as number);
	}
}

/**
 * One arm as a view over a shared ProductionArm: every search the arm makes
 * carries the arm's experiment group and the query's time.
 */
function armView(id: string, inner: MemoryArm, prod: ProductionArm, ex: BrainExperiments, onSearch?: (ms: number) => void): MemoryArm {
	return {
		id,
		config: { experiments: id },
		ingest: () => Promise.reject(new Error("view arms do not ingest")),
		settle: () => inner.settle(),
		snapshot: () => Promise.reject(new Error("no snapshots")),
		restore: () => Promise.reject(new Error("no snapshots")),
		close: async () => {},
		async candidates(q: RecallQuery, round: number): Promise<Candidate[]> {
			const idx = prod.index as unknown as { search(sq: SearchQuery): Promise<unknown> };
			const orig = idx.search;
			idx.search = async (sq: SearchQuery) => {
				const t = performance.now();
				const r = await orig.call(idx, { ...sq, now: q.now, experiments: ex });
				onSearch?.(performance.now() - t);
				return r;
			};
			try {
				return await inner.candidates(q, round);
			} finally {
				delete (idx as { search?: unknown }).search;
			}
		},
	};
}

interface Timeline {
	tl: string;
	datasetId: string;
	items: HistoryItem[];
	/** Queries in the order they are asked (S-time: by `now`). */
	queries: RecallQuery[];
	perm?: Permutation;
}

function lmeTimelines(split: string, limit: number): Timeline[] {
	const splits = JSON.parse(fs.readFileSync(assertPrivate(`${LME_ARM}/splits.json`), "utf8")) as Record<string, string[]>;
	const toks = [...(splits[split] ?? [])].sort().slice(0, limit);
	if (!toks.length) throw new Error(`no LME split ${split}`);
	const queries = new Map(jsonl<D1Query>(`${LME_ARM}/queries.jsonl`).map(q => [q.queryId, q]));
	return toks.map(tok => {
		const q = queries.get(tok) as D1Query;
		return {
			tl: tok,
			datasetId: "d1-lme",
			items: jsonl<D1Item>(`${LME_ARM}/haystacks/${tok}.jsonl`),
			queries: [{ queryId: tok, text: q.text, project: q.project, now: q.now, history: q.history, historyAsOf: q.historyAsOf, mode: "manual", budgetBytes: 12_000, limit: 12 }],
		};
	});
}

function stimeTimelines(split: string, limit: number): Timeline[] {
	return loadFixtures("s-time", split as never)
		.slice(0, limit)
		.map(c => {
			if (c.timeline.items.some(i => i.kind !== "owner" || i.memory)) throw new Error(`stime: ${c.caseId} holds items other than owner messages; the authority setup must apply`);
			return {
				tl: c.caseId,
				datasetId: c.timeline.datasetId,
				items: c.timeline.items,
				queries: [...c.queries].sort((x, y) => Date.parse(x.query.now) - Date.parse(y.query.now) || x.query.queryId.localeCompare(y.query.queryId)).map(fq => fq.query),
			};
		});
}

function checkFrozen(split: string): void {
	if (split === "dev") return;
	const params = privatePath("batchL", "L2", "params.json");
	const sum = privatePath("batchL", "L2", "params.json.sha256");
	if (!fs.existsSync(params) || !fs.existsSync(sum)) throw new Error(`split ${split} only after params.json is frozen on dev (P/batchL/L2/params.json + .sha256)`);
	const want = fs.readFileSync(sum, "utf8").trim().split(/\s+/)[0];
	const got = new Bun.CryptoHasher("sha256").update(fs.readFileSync(params)).digest("hex");
	if (want !== got) throw new Error(`params.json changed after its freeze (sha256 ${got} ≠ ${want})`);
}

function rssMb(): { rss: number; hwm: number } {
	const s = fs.readFileSync("/proc/self/status", "utf8");
	const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)?.[1] ?? 0);
	return { rss: Math.round(kb("VmRSS") / 1024), hwm: Math.round(kb("VmHWM") / 1024) };
}

async function main(): Promise<void> {
	const dataset = arg("dataset");
	const split = arg("split");
	const label = arg("label");
	const [shard, shards] = arg("shard", "0/1").split("/").map(Number) as [number, number];
	const limit = Number(arg("questions", "100000"));
	const latency = process.argv.includes("--latency");
	const arms = JSON.parse(fs.readFileSync(assertPrivate(arg("arms")), "utf8")) as ArmDef[];
	if (latency && arms.length !== 1) throw new Error("--latency runs one arm per process");
	if (arms.filter(a => a.c7).length > 1) throw new Error("at most one C7 arm per run");
	checkFrozen(split);
	const out = ensurePrivateDir(privatePath("batchL", "L2", "runs", label));
	const recFile = path.join(out, `shard-${shard}.jsonl`);
	fs.rmSync(recFile, { force: true });
	const startedAt = new Date().toISOString();
	const load0 = os.loadavg();
	const base = rssMb();

	const all = dataset === "lme" ? lmeTimelines(split, limit) : stimeTimelines(split, limit);
	const only = process.argv.includes("--only") ? new Set(arg("only").split(",")) : undefined;
	const timelines = all.filter((t, i) => i % shards === shard && (!only || only.has(t.tl)));
	let perms: Record<string, Record<string, string>> | undefined;
	if (dataset === "lme" && arms.some(a => a.c7)) perms = (JSON.parse(fs.readFileSync(privatePath("batch2", "2b", "c7", "permutation.json"), "utf8")) as { seed: string; permutation: Permutation }).permutation;

	// Embedders: D1 = the frozen GPU-built cache (misses fail the run); S-time = omp's worker behind a disk cache.
	const lmeCache = dataset === "lme" ? new LmeCache() : undefined;
	const diskCache =
		dataset === "lme"
			? undefined
			: new DiskCache(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
	const cache = (lmeCache ?? diskCache) as Embedder;
	// The disk caches answer within the same macrotask. BrainIndex's embedding drain can then finish
	// its loop while a replay ingest enqueues the next block, before its `finally` clears `#draining`:
	// those jobs stay queued with no drain and the replay's settle fails closed (seen on 2 of 440
	// test haystacks; production's worker embedder answers asynchronously and a later upsert
	// restarts the drain). One macrotask per call keeps the drain behind the ingest burst; vectors
	// and the final index are unchanged. Null answers (misses) are recorded in the manifest.
	const embedFailures: string[] = [];
	const emb: Embedder = {
		model: cache.model,
		async embed(t, r) {
			await Bun.sleep(0);
			const v = await cache.embed(t, r);
			if (!v) embedFailures.push(`${new Date().toISOString()} null for ${t.length} ${r} text(s)`);
			return v;
		},
		close: async () => {},
	};

	// One reranker per (model, pair cap); arms keyed the same way share its memo.
	const rrKey = (r: NonNullable<ArmDef["rerank"]>) => `${r.model}:${r.maxTokens ?? MAX_TOKENS[r.model]}`;
	const rerankers = new Map<string, { onnx: OnnxReranker; memo: MemoReranker }>();
	for (const r of arms.flatMap(a => (a.rerank ? [a.rerank] : []))) {
		const key = rrKey(r);
		if (rerankers.has(key)) continue;
		const onnx = new OnnxReranker({ modelDir: privatePath("models", MODEL_DIRS[r.model]), threads: 4, batch: 4, arena: true, maxTokens: r.maxTokens ?? MAX_TOKENS[r.model] });
		await onnx.load();
		rerankers.set(key, { onnx, memo: new MemoReranker(onnx) });
	}
	const afterLoad = rssMb();
	const spec = getArm("A");
	const authority = dataset === "lme" ? LME_AUTHORITY : STIME_AUTHORITY;
	const needGraph = arms.some(a => a.graph && !a.c7);
	const c7Def = arms.find(a => a.c7);
	const work = ensurePrivateDir(path.join(out, `work-${shard}`));
	let events: RerankEvent[] = [];
	let searchMs: number[] = [];
	let n = 0;

	for (const tl of timelines) {
		for (const r of rerankers.values()) r.memo.clear();
		const live = new Map(tl.items.map(it => [it.id, it]));
		const text = (u: Unit): string | undefined => {
			const it = live.get(u.id);
			return it ? draftOf(it, u.id, u.path).text : undefined;
		};
		const exOf = (a: ArmDef): BrainExperiments => {
			const ex: BrainExperiments = {};
			if (a.rerank) {
				const rr = rerankers.get(rrKey(a.rerank)) as { onnx: OnnxReranker; memo: MemoReranker };
				const r: RerankExperiment = {
					reranker: latency ? rr.onnx : rr.memo,
					text,
					candidates: a.rerank.candidates,
					datePrefix: a.rerank.datePrefix,
					timeoutMs: SCORING_TIMEOUT_MS,
					onEvent: e => events.push(e),
				};
				if (a.rerank.auto) r.auto = { ...a.rerank.auto };
				ex.rerank = r;
			}
			if (a.temporal) ex.temporal = { ...a.temporal };
			if (a.graph) ex.graph = { ...a.graph };
			return ex;
		};
		const index = new TimelineIndex({ datasetId: tl.datasetId, items: tl.items, removals: [] });
		const dir = path.join(work, tl.tl.replaceAll("/", "_"));
		fs.rmSync(dir, { recursive: true, force: true });
		// Shared index: graph tables kept when any non-C7 arm reads them (parts are chosen per query).
		const shared = new ProductionArm({ id: "L2.shared", dir: path.join(dir, "shared"), embedder: emb, caps: CAPS, overfetch: true, ...(needGraph ? { experiments: { graph: { ent: true, adj: true, sem: true, typed: true } } } : {}) });
		const views: { def: ArmDef; arm: MemoryArm }[] = [];
		const replays: Replay[] = [new Replay(index, shared, { runDir: path.join(dir, "shared-run"), snapshotEvery: 1_000_000 })];
		const closers: MemoryArm[] = [shared];
		for (const a of arms) {
			if (a.c7) continue;
			if (a.plain) {
				if (needGraph) throw new Error("a plain arm needs a run without graph arms (the shared index would apply its graph group)");
				views.push({ def: a, arm: shared });
				continue;
			}
			views.push({ def: a, arm: armView(a.id, shared, shared, exOf(a), ms => searchMs.push(ms)) });
		}
		if (c7Def) {
			const inner = new ProductionArm({ id: "L2.c7", dir: path.join(dir, "c7"), embedder: emb, caps: CAPS, overfetch: true, ...(c7Def.graph ? { experiments: { graph: { ent: true, adj: true, sem: true, typed: true } } } : {}) });
			const perm = perms ? { [`lme-${tl.tl}`]: perms[`lme-${tl.tl}`] as Record<string, string> } : shufflePermutation(tl.items, C7_SEED);
			const shuffled = new ShuffledTimeArm(inner, tl.items, perm, C7_SEED);
			replays.push(new Replay(index, shuffled, { runDir: path.join(dir, "c7-run"), snapshotEvery: 1_000_000 }));
			closers.push(shuffled);
			views.push({ def: c7Def, arm: armView(c7Def.id, shuffled, inner, exOf(c7Def), ms => searchMs.push(ms)) });
		}
		for (const r of replays) await r.start();
		for (const q of tl.queries) {
			const cut = q.history === "complete" && q.historyAsOf ? q.historyAsOf : q.now;
			for (const r of replays) await r.advanceTo(cut);
			for (const { def, arm } of views) {
				for (const mode of ["manual", "auto"] as RecallMode[]) {
					const rq: RecallQuery = { ...q, mode, budgetBytes: mode === "auto" ? 2400 : 12_000, limit: mode === "auto" ? 8 : 12 };
					events = [];
					searchMs = [];
					let oneSearch: number | undefined;
					if (latency) {
						// Production runs one search per query: time it alone, then score the full overfetch run.
						const t = performance.now();
						await arm.candidates(rq, 0);
						oneSearch = performance.now() - t;
						events = [];
					}
					const rec = await answerQuery(arm, spec, index, rq, { authority, timeoutMs: SCORING_TIMEOUT_MS });
					const r: L2Record = {
						tl: tl.tl,
						queryId: q.queryId,
						arm: def.id,
						mode,
						refs: rec.items.map(i => i.ref),
						bytes: rec.bundleBytes,
						rounds: rec.overfetchRounds,
						candidates: rec.candidateCount,
						candidatesMs: Math.round(rec.timings.candidatesMs * 10) / 10,
						rerankCalls: events.length,
						fallbacks: events.filter(e => e.fallback).length,
					};
					if (oneSearch !== undefined) r.searchMs = Math.round(oneSearch * 100) / 100;
					if (rec.error) r.error = rec.error;
					fs.appendFileSync(recFile, `${JSON.stringify(r)}\n`, { mode: 0o600 });
				}
			}
		}
		for (const a of closers) await a.close();
		fs.rmSync(dir, { recursive: true, force: true });
		n++;
		if (n % 20 === 0) console.error(`[${label} ${shard}/${shards}] ${n}/${timelines.length} timelines`);
	}
	lmeCache?.assertComplete();
	const end = rssMb();
	const manifest = {
		label,
		dataset,
		split,
		shard,
		shards,
		latency,
		timelines: timelines.length,
		arms,
		caps: CAPS,
		authority,
		scoringTimeoutMs: SCORING_TIMEOUT_MS,
		rerankMemo: !latency,
		embedder: emb.model,
		embedCache: lmeCache ? lmeCache.stats : { hits: diskCache?.hits, misses: diskCache?.misses },
		embedFailures,
		code: codeState(),
		command: process.argv.slice(1).join(" "),
		pid: process.pid,
		startedAt,
		endedAt: new Date().toISOString(),
		loadavg: { start: load0, end: os.loadavg() },
		rssMb: { base, afterModelLoad: afterLoad, end: end.rss, peak: end.hwm },
	};
	writePrivate(path.join(out, `manifest-${shard}.json`), JSON.stringify(manifest, null, 1));
	for (const r of rerankers.values()) await r.onnx.close();
	await cache.close();
	fs.rmSync(work, { recursive: true, force: true });
	console.error(`[${label} ${shard}/${shards}] done: ${timelines.length} timelines, peak RSS ${end.hwm} MB`);
}

await main();
