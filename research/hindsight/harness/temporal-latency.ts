#!/usr/bin/env bun
/**
 * M3 unit-scale check on LongMemEval dev (package 2b; no parameter choice):
 * the parser's window count over the dev questions, and the added search
 * latency of B.temp (all parts, one fixed configuration) over A on a few dev
 * haystacks, with the D1 vector cache (no model call). Reads arm-readable
 * files only (queries, splits, haystacks); never the sidecar.
 *
 *   bun research/hindsight/harness/temporal-latency.ts [--n 6] → P/batch2/2b/temporal-latency.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseWindow } from "../../../src/brain/temporal";
import type { TemporalExperiment } from "../../../src/core/types";
import { ARM, type D1Item, type D1Query } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { ProductionArm } from "./arm-a";
import type { RecallQuery } from "./types";

const TEMPORAL: TemporalExperiment = { arm: true, minCos: 0.1, prox: true, recency: "linear-365d" };
const REPEATS = 5;

const ni = process.argv.indexOf("--n");
const N = ni >= 0 ? Number(process.argv[ni + 1]) : 6;
const splits = JSON.parse(fs.readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[] };
const dev = new Set(splits.dev);
const queries = fs
	.readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8")
	.split("\n")
	.filter(Boolean)
	.map(l => JSON.parse(l) as D1Query)
	.filter(q => dev.has(q.queryId));
const parseMs: number[] = [];
const windowed = queries.filter(q => {
	const t0 = performance.now();
	const w = parseWindow(q.text, q.now);
	parseMs.push(performance.now() - t0);
	return w !== undefined;
});
const picked = [...windowed.slice(0, N / 2), ...queries.filter(q => !windowed.includes(q)).slice(0, N / 2)];
const emb = new CachedEmbedder();
const root = privatePath("batch2", "2b", "latency-run");
fs.rmSync(root, { recursive: true, force: true });
ensurePrivateDir(root);
const rows: { queryId: string; window: boolean; units: number; aMs: number; bMs: number; aTop: string[]; bTop: string[] }[] = [];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
for (const q of picked) {
	const items = fs
		.readFileSync(assertPrivate(`${ARM}/haystacks/${q.queryId}.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Item);
	const shared = { model: emb.model, embed: emb.embed.bind(emb), close: async () => {} };
	const a = new ProductionArm({ id: "A", dir: path.join(root, q.queryId, "A"), embedder: shared, caps: { tool: 2000, custom: 6000 }, overfetch: true });
	const b = new ProductionArm({ id: "B.temp", dir: path.join(root, q.queryId, "B"), embedder: shared, caps: { tool: 2000, custom: 6000 }, overfetch: true, experiments: { temporal: TEMPORAL }, timeFromMention: true });
	const rq: RecallQuery = { queryId: q.queryId, text: q.text, project: q.project, now: q.now, mode: "manual", budgetBytes: 12_000, limit: 12 };
	const time = async (arm: ProductionArm) => {
		await arm.ingest(items);
		await arm.settle();
		await arm.candidates(rq, 0); // warm-up (vector cache load)
		const ms: number[] = [];
		let top: string[] = [];
		for (let i = 0; i < REPEATS; i++) {
			const t0 = performance.now();
			top = (await arm.candidates(rq, 0)).map(c => c.ref);
			ms.push(performance.now() - t0);
		}
		return { ms: median(ms), top: top.slice(0, 12) };
	};
	const ra = await time(a);
	const rb = await time(b);
	rows.push({ queryId: q.queryId, window: windowed.includes(q), units: items.length, aMs: Number(ra.ms.toFixed(2)), bMs: Number(rb.ms.toFixed(2)), aTop: ra.top, bTop: rb.top });
	await a.close();
	await b.close();
}
emb.assertComplete();
const out = {
	temporal: TEMPORAL,
	devQuestions: queries.length,
	devWithParsedWindow: windowed.length,
	parseMsMedian: Number(median(parseMs).toFixed(3)),
	parseMsMax: Number(Math.max(...parseMs).toFixed(3)),
	rows: rows.map(({ aTop, bTop, ...r }) => ({ ...r, top12Changed: aTop.filter(x => !bTop.includes(x)).length })),
	host: { cpus: navigator.hardwareConcurrency, note: "nice 10, single process, D1 vector cache" },
};
writePrivate(privatePath("batch2", "2b", "temporal-latency.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
