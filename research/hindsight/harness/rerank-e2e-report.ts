/**
 * Markdown tables for package 2a's end-to-end runs (rerank-e2e.ts): per
 * configuration and mode, the query's wall time against arm A on the same
 * query (paired difference B − A), reranker calls and pool sizes, timeouts
 * and errors, and the whole process tree's peak PSS / cgroup peak against A's.
 *
 *   bun research/hindsight/harness/rerank-e2e-report.ts  → P/batch2/2a/e2e/report.md
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, privatePath, writePrivate } from "../tools/paths";

const DIR = privatePath("batch2", "2a", "e2e");
type Call = { scored: number; ms: number; fallback?: string };
type Rec = { qtok: string; mode: string; ms: number; rounds: number; afterPause?: boolean; calls: Call[] };
interface Summary {
	label: string;
	runtime: string;
	model: string;
	n: number;
	loadavgEnd: string;
	tree: { peakPssMb: number; cgroupMemoryPeakMb: number; peakProcs: number; peakGpuProcMiB: number };
}

const read = (label: string): { s: Summary; recs: Rec[] } => ({
	s: JSON.parse(fs.readFileSync(assertPrivate(path.join(DIR, `${label}.json`)), "utf8")) as Summary,
	recs: fs
		.readFileSync(assertPrivate(path.join(DIR, `${label}.queries.jsonl`)), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as Rec)
		.filter(r => r.mode !== undefined),
});

function q(xs: number[], p: number): number {
	const s = [...xs].sort((a, b) => a - b);
	return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] as number);
}

const labels = fs
	.readdirSync(DIR)
	.filter(f => f.endsWith(".json") && !f.endsWith(".queries.jsonl"))
	.map(f => f.slice(0, -5))
	.filter(l => l !== "A")
	.sort();
const A = read("A");
const aMs = new Map(A.recs.map(r => [`${r.qtok}|${r.mode}`, r.ms]));
const out: string[] = [];
out.push(`Arm A: tree peak PSS ${A.s.tree.peakPssMb} MB, cgroup peak ${A.s.tree.cgroupMemoryPeakMb} MB; wall p50/p95 manual ${q(A.recs.filter(r => r.mode === "manual").map(r => r.ms), 0.5)}/${q(A.recs.filter(r => r.mode === "manual").map(r => r.ms), 0.95)} ms, auto ${q(A.recs.filter(r => r.mode === "auto").map(r => r.ms), 0.5)}/${q(A.recs.filter(r => r.mode === "auto").map(r => r.ms), 0.95)} ms.\n`);
out.push("| config | mode | B−A p50 ms | B−A p95 ms | B−A max ms | rerank calls / query (mean, max) | pairs per call p50 / max | empty pools | calls | timeouts | errors | queries with fallback | first query after pause (ms, fallback) | tree peak PSS MB (A + added) | cgroup peak MB | GPU MiB | loadavg end |");
out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const label of labels) {
	const { s, recs } = read(label);
	for (const mode of ["manual", "auto"]) {
		const rs = recs.filter(r => r.mode === mode);
		const d = rs.map(r => r.ms - (aMs.get(`${r.qtok}|${r.mode}`) ?? Number.NaN)).filter(Number.isFinite);
		const calls = rs.flatMap(r => r.calls);
		const per = rs.map(r => r.calls.length);
		const scored = calls.map(c => c.scored);
		const pause = rs.filter(r => r.afterPause).map(r => `${Math.round(r.ms)}${r.calls.some(c => c.fallback) ? ` (${r.calls.map(c => c.fallback ?? "ok").join("+")})` : ""}`);
		out.push(
			`| ${label} | ${mode} | ${q(d, 0.5)} | ${q(d, 0.95)} | ${Math.round(Math.max(...d))} | ${(per.reduce((a, b) => a + b, 0) / per.length).toFixed(2)}, ${Math.max(...per)} | ${scored.length ? `${q(scored, 0.5)} / ${Math.max(...scored)}` : "-"} | ${scored.filter(x => x === 0).length} | ${calls.length} | ${calls.filter(c => c.fallback === "timeout").length} | ${calls.filter(c => c.fallback === "error").length} | ${rs.filter(r => r.calls.some(c => c.fallback)).length}/${rs.length} | ${pause.join(", ") || "-"} | ${s.tree.peakPssMb} (+${s.tree.peakPssMb - A.s.tree.peakPssMb}) | ${s.tree.cgroupMemoryPeakMb} | ${s.tree.peakGpuProcMiB} | ${s.loadavgEnd.split(" ")[0]} |`,
		);
	}
}
writePrivate(path.join(DIR, "report.md"), `${out.join("\n")}\n`);
console.log(out.join("\n"));
