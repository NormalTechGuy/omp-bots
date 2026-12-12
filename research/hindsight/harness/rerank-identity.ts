/**
 * Package 2a acceptance "unavailable → exact A" at the arm level (design v2
 * §2 M1/M2): on LME dev questions, arm A (ProductionArm without experiments)
 * and B.rr arms whose reranker is unavailable (rejects at load; never answers
 * within the 2 s timeout, shortened here to 50 ms) must return identical
 * candidates (refs, texts, scores, via, order) in manual and auto mode and in
 * every overfetch round. Also checks the run with the real reranker
 * differs (so the comparison is not vacuous).
 *
 *   bun research/hindsight/harness/rerank-identity.ts [questions=10]  → P/batch2/2a/identity.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { OnnxReranker } from "../../../src/brain/rerank";
import type { BrainExperiments, Embedder, RerankEvent, Reranker } from "../../../src/core/types";
import { ARM, type D1Item, type D1Query } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { ProductionArm } from "./arm-a";
import type { RecallQuery } from "./types";

const OUT = ensurePrivateDir(privatePath("batch2", "2a"));
const count = Number(process.argv[2] ?? 10);
const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

const cache = new CachedEmbedder();
const shared: Embedder = { model: cache.model, embed: (t, r) => cache.embed(t, r), close: async () => {} };
const down: Reranker = { model: "down", score: () => Promise.reject(new Error("model failed to load")) };
const hang: Reranker = { model: "hang", score: () => new Promise(() => {}) };
const real = new OnnxReranker({ modelDir: privatePath("models", "hs-rerank-1"), threads: 4, batch: 8 });
const events: Record<string, RerankEvent[]> = { down: [], hang: [], real: [] };
const ex = (name: "down" | "hang" | "real", reranker: Reranker): BrainExperiments => ({
	rerank: {
		reranker,
		text: () => undefined, // replaced by the arm
		candidates: 20,
		timeoutMs: name === "hang" ? 50 : 2000,
		auto: { mode: "replace", threshold: 0.5 },
		onEvent: e => events[name]?.push(e),
	},
});

const splits = JSON.parse(fs.readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[] };
const queries = new Map(jsonl<D1Query>(`${ARM}/queries.jsonl`).map(q => [q.queryId, q]));
const work = ensurePrivateDir(path.join(OUT, "identity-work"));
let compared = 0;
let differing = 0;
let realDiffers = 0;
for (const qtok of splits.dev.slice(0, count)) {
	const q = queries.get(qtok) as D1Query;
	const items = jsonl<D1Item>(`${ARM}/haystacks/${qtok}.jsonl`);
	const arms = {
		A: new ProductionArm({ id: "A", dir: path.join(work, qtok, "A"), embedder: shared, overfetch: true }),
		down: new ProductionArm({ id: "B.rr-down", dir: path.join(work, qtok, "down"), embedder: shared, overfetch: true, experiments: ex("down", down) }),
		hang: new ProductionArm({ id: "B.rr-hang", dir: path.join(work, qtok, "hang"), embedder: shared, overfetch: true, experiments: ex("hang", hang) }),
		real: new ProductionArm({ id: "B.rr", dir: path.join(work, qtok, "real"), embedder: shared, overfetch: true, experiments: ex("real", real) }),
	};
	for (const arm of Object.values(arms)) {
		await arm.ingest(items);
		const s = await arm.settle();
		if (!s.ok) throw new Error(`${qtok}: settle failed`);
	}
	for (const mode of ["manual", "auto"] as const) {
		for (const round of [0, 1]) {
			const rq: RecallQuery = { queryId: qtok, text: q.text, project: q.project, now: q.now, mode, budgetBytes: mode === "auto" ? 2400 : 12000, limit: mode === "auto" ? 8 : 12 };
			const a = JSON.stringify(await arms.A.candidates(rq, round));
			for (const k of ["down", "hang"] as const) {
				compared++;
				if (JSON.stringify(await arms[k].candidates(rq, round)) !== a) differing++;
			}
			if (JSON.stringify(await arms.real.candidates(rq, round)) !== a) realDiffers++;
		}
	}
	for (const arm of Object.values(arms)) await arm.close();
}
await real.close();
fs.rmSync(work, { recursive: true, force: true });
cache.assertComplete();
const fallbacks = (k: string) => (events[k] ?? []).filter(e => e.fallback).length;
const result = {
	questions: Math.min(count, splits.dev.length),
	compared,
	differing,
	realDiffers,
	events: { down: events.down?.length, downFallbacks: fallbacks("down"), hang: events.hang?.length, hangFallbacks: fallbacks("hang"), real: events.real?.length, realFallbacks: fallbacks("real") },
};
writePrivate(path.join(OUT, "identity.json"), `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify(result));
process.exit(differing === 0 ? 0 : 1);
