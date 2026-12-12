/**
 * Package 2a, R1 fixes (Delta 2): the reranker end to end on LME dev, through
 * the runner's own query path (`answerQuery`: candidates, resolver, renderer,
 * up to OVERFETCH_ROUNDS overfetch rounds), with production's 2 s timeout and
 * real automatic-recall pools. One configuration per systemd unit; the
 * resource sampler (harness/sample.ts) records the unit's whole process tree
 * (PSS of every process, cgroup memory.peak, GPU) every 500 ms from before the
 * first query to after the reranker worker's idle exit.
 *
 *   bun research/hindsight/harness/rerank-e2e.ts --label L --runtime none|inproc|worker|gpu|gpu-hidden
 *       [--model hs|minilm] [--n 20] [--questions 60] [--idle-ms 20000] [--pause-after 30]
 *       [--arena 1] [--batch 4] [--max-tokens 512] [--threads 4]
 *     (HSR_UNIT = the unit's name, for the sampler's cgroup)
 *   → P/batch2/2a/e2e/<L>.json (summary), <L>.queries.jsonl, <L>.samples.jsonl
 *
 * Fixed, not tuned (2d chooses N, τ and mode on dev): M2 mode `replace`,
 * τ 0.5, 40 candidates; the pool sizes and the latency do not depend on τ.
 * `none` is arm A (no experiment): the paired baseline for the same queries.
 * A pause longer than the worker's idle time after question `--pause-after`
 * makes the following query meet a cold worker, as after a quiet spell.
 * Same inputs for both rerankers: identical haystacks, queries, pools, pair
 * documents and pair cap.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { FallbackReranker, OnnxReranker, WorkerReranker } from "../../../src/brain/rerank";
import type { Embedder, RerankEvent, Reranker } from "../../../src/core/types";
import { ARM, type D1Item, type D1Query } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, privateRoot, repoRoot, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import { startSampler, userCgroupDir } from "./sample";
import type { RecallQuery } from "./types";

function arg(name: string, def?: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : def;
	if (v === undefined) throw new Error(`--${name} required`);
	return v;
}

const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

function stats(xs: number[]): { n: number; p50: number; p95: number; mean: number; max: number } | null {
	if (xs.length === 0) return null;
	const s = [...xs].sort((a, b) => a - b);
	const at = (p: number): number => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] as number;
	const r = (x: number): number => Math.round(x * 10) / 10;
	return { n: s.length, p50: r(at(0.5)), p95: r(at(0.95)), mean: r(s.reduce((a, b) => a + b, 0) / s.length), max: r(s[s.length - 1] as number) };
}

const label = arg("label");
const runtime = arg("runtime");
const model = arg("model", "hs");
const n = Number(arg("n", "20"));
const questions = Number(arg("questions", "60"));
const idleMs = Number(arg("idle-ms", "20000"));
const pauseAfter = Number(arg("pause-after", "30"));
const arena = arg("arena", "1") === "1";
const batch = Number(arg("batch", "4"));
const maxTokens = Number(arg("max-tokens", "512"));
const threads = Number(arg("threads", "4"));
const unit = process.env.HSR_UNIT;
if (!unit) throw new Error("HSR_UNIT (the systemd unit name) is required for the sampler");

const OUT = ensurePrivateDir(privatePath("batch2", "2a", "e2e"));
const modelDir = privatePath("models", model === "hs" ? "hs-rerank-1" : "ms-marco-MiniLM-L6-v2");
for (const f of [`${label}.queries.jsonl`, `${label}.samples.jsonl`]) fs.rmSync(path.join(OUT, f), { force: true });

const workerCmd = (): string[] => [
	process.execPath,
	path.join(repoRoot(), "src/brain/rerank-worker.ts"),
	"--model-dir",
	modelDir,
	"--threads",
	String(threads),
	"--batch",
	String(batch),
	...(arena ? ["--arena"] : []),
	"--max-tokens",
	String(maxTokens),
	"--idle-ms",
	String(idleMs),
];
const gpuCmd = (): string[] => [
	path.join(privateRoot(), "venv", "bin", "python"),
	path.join(repoRoot(), "research/hindsight/harness/rerank_gpu_worker.py"),
	"--model-dir",
	modelDir,
	"--batch",
	"32",
	"--max-tokens",
	String(maxTokens),
	"--idle-ms",
	String(idleMs),
];

const workers: WorkerReranker[] = [];
function makeReranker(): { reranker: Reranker; close(): Promise<void> } | undefined {
	if (runtime === "none") return undefined;
	if (runtime === "inproc") {
		const rr = new OnnxReranker({ modelDir, threads, batch, arena, maxTokens });
		return { reranker: rr, close: () => rr.close() };
	}
	const cpu = new WorkerReranker({ cmd: workerCmd(), name: `${model}-cpu-worker` });
	workers.push(cpu);
	if (runtime === "worker") return { reranker: cpu, close: () => cpu.close() };
	const gpu = new WorkerReranker({ cmd: gpuCmd(), name: `${model}-gpu-worker`, ...(runtime === "gpu-hidden" ? { env: { CUDA_VISIBLE_DEVICES: "" } } : {}) });
	workers.push(gpu);
	const chain = new FallbackReranker([gpu, cpu]);
	return {
		reranker: chain,
		close: async () => {
			await gpu.close();
			await cpu.close();
		},
	};
}

const cache = new CachedEmbedder();
const shared: Embedder = { model: cache.model, embed: (t, r) => cache.embed(t, r), close: async () => {} };
const splits = JSON.parse(fs.readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[] };
const queries = new Map(jsonl<D1Query>(`${ARM}/queries.jsonl`).map(q => [q.queryId, q]));
const spec = getArm("A");
/**
 * Authority setup (Delta 2 item 6): LongMemEval haystacks hold only owner and
 * agent session turns of one synthetic user; there are no memory notes (so no
 * owner decisions to overlay and nothing inferred to check for conflicts) and
 * no project docs or library versions.
 */
