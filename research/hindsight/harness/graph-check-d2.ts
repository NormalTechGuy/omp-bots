#!/usr/bin/env bun
/**
 * M4 rebuild check on the frozen D2 corpus (package 2c; no query, no metric):
 * arm B.graph with every part on is replayed through the whole timeline (block
 * by block, edits, deletions, session copies; the replay engine as every run
 * uses it), and a second one is fed the final live versions at once in reverse
 * order. Their graph tables must be identical. Cached bge-base vectors (the
 * C11/C12 cache); a miss embeds locally through omp's worker.
 *
 *   bun research/hindsight/harness/graph-check-d2.ts → P/batch2/2c/graph-check-d2.json
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { type GraphDump, GraphStore } from "../../../src/brain/graph";
import type { GraphExperiment } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import type { D2Item } from "../datasets/pm.corpus";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { ProductionArm } from "./arm-a";
import { Replay, TimelineIndex } from "./replay";
import type { Removal } from "./types";

const GRAPH: GraphExperiment = { ent: true, adj: true, sem: true, typed: true };
const CAPS = { tool: 2000, custom: 6000 };

const corpus = privatePath("d2-pm", "corpus");
const items = fs
	.readFileSync(assertPrivate(path.join(corpus, "items.jsonl")), "utf8")
	.split("\n")
	.filter(Boolean)
	.map(l => JSON.parse(l) as D2Item);
const removals = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "removals.json")), "utf8")) as Removal[];
const end = new Date(Math.max(...items.map(i => Date.parse(i.availableAt)), ...removals.map(r => Date.parse(r.at))) + 1).toISOString();

const embedder = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
const shared = { model: embedder.model, embed: (t: string[], r: "query" | "document") => embedder.embed(t, r), close: async () => {} };
const work = privatePath("batch2", "2c", "graph-check-d2-run");
fs.rmSync(work, { recursive: true, force: true });
ensurePrivateDir(work);
const arm = (name: string) => new ProductionArm({ id: "B.graph", dir: path.join(work, name), embedder: shared, caps: CAPS, overfetch: true, experiments: { graph: GRAPH } });

function dumpOf(name: string): GraphDump {
	const db = new Database(path.join(work, name, "index.sqlite"), { readonly: true });
	try {
		return GraphStore.dump(db);
	} finally {
		db.close();
	}
}

// Incremental: the replay engine over the whole timeline.
const t0 = performance.now();
const inc = arm("inc");
const replay = new Replay(new TimelineIndex({ datasetId: "d2-pm", items, removals }), inc, { runDir: path.join(work, "replay"), snapshotEvery: 1_000_000 });
await replay.start();
await replay.advanceTo(end);
await inc.close();
const incMs = performance.now() - t0;

// Fresh: the last version of every id that no later removal ends, all at once, reverse order.
const last = new Map<string, D2Item>();
for (const it of [...items].sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt))) last.set(it.id, it);
const removedAt = new Map(removals.map(r => [r.id, Date.parse(r.at)]));
const final = [...last.values()].filter(it => !((removedAt.get(it.id) ?? Number.NEGATIVE_INFINITY) >= Date.parse(it.availableAt)));
const t1 = performance.now();
const fresh = arm("fresh");
await fresh.ingest(final.reverse());
await fresh.settle();
await fresh.close();
const freshMs = performance.now() - t1;

const a = dumpOf("inc");
const b = dumpOf("fresh");
const differing = Object.keys(a).filter(k => JSON.stringify(a[k as keyof GraphDump]) !== JSON.stringify(b[k as keyof GraphDump]));
const perUnitMax = (t: unknown[][]) => Math.max(0, ...Object.values(Object.groupBy(t, r => String(r[0]))).map(g => g?.length ?? 0));
const typedByRel = Object.fromEntries(Object.entries(Object.groupBy(a.graph_typed, r => String(r[1]))).map(([k, v]) => [k, v?.length ?? 0]));
const report = {
	ranAt: new Date().toISOString(),
	graph: GRAPH,
	caps: CAPS,
	items: items.length,
	finalItems: final.length,
	removals: removals.length,
	identical: differing.length === 0,
	differing,
	rows: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.length])),
	typedByRel,
	maxAdjPerUnit: perUnitMax(a.graph_adj),
	maxSemPerUnit: perUnitMax(a.graph_sem),
	ms: { incrementalReplay: Math.round(incMs), freshBuild: Math.round(freshMs) },
	embedCache: { hits: embedder.hits, misses: embedder.misses },
};
writePrivate(privatePath("batch2", "2c", "graph-check-d2.json"), JSON.stringify(report, null, 1));
console.log(JSON.stringify(report));
