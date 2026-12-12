#!/usr/bin/env bun
/**
 * M4 unit-scale check on LongMemEval dev haystacks (package 2c; no parameter
 * choice, no retrieval metric): for each picked haystack, arm B.graph with
 * every part on is fed block by block (incremental, as the replay does) and a
 * second one is fed every item at once in reverse order; their graph tables
 * must be identical. Also records table sizes, the links-per-unit bounds and
 * the ingest and search time of B.graph against A. D1 vector cache only (no
 * model call); reads arm-readable files only (queries, splits, haystacks).
 *
 *   bun research/hindsight/harness/graph-check.ts [--n 6] → P/batch2/2c/graph-check.json
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { type GraphDump, GraphStore } from "../../../src/brain/graph";
import type { GraphExperiment } from "../../../src/core/types";
import { ARM, type D1Item, type D1Query } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { ProductionArm } from "./arm-a";
import type { RecallQuery } from "./types";

const GRAPH: GraphExperiment = { ent: true, adj: true, sem: true, typed: true };
const CAPS = { tool: 2000, custom: 6000 };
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
	.filter(q => dev.has(q.queryId))
	.slice(0, N);
const emb = new CachedEmbedder();
const shared = { model: emb.model, embed: emb.embed.bind(emb), close: async () => {} };
const root = privatePath("batch2", "2c", "graph-check-run");
fs.rmSync(root, { recursive: true, force: true });
ensurePrivateDir(root);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;

function dumpOf(dir: string): GraphDump {
	const db = new Database(path.join(dir, "arm", "index.sqlite"), { readonly: true });
	try {
		return GraphStore.dump(db);
	} finally {
		db.close();
	}
}

const rows: Record<string, unknown>[] = [];
for (const q of queries) {
	const items = fs
		.readFileSync(assertPrivate(`${ARM}/haystacks/${q.queryId}.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Item);
	const blocks: D1Item[][] = [];
	for (const it of items) {
		const last = blocks[blocks.length - 1];
		if (last && last[0]?.blockId === it.blockId) last.push(it);
		else blocks.push([it]);
	}
	const dirOf = (name: string) => path.join(root, q.queryId, name);
	const arm = (name: string, graph: boolean) =>
		new ProductionArm({ id: graph ? "B.graph" : "A", dir: path.join(dirOf(name), "arm"), embedder: shared, caps: CAPS, overfetch: true, ...(graph ? { experiments: { graph: GRAPH } } : {}) });
	const rq: RecallQuery = { queryId: q.queryId, text: q.text, project: q.project, now: q.now, mode: "manual", budgetBytes: 12_000, limit: 12 };
	const run = async (name: string, graph: boolean, feed: D1Item[][]) => {
		const a = arm(name, graph);
		const t0 = performance.now();
		for (const b of feed) {
			await a.ingest(b);
			await a.settle();
		}
		const ingestMs = performance.now() - t0;
		await a.candidates(rq, 0); // warm-up (vector cache load)
		const ms: number[] = [];
		for (let i = 0; i < REPEATS; i++) {
			const t = performance.now();
			await a.candidates(rq, 0);
			ms.push(performance.now() - t);
		}
		await a.close();
		return { ingestMs, searchMs: median(ms) };
	};
	const A = await run("A", false, blocks);
	const inc = await run("B-inc", true, blocks);
	const fresh = await run("B-fresh", true, [[...items].reverse()]);
	const x = dumpOf(dirOf("B-inc"));
	const y = dumpOf(dirOf("B-fresh"));
	const identical = JSON.stringify(x) === JSON.stringify(y);
	const perUnitMax = (t: unknown[][]) => Math.max(0, ...Object.values(Object.groupBy(t, r => String(r[0]))).map(g => g?.length ?? 0));
	rows.push({
		queryId: q.queryId,
		items: items.length,
		blocks: blocks.length,
		identical,
		rows: Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v.length])),
		maxAdjPerUnit: perUnitMax(x.graph_adj),
		maxSemPerUnit: perUnitMax(x.graph_sem),
		ingestMs: { A: Math.round(A.ingestMs), Bgraph: Math.round(inc.ingestMs), BgraphRebuild: Math.round(fresh.ingestMs) },
		searchMsMedian: { A: +A.searchMs.toFixed(1), Bgraph: +inc.searchMs.toFixed(1) },
	});
	console.log(JSON.stringify(rows[rows.length - 1]));
}
const out = privatePath("batch2", "2c", "graph-check.json");
writePrivate(out, JSON.stringify({ ranAt: new Date().toISOString(), graph: GRAPH, caps: CAPS, embedder: emb.model, embedCache: emb.stats, allIdentical: rows.every(r => r.identical), rows }, null, 1));
console.log(`wrote ${out}; all identical: ${rows.every(r => r.identical)}; cache misses ${emb.stats.misses}`);
