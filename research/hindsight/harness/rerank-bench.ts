/**
 * Package 2a measurements (design v2 §9.5, §6 C4; Delta 1 item 1) on the LME
 * dev inputs written by rerank-pools.ts. One configuration per process, so a
 * process's peak memory belongs to that configuration alone.
 *
 *   inproc  OnnxReranker in this process (what omp's process would carry):
 *           --n N --batch B --arena 0|1 --threads T
 *   worker  WorkerReranker running src/brain/rerank-worker.ts (CPU, exits when idle):
 *           --n N --batch B --arena 0|1 --threads T [--idle-ms MS] [--idle-check]
 *   gpu     WorkerReranker running rerank_gpu_worker.py (FP16 CUDA): --n N --batch B
 *   fallback  FallbackReranker [GPU worker, CPU worker] with the GPU hidden
 *           (CUDA_VISIBLE_DEVICES=""): --n N --batch B --arena 0|1 --threads T
 *   c4      §6 C4 parity: gold turn + 49 same-haystack turns per answerable dev
 *           question: --model-dir DIR --max-tokens M [--batch B]
 *
 * Common: --model-dir (default P/models/hs-rerank-1), --label NAME. Output:
 * P/batch2/2a/bench/<label>.json. Latency: 10 warm-up queries, then every dev
 * pool with at least N documents once (the first N documents of production's
 * fused order). Memory: VmHWM/VmRSS from /proc (KiB → MiB); "added" = peak − RSS
 * before the reranker was created.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { FallbackReranker, OnnxReranker, WorkerReranker } from "../../../src/brain/rerank";
import type { Reranker } from "../../../src/core/types";
import { assertPrivate, ensurePrivateDir, privatePath, privateRoot, repoRoot, writePrivate } from "../tools/paths";

const OUT = privatePath("batch2", "2a");
/** The research venv's interpreter (a symlink to the system Python, so not resolved through privatePath). */
const VENV_PY = path.join(privateRoot(), "venv", "bin", "python");

function arg(name: string, def?: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : def;
	if (v === undefined) throw new Error(`--${name} required`);
	return v;
}

function procMb(pid: number | "self", field: "VmHWM" | "VmRSS"): number {
	const m = new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
	return m ? Math.round(Number(m[1]) / 1024) : Number.NaN;
}

function stats(xs: number[]): { n: number; p50: number; p95: number; mean: number; max: number } {
	const s = [...xs].sort((a, b) => a - b);
	const at = (p: number): number => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] as number;
	const r = (x: number): number => Math.round(x * 10) / 10;
	return { n: s.length, p50: r(at(0.5)), p95: r(at(0.95)), mean: r(s.reduce((a, b) => a + b, 0) / s.length), max: r(s[s.length - 1] as number) };
}

function gpuMb(pid: number): number | undefined {
	const r = Bun.spawnSync(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]);
	for (const line of r.stdout.toString().split("\n")) {
		const [p, mb] = line.split(",").map(x => x.trim());
		if (Number(p) === pid) return Number(mb);
	}
	return undefined;
}

const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

const mode = process.argv[2] ?? "";
const label = arg("label", mode);
const modelDir = arg("model-dir", privatePath("models", "hs-rerank-1"));
const batch = Number(arg("batch", "16"));
const threads = Number(arg("threads", "4"));
const arena = arg("arena", "0") === "1";
/** Pair truncation in tokens (hs-rerank-1 default 8,192; a lower cap bounds the longest batch's memory). */
const maxTokensArg = Number(arg("max-tokens", "8192"));
const result: Record<string, unknown> = { mode, label, bun: Bun.version, model: path.basename(modelDir), batch, threads, arena, maxTokens: maxTokensArg, loadavg: fs.readFileSync("/proc/loadavg", "utf8").trim() };

async function latency(rr: Reranker, n: number): Promise<{ cold: number; warm: ReturnType<typeof stats>; pools: number }> {
	const pools = jsonl<{ query: string; docs: string[] }>(path.join(OUT, "pools-dev.jsonl")).filter(p => p.docs.length >= n);
	const t0 = performance.now();
	await rr.score(pools[0]?.query ?? "", (pools[0]?.docs ?? []).slice(0, n));
	const cold = performance.now() - t0;
	for (let i = 1; i <= 10; i++) {
		const p = pools[i % pools.length];
		if (p) await rr.score(p.query, p.docs.slice(0, n));
	}
	const xs: number[] = [];
	for (const p of process.env.HSR_SMOKE ? pools.slice(0, 3) : pools) {
		const t = performance.now();
		await rr.score(p.query, p.docs.slice(0, n));
		xs.push(performance.now() - t);
	}
	return { cold: Math.round(cold), warm: stats(xs), pools: pools.length };
}

function workerCmd(extra: string[] = []): string[] {
	return [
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
		String(maxTokensArg),
		...extra,
	];
}

const gpuCmd = (idleMs: number): string[] => [VENV_PY, path.join(repoRoot(), "research/hindsight/harness/rerank_gpu_worker.py"), "--model-dir", modelDir, "--batch", String(batch), "--idle-ms", String(idleMs)];