const LME_AUTHORITY = { notApplicable: "LongMemEval: session turns only; no memory notes, owner decisions, inferred items, project docs or library versions" };
const work = ensurePrivateDir(path.join(OUT, `${label}-work`));

const sampler = startSampler({ out: path.join(OUT, `${label}.samples.jsonl`), cgroup: userCgroupDir(`${unit}.service`), intervalMs: 500 });
const rr = makeReranker();
let events: RerankEvent[] = [];
const records: Record<string, unknown>[] = [];
const t0 = Date.now();
for (const [i, qtok] of splits.dev.slice(0, questions).entries()) {
	if (i === pauseAfter && rr) await Bun.sleep(idleMs + 5000); // the worker exits; the next query meets a cold one
	const q = queries.get(qtok) as D1Query;
	const items = jsonl<D1Item>(`${ARM}/haystacks/${qtok}.jsonl`);
	const index = new TimelineIndex({ datasetId: "d1-lme", items, removals: [] });
	const arm = new ProductionArm({
		id: rr ? "B.rr" : "A",
		dir: path.join(work, qtok),
		embedder: shared,
		overfetch: true,
		...(rr
			? {
					experiments: {
						rerank: { reranker: rr.reranker, text: () => undefined, candidates: n, timeoutMs: 2000, auto: { mode: "replace" as const, threshold: 0.5, candidates: 40 }, onEvent: e => events.push(e) },
					},
				}
			: {}),
	});
	await arm.ingest(items);
	if (!(await arm.settle()).ok) throw new Error(`${qtok}: settle failed`);
	for (const mode of ["manual", "auto"] as const) {
		const rq: RecallQuery = { queryId: qtok, text: q.text, project: q.project, now: q.now, mode, budgetBytes: mode === "auto" ? 2400 : 12000, limit: mode === "auto" ? 8 : 12 };
		events = [];
		const t = performance.now();
		const rec = await answerQuery(arm, spec, index, rq, { authority: LME_AUTHORITY, timeoutMs: 60_000 });
		const ms = performance.now() - t;
		records.push({
			i,
			qtok,
			mode,
			ms: Math.round(ms * 10) / 10,
			rounds: rec.overfetchRounds,
			items: rec.items.length,
			bytes: rec.bundleBytes,
			candidatesMs: Math.round(rec.timings.candidatesMs),
			afterPause: i === pauseAfter,
			calls: events.map(e => ({ scored: e.scored, ms: Math.round(e.ms), ...(e.fallback ? { fallback: e.fallback } : {}) })),
		});
	}
	await arm.close();
	fs.rmSync(path.join(work, qtok), { recursive: true, force: true });
}
const queriesMs = Date.now() - t0;
const pids = workers.map(w => w.pid).filter(p => p !== undefined);
// Idle exit: the workers end by themselves; the sampler keeps running across it.
if (rr && runtime !== "inproc") {
	const t = performance.now();
	await Promise.all(workers.map(w => w.exited ?? Promise.resolve(0)));
	records.push({ idleExitMs: Math.round(performance.now() - t) });
	await Bun.sleep(2000);
}
const summary = await sampler.stop();
await rr?.close();
await cache.close();
fs.rmSync(work, { recursive: true, force: true });
writePrivate(path.join(OUT, `${label}.queries.jsonl`), `${records.map(r => JSON.stringify(r)).join("\n")}\n`);

type Rec = { mode: string; ms: number; rounds: number; afterPause: boolean; calls: { scored: number; ms: number; fallback?: string }[] };
const recs = records.filter(r => "mode" in r) as unknown as Rec[];
const byMode = (m: string) => {
	const rs = recs.filter(r => r.mode === m);
	const calls = rs.flatMap(r => r.calls);
	return {
		queries: rs.length,
		wallMs: stats(rs.map(r => r.ms)),
		rounds: stats(rs.map(r => r.rounds)),
		rerankCallsPerQuery: stats(rs.map(r => r.calls.length)),
		scoredPerCall: stats(calls.map(c => c.scored)),
		emptyPools: calls.filter(c => c.scored === 0).length,
		callMs: stats(calls.filter(c => !c.fallback).map(c => c.ms)),
		calls: calls.length,
		timeouts: calls.filter(c => c.fallback === "timeout").length,
		errors: calls.filter(c => c.fallback === "error").length,
		queriesWithFallback: rs.filter(r => r.calls.some(c => c.fallback)).length,
		afterPause: rs.filter(r => r.afterPause).map(r => ({ ms: r.ms, calls: r.calls })),
	};
};
const result = {
	label,
	runtime,
	model,
	n,
	questions,
	idleMs,
	pauseAfter,
	reranker: { arena, batch, maxTokens, threads },
	loadavgEnd: fs.readFileSync("/proc/loadavg", "utf8").trim(),
	queriesMs,
	workerPids: pids.length,
	manual: byMode("manual"),
	auto: byMode("auto"),
	tree: {
		peakPssMb: Math.round(summary.peakPssKb / 1024),
		peakRssMb: Math.round(summary.peakRssKb / 1024),
		cgroupMemoryPeakMb: Math.round(summary.memoryPeak / 2 ** 20),
		peakProcs: summary.peakProcs,
		peakGpuProcMiB: summary.peakGpuProcMiB,
		cpuSeconds: summary.cpuSeconds,
		samples: summary.samples,
		seconds: summary.seconds,
	},
};
writePrivate(path.join(OUT, `${label}.json`), `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify(result));
process.exit(0);
