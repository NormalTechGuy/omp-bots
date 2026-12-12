/**
 * Embedding parity, step 1 (design v2 §3.4): pick the parity texts from dev
 * questions only and embed them with production's embedder (omp's worker,
 * `fast-bge-base-en-v1.5`, through src/embed/omp-worker.ts unchanged).
 *
 *   bun research/hindsight/datasets/lme.parity-omp.ts
 *
 * Texts (seeded, dev split only):
 *   docs      200 turns from dev haystacks other than the ranking haystack
 *   queries   the 60 dev questions + 40 owner turns from other dev haystacks
 *   haystack  every turn of one dev haystack (top-10 rank comparison)
 * Every text is the embedder input production would pass for a session unit
 * (`trim(content)`, see src/brain/adapters.ts contentText; ≤ 4,000 chars).
 * Writes P/d1-lme/parity/texts.json and omp.f32 (rows in texts order:
 * docs, queries, haystack; 768 float32 each, as returned by the worker).
 */

import { readFileSync } from "node:fs";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { assertPrivate, writePrivate } from "../tools/paths";
import { ARM, type D1Item, type D1Query, D1, rankKey, SEED, sha256 } from "./lme.common";

const N_DOCS = 200;
const N_TURN_QUERIES = 40;
const MODEL = "fast-bge-base-en-v1.5";
/** Production's cap on queued unit text (src/brain/index.ts EMBED_MAX_CHARS). */
const UNIT_MAX = 4000;

const splits = JSON.parse(readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[] };
const queries = new Map(
	readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Query)
		.map(q => [q.queryId, q]),
);
const items = (tok: string): D1Item[] =>
	readFileSync(assertPrivate(`${ARM}/haystacks/${tok}.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Item);
const unitText = (it: D1Item): string => it.text.trim().slice(0, UNIT_MAX);

const dev = [...splits.dev].sort((a, b) => rankKey(a).localeCompare(rankKey(b)));
const rankTok = dev[0] as string;
const haystack = items(rankTok).filter(it => unitText(it));
const pool = dev.slice(1).flatMap(tok => items(tok).filter(it => unitText(it)));
const byRank = <T extends D1Item>(xs: T[]): T[] => [...xs].sort((a, b) => sha256(`${SEED}|parity|${a.id}`).localeCompare(sha256(`${SEED}|parity|${b.id}`)));
const docs = byRank(pool).slice(0, N_DOCS);
const docIds = new Set(docs.map(d => d.id));
const turnQueries = byRank(pool.filter(it => it.kind === "owner" && !docIds.has(it.id))).slice(0, N_TURN_QUERIES);
const qTexts = [...dev.map(t => (queries.get(t) as D1Query).text), ...turnQueries.map(unitText)];

const texts = {
	model: MODEL,
	rankingHaystack: rankTok,
	docs: docs.map(d => ({ id: d.id, text: unitText(d) })),
	queries: [...dev.map(t => ({ id: `q:${t}` })), ...turnQueries.map(t => ({ id: `t:${t.id}` }))].map((q, i) => ({ ...q, text: qTexts[i] as string })),
	haystack: haystack.map(d => ({ id: d.id, text: unitText(d) })),
};

const embedder = new OmpWorkerEmbedder({ model: MODEL });
const t0 = performance.now();
const dv = await embedder.embed(texts.docs.map(d => d.text), "document");
const tDocs = performance.now() - t0;
const qv = await embedder.embed(texts.queries.map(q => q.text), "query");
const hv = await embedder.embed(texts.haystack.map(d => d.text), "document");
const total = performance.now() - t0;
await embedder.close();
if (!dv || !qv || !hv) throw new Error("omp worker returned no vectors");
const rows = [...dv, ...qv, ...hv];
const dim = rows[0]?.length ?? 0;
const buf = new Float32Array(rows.length * dim);
rows.forEach((r, i) => buf.set(r, i * dim));
writePrivate(`${D1}/parity/texts.json`, JSON.stringify(texts));
writePrivate(`${D1}/parity/omp.f32`, new Uint8Array(buf.buffer));
const meta = {
	model: MODEL,
	dim,
	rows: rows.length,
	counts: { docs: dv.length, queries: qv.length, haystack: hv.length },
	ms: { docs: Math.round(tDocs), total: Math.round(total) },
	textsPerSecond: Number((rows.length / (total / 1000)).toFixed(2)),
	at: new Date().toISOString(),
};
writePrivate(`${D1}/parity/omp.json`, `${JSON.stringify(meta, null, 1)}\n`);
console.log(JSON.stringify(meta));