if (mode === "inproc") {
	const n = Number(arg("n"));
	const base = procMb("self", "VmRSS");
	const rr = new OnnxReranker({ modelDir, threads, arena, batch, maxTokens: maxTokensArg });
	const t0 = performance.now();
	await rr.load();
	const loadMs = Math.round(performance.now() - t0);
	const loaded = procMb("self", "VmRSS");
	const lat = await latency(rr, n);
	Object.assign(result, { n, baseRssMb: base, loadMs, rssLoadedMb: loaded, peakMb: procMb("self", "VmHWM"), rssEndMb: procMb("self", "VmRSS"), ...lat });
	result.addedPeakMb = (result.peakMb as number) - base;
	await rr.close();
} else if (mode === "worker" || mode === "gpu") {
	const n = Number(arg("n"));
	const idleMs = Number(arg("idle-ms", "600000"));
	const base = procMb("self", "VmRSS");
	const w = new WorkerReranker({
		cmd: mode === "gpu" ? gpuCmd(idleMs) : workerCmd(["--idle-ms", String(idleMs)]),
		name: mode === "gpu" ? "hs-rerank-1-fp16-cuda" : "hs-rerank-1-int8-cpu-worker",
	});
	const t0 = performance.now();
	await w.warm();
	const startMs = Math.round(performance.now() - t0);
	const lat = await latency(w, n);
	const pid = w.pid as number;
	Object.assign(result, {
		n,
		startMs,
		coldFirstScoreMs: lat.cold,
		coldTotalMs: startMs + lat.cold,
		warm: lat.warm,
		pools: lat.pools,
		parentBaseRssMb: base,
		parentPeakMb: procMb("self", "VmHWM"),
		parentAddedPeakMb: procMb("self", "VmHWM") - base,
		workerPeakMb: procMb(pid, "VmHWM"),
		workerRssMb: procMb(pid, "VmRSS"),
		...(mode === "gpu" ? { workerVramMb: gpuMb(pid) } : {}),
	});
	if (process.argv.includes("--idle-check")) {
		// The worker must exit by itself after idleMs; the next call starts a new one (a second cold start).
		const t = performance.now();
		const code = await w.exited;
		const pools = jsonl<{ query: string; docs: string[] }>(path.join(OUT, "pools-dev.jsonl")).filter(p => p.docs.length >= n);
		const t1 = performance.now();
		await w.score(pools[1]?.query ?? "", (pools[1]?.docs ?? []).slice(0, n));
		Object.assign(result, { idleExitAfterMs: Math.round(performance.now() - t), idleExitCode: code, restartColdTotalMs: Math.round(performance.now() - t1), starts: w.starts });
	}
	await w.close();
} else if (mode === "fallback") {
	const n = Number(arg("n"));
	const base = procMb("self", "VmRSS");
	const gpu = new WorkerReranker({ cmd: gpuCmd(600_000), name: "gpu", env: { CUDA_VISIBLE_DEVICES: "" } });
	const cpu = new WorkerReranker({ cmd: workerCmd(), name: "cpu-worker" });
	const chain = new FallbackReranker([gpu, cpu]);
	const lat = await latency(chain, n);
	Object.assign(result, { n, firstCallMs: lat.cold, warm: lat.warm, pools: lat.pools, answeredBy: chain.last, gpuStarts: gpu.starts, parentAddedPeakMb: procMb("self", "VmHWM") - base, cpuWorkerPeakMb: cpu.pid ? procMb(cpu.pid, "VmHWM") : null });
	await gpu.close();
	await cpu.close();
} else if (mode === "c4") {
	const rr = new OnnxReranker({ modelDir, threads, batch, maxTokens: maxTokensArg });
	const sets = jsonl<{ qtok: string; type: string; query: string; gold: number; docs: string[] }>(path.join(OUT, "c4-dev.jsonl"));
	const per: { qtok: string; type: string; rank: number }[] = [];
	for (const s of sets) {
		const p = await rr.score(s.query, s.docs);
		const g = p[s.gold] as number;
		// Rank 1 + number of documents scored strictly higher (ties count in the gold turn's favour).
		per.push({ qtok: s.qtok, type: s.type, rank: 1 + p.filter(x => x > g).length });
	}
	await rr.close();
	const at = (k: number): number => per.filter(r => r.rank <= k).length;
	const byType: Record<string, { n: number; at1: number }> = {};
	for (const r of per) {
		const t = (byType[r.type] ??= { n: 0, at1: 0 });
		t.n++;
		if (r.rank === 1) t.at1++;
	}
	Object.assign(result, { n: per.length, goldAt1: at(1), goldAt5: at(5), mrr: Math.round((per.reduce((a, r) => a + 1 / r.rank, 0) / per.length) * 1000) / 1000, byType, per });
} else {
	throw new Error("usage: rerank-bench.ts inproc|worker|gpu|fallback|c4 [options]");
}
writePrivate(path.join(ensurePrivateDir(path.join(OUT, "bench")), `${label}.json`), `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify({ ...result, per: undefined }));
process.exit(0);
