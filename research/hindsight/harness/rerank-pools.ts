/**
 * Reranker inputs for package 2a (design v2 §2 M1, §6 C4), LME dev split only.
 *
 *   pools-dev.jsonl  per dev question: production's query and the exact M1
 *                    documents (`pairDoc`, no date prefix) of the top 50 fused
 *                    units of a manual search (BrainIndex over the question's
 *                    haystack, D1 vector cache, links not followed). Used for
 *                    latency and memory (the documents a deployment would score).
 *   c4-dev.jsonl     §6 C4: per answerable dev question (has_answer turns), the
 *                    first gold turn plus 49 other turns of the same haystack
 *                    (seeded draw), same document pipeline; gold index kept here
 *                    (scorer file, not read by any arm).
 *
 *   bun research/hindsight/harness/rerank-pools.ts   → P/batch2/2a/
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex } from "../../../src/brain/index";
import { pairDoc } from "../../../src/brain/rerank";
import { queryTerms } from "../../../src/brain/tokenize";
import { ARM, type D1Item, type D1Query, SIDECAR, type SidecarRow, sha256 } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { draftOf } from "./arm-a";

const OUT = ensurePrivateDir(privatePath("batch2", "2a"));
const POOL = 50;
const C4_OTHERS = 49;

const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

const side = new Map(jsonl<SidecarRow>(SIDECAR).map(r => [r.qtok, r]));
const splits = JSON.parse(fs.readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[] };
const queries = new Map(jsonl<D1Query>(`${ARM}/queries.jsonl`).map(q => [q.queryId, q]));
const embedder = new CachedEmbedder();
const tmp = ensurePrivateDir(path.join(OUT, "tmp"));

const pools: string[] = [];
const c4: string[] = [];
for (const qtok of splits.dev) {
	const q = queries.get(qtok);
	const s = side.get(qtok);
	if (!q || !s) throw new Error(`dev question ${qtok} missing`);
	const items = jsonl<D1Item>(`${ARM}/haystacks/${qtok}.jsonl`).filter(it => it.text.trim());
	const byId = new Map(items.map(it => [it.id, it]));
	const text = q.text.slice(0, 2000);
	const { words, idents } = queryTerms(text);
	const terms = [...idents, ...words];
	const doc = (it: D1Item): string => pairDoc(it.title, it.text.trim(), terms);

	const dbPath = path.join(tmp, `${qtok}.sqlite`);
	for (const sfx of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${sfx}`, { force: true });
	// BrainIndex.close() closes its embedder; the cache is shared by every question.
	const index = new BrainIndex({ dbPath, embedder: { model: embedder.model, embed: (t, r) => embedder.embed(t, r), close: async () => {} }, queryEmbedMs: 600_000 });
	// Production's session unit text is trimmed (contentText).
	await index.upsert(items.map(it => ({ ...draftOf(it), text: it.text.trim() })));
	await index.embedded();
	const hits = await index.search({ text, project: q.project, limit: POOL, expand: false });
	index.close();
	for (const sfx of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${sfx}`, { force: true });
	embedder.assertComplete();
	pools.push(JSON.stringify({ qtok, query: text, ids: hits.map(h => h.unit.id), docs: hits.map(h => doc(byId.get(h.unit.id) as D1Item)) }));

	if (s.abstention || s.hasAnswerItems.length === 0) continue;
	const gold = byId.get(s.hasAnswerItems[0] as string);
	if (!gold) throw new Error(`gold turn of ${qtok} missing`);
	const golds = new Set(s.hasAnswerItems);
	// Seeded draw: the 49 non-gold turns with the smallest sha256(seed|qtok|id).
	const others = items
		.filter(it => !golds.has(it.id))
		.map(it => ({ it, k: sha256(`2a-c4|${qtok}|${it.id}`) }))
		.sort((a, b) => (a.k < b.k ? -1 : 1))
		.slice(0, C4_OTHERS)
		.map(o => o.it);
	const set = [gold, ...others].map(it => ({ it, k: sha256(`2a-c4-order|${qtok}|${it.id}`) })).sort((a, b) => (a.k < b.k ? -1 : 1));
	c4.push(
		JSON.stringify({
			qtok,
			type: s.type,
			query: text,
			gold: set.findIndex(x => x.it.id === gold.id),
			docs: set.map(x => doc(x.it)),
		}),
	);
}
writePrivate(path.join(OUT, "pools-dev.jsonl"), `${pools.join("\n")}\n`);
writePrivate(path.join(OUT, "c4-dev.jsonl"), `${c4.join("\n")}\n`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(JSON.stringify({ pools: pools.length, c4: c4.length, embed: embedder.stats }));
