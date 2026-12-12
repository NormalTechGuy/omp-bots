#!/usr/bin/env bun
/**
 * Lean step L2: collects the scored test cells (l2-score.ts outputs), the
 * latency runs (l2-retrieval.ts --latency) and the frozen dev choices into
 * P/batchL/L2/cells.json, and prints the report's tables as Markdown.
 *
 *   bun research/hindsight/harness/l2-report.ts --lme <scores.json> --stime <scores.json>
 *       --latency <label,label…> --params P/batchL/L2/params.json --out P/batchL/L2/cells.json [--tables tables.md]
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, privatePath, writePrivate } from "../tools/paths";
import type { L2Record } from "./l2-retrieval";

function arg(name: string, def?: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : def;
	if (v === undefined) throw new Error(`--${name} is required`);
	return v;
}

interface Cell {
	subset: string;
	mode: string;
	arm: string;
	n: number;
	metrics: Record<string, { n: number; value: number }>;
}
interface Paired {
	subset: string;
	mode: string;
	arm: string;
	metric: string;
	n: number;
	diff: number;
	ci: [number, number];
	b: number;
	c: number;
	p: number;
}
interface Scores {
	dataset: string;
	split: string;
	runs: string[];
	records: number;
	errors: number;
	fallbacks: number;
	manifests: Record<string, unknown>[];
	cells: Cell[];
	paired: Paired[];
	byType: (Cell & { type: string })[];
}

const read = <T>(f: string): T => JSON.parse(fs.readFileSync(assertPrivate(f), "utf8")) as T;
const pct = (v: number | undefined) => (v === undefined ? "–" : (100 * v).toFixed(1));
const pts = (v: number) => `${v >= 0 ? "+" : ""}${(100 * v).toFixed(1)}`;

function quantile(xs: number[], q: number): number {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(q * s.length))] as number;
}

function latencyCells(labels: string[]): Record<string, unknown>[] {
	const per = new Map<string, { label: string; recs: L2Record[]; manifest: Record<string, unknown> }>();
	for (const l of labels) {
		const dir = privatePath("batchL", "L2", "runs", l);
		const recs = fs
			.readFileSync(path.join(dir, "shard-0.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map(x => JSON.parse(x) as L2Record);
		const manifest = read<Record<string, unknown>>(path.join(dir, "manifest-0.json"));
		per.set(recs[0]?.arm as string, { label: l, recs, manifest });
	}
	const base = per.get("A");
	const out: Record<string, unknown>[] = [];
	for (const [arm, { label, recs, manifest }] of per) {
		for (const mode of ["manual", "auto"]) {
			const mine = recs.filter(r => r.mode === mode);
			const ms = mine.map(r => r.searchMs as number);
			const a = new Map((base?.recs ?? []).filter(r => r.mode === mode).map(r => [r.queryId, r.searchMs as number]));
			const added = mine.filter(r => a.has(r.queryId)).map(r => (r.searchMs as number) - (a.get(r.queryId) as number));
			const rss = manifest.rssMb as { base: { rss: number }; afterModelLoad: { rss: number }; peak: number };
			out.push({
				arm,
				mode,
				n: ms.length,
				searchP50: quantile(ms, 0.5),
				searchP95: quantile(ms, 0.95),
				addedP50: quantile(added, 0.5),
				addedP95: quantile(added, 0.95),
				peakRssMb: rss.peak,
				baseRssMb: rss.base.rss,
				afterModelLoadRssMb: rss.afterModelLoad.rss,
				loadavg: manifest.loadavg,
				run: label,
				startedAt: manifest.startedAt,
			});
		}
	}
	return out;
}

function resultsTable(s: Scores, subset: string, rows: { mode: string; metric: string; label: string }[]): string {
	const arms = [...new Set(s.cells.map(c => c.arm))];
	const lines = [`| arm | ${rows.map(r => r.label).join(" | ")} |`, `|---|${rows.map(() => "---").join("|")}|`];
	for (const a of arms) {
		const cols = rows.map(r => {
			const c = s.cells.find(x => x.subset === subset && x.mode === r.mode && x.arm === a);
			const v = c?.metrics[r.metric]?.value;
			if (a === "A") return `${pct(v)}`;
			const p = s.paired.find(x => x.subset === subset && x.mode === r.mode && x.arm === a && x.metric === r.metric);
			return p ? `${pct(v)} (${pts(p.diff)} [${pts(p.ci[0])}, ${pts(p.ci[1])}]; ${p.c}↑/${p.b}↓, p=${p.p < 0.001 ? "<0.001" : p.p.toFixed(3)})` : pct(v);
		});
		lines.push(`| ${a} | ${cols.join(" | ")} |`);
	}
	return lines.join("\n");
}

function typeTable(s: Scores, subset: string, mode: string, metric: string, arms: string[]): string {
	const types = [...new Set(s.byType.filter(t => t.subset === subset).map(t => t.type))].sort();
	const lines = [`| type (n) | ${arms.join(" | ")} |`, `|---|${arms.map(() => "---").join("|")}|`];
	for (const t of types) {
		const n = s.byType.find(x => x.subset === subset && x.mode === mode && x.arm === "A" && x.type === t)?.metrics[metric]?.n ?? 0;
		if (!n) continue;
		const cols = arms.map(a => pct(s.byType.find(x => x.subset === subset && x.mode === mode && x.arm === a && x.type === t)?.metrics[metric]?.value));
		lines.push(`| ${t} (${n}) | ${cols.join(" | ")} |`);
	}
	return lines.join("\n");
}

const lme = read<Scores>(arg("lme"));
const stime = read<Scores>(arg("stime"));
const params = read<Record<string, unknown>>(arg("params"));
const latency = latencyCells(arg("latency").split(","));
const cells = {
	generated: new Date().toISOString(),
	params: { file: arg("params"), sha256: new Bun.CryptoHasher("sha256").update(fs.readFileSync(arg("params"))).digest("hex"), choices: params.choices, A: params.A },
	lme,
	stime,
	latency,
};
writePrivate(assertPrivate(arg("out")), JSON.stringify(cells, null, 1));

const arms = [...new Set(lme.cells.map(c => c.arm))];
const md = [
	"### LongMemEval test, headline (430 questions; retrieval metrics over the non-abstention questions with evidence turns)",
	resultsTable(lme, "headline", [
		{ mode: "manual", metric: "deAll", label: "manual DE-all@12k" },
		{ mode: "manual", metric: "srAll", label: "manual SR-all" },
		{ mode: "auto", metric: "deAll", label: "auto DE-all@2.4k" },
		{ mode: "auto", metric: "clean", label: "auto clean-outcome" },
		{ mode: "auto", metric: "hit", label: "auto hit" },
	]),
	"",
	"### LongMemEval test, all 440 (sensitivity: the 10 exposed questions included)",
	resultsTable(lme, "all", [
		{ mode: "manual", metric: "deAll", label: "manual DE-all@12k" },
		{ mode: "auto", metric: "clean", label: "auto clean-outcome" },
		{ mode: "auto", metric: "hit", label: "auto hit" },
	]),
	"",
	"### LongMemEval test headline, window questions W (independent annotation; Q3's set) and the rest",
	resultsTable(lme, "headline-W", [
		{ mode: "manual", metric: "deAll", label: "W manual DE-all@12k" },
		{ mode: "auto", metric: "clean", label: "W auto clean-outcome" },
	]),
	"",
	resultsTable(lme, "headline-nonW", [
		{ mode: "manual", metric: "deAll", label: "non-W manual DE-all@12k" },
		{ mode: "auto", metric: "clean", label: "non-W auto clean-outcome" },
	]),
	"",
	"### LongMemEval test headline, secondary",
	resultsTable(lme, "headline", [
		{ mode: "manual", metric: "deAny", label: "manual DE-any" },
		{ mode: "auto", metric: "deAny", label: "auto DE-any" },
		{ mode: "auto", metric: "falseRecall", label: "auto false recall (abstention)" },
		{ mode: "auto", metric: "wrong", label: "auto wrong" },
		{ mode: "auto", metric: "coverage", label: "auto coverage" },
	]),
	"",
	"### S-time held-out (40 histories × 5 probes; CI clustered by history)",
	resultsTable(stime, "all", [
		{ mode: "manual", metric: "hit", label: "manual in-window hit" },
		{ mode: "manual", metric: "aboveDistr", label: "manual above distractors" },
		{ mode: "manual", metric: "distrRate", label: "manual distractor rate" },
		{ mode: "auto", metric: "hit", label: "auto in-window hit" },
		{ mode: "auto", metric: "aboveDistr", label: "auto above distractors" },
		{ mode: "auto", metric: "distrRate", label: "auto distractor rate" },
	]),
	"",
	"### LongMemEval test headline by question type: manual DE-all@12k",
	typeTable(lme, "headline", "manual", "deAll", arms),
	"",
	"### LongMemEval test headline by question type: auto clean-outcome",
	typeTable(lme, "headline", "auto", "clean", arms),
	"",
	"### S-time held-out by window kind: manual above distractors",
	typeTable(stime, "all", "manual", "aboveDistr", arms),
	"",
	"### Latency and memory (LME dev, 60 questions, one arm per process, one search per query = overfetch round 0)",
	"| arm | mode | search p50 ms | search p95 ms | added vs A p50 ms | added vs A p95 ms | peak RSS MB | RSS after model load MB | loadavg 1-min start→end |",
	"|---|---|---|---|---|---|---|---|---|",
	...latency.map(l => {
		const la = l.loadavg as { start: number[]; end: number[] };
		const f = (x: unknown) => (x as number).toFixed(1);
		return `| ${l.arm} | ${l.mode} | ${f(l.searchP50)} | ${f(l.searchP95)} | ${f(l.addedP50)} | ${f(l.addedP95)} | ${l.peakRssMb} | ${l.afterModelLoadRssMb} | ${la.start[0]?.toFixed(1)}→${la.end[0]?.toFixed(1)} |`;
	}),
].join("\n");
if (process.argv.includes("--tables")) writePrivate(assertPrivate(arg("tables")), `${md}\n`);
console.log(md);
