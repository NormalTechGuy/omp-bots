/**
 * D1 vector cache check through production code: for each listed question
 * (default: the 60 dev questions), write its items as omp session journals
 * (one file per slot, as `unit.path` names them), build production's
 * BrainIndex + ContextService over them with `CachedEmbedder`, wait for the
 * embeddings, run the question in manual and automatic mode, and require
 * zero cache misses and a vector for every embeddable unit.
 *
 *   bun research/hindsight/datasets/lme.cache-check.ts [dev|all]
 *
 * Writes P/d1-lme/vectors/cache-check.json. Scratch under P/d1-lme/tmp.
 */

import { Database } from "bun:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { BrainIndex } from "../../../src/brain/index";
import { ContextService } from "../../../src/brain/service";
import type { LibraryReader } from "../../../src/core/types";
import { assertPrivate, ensurePrivateDir, writePrivate } from "../tools/paths";
import { ARM, type D1Item, type D1Query, D1 } from "./lme.common";
import { CachedEmbedder } from "./lme.embed-cache";

const which = process.argv[2] ?? "dev";
const splits = JSON.parse(readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[]; test: string[] };
const toks = which === "all" ? [...splits.dev, ...splits.test] : splits.dev;
const queries = new Map(
	readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Query)
		.map(q => [q.queryId, q]),
);

const stats = { hits: 0, misses: 0 };
const missed: string[] = [];
let model = "";
const rows: { tok: string; units: number; embeddable: number; vectors: number; manualHits: number; autoHits: number }[] = [];
for (const tok of toks) {
	const root = ensurePrivateDir(`${D1}/tmp/cache-check/${tok}`);
	rmSync(root, { recursive: true, force: true });
	ensurePrivateDir(`${root}/library`);
	const items = readFileSync(assertPrivate(`${ARM}/haystacks/${tok}.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Item);
	const files = new Map<string, string[]>();
	for (const it of items) {
		const path = `${root}/${it.unit.path}`;
		const lines = files.get(path) ?? [JSON.stringify({ type: "session", version: 3, id: it.blockId.replace("/", "-"), timestamp: it.availableAt, cwd: "/lme" })];
		lines.push(
			JSON.stringify({
				type: "message",
				id: `t${it.order[1]}`,
				parentId: it.order[1] > 0 ? `t${it.order[1] - 1}` : null,
				timestamp: it.mentionedAt,
				message: { role: it.kind === "owner" ? "user" : "assistant", content: [{ type: "text", text: it.text }] },
			}),
		);
		files.set(path, lines);
	}
	for (const [path, lines] of files) writePrivate(path, `${lines.join("\n")}\n`);
	const lib: LibraryReader = { root: `${root}/library`, read: () => undefined, list: () => [] };
	// The index owns (and closes) its embedder, so each question gets its own reader of the cache.
	const embedder = new CachedEmbedder();
	model = embedder.model;
	const index = new BrainIndex({ dbPath: `${root}/index.sqlite`, embedder });
	const service = new ContextService({ index, lib, agentFolder: "PM", sessionsDirs: [`${root}/sessions/${tok}`], projects: {} });
	await service.reconcile();
	await index.embedded();
	const q = queries.get(tok) as D1Query;
	const manual = await index.search({ text: q.text, limit: 12 });
	const auto = await index.search({ text: q.text, limit: 8, auto: true });
	const db = new Database(`${root}/index.sqlite`, { readonly: true });
	const n = (sql: string): number => db.query<{ n: number }, []>(sql).get()?.n ?? 0;
	rows.push({
		tok,
		units: n("SELECT count(*) n FROM units"),
		embeddable: n("SELECT count(*) n FROM units WHERE embed = 1"),
		vectors: n("SELECT count(*) n FROM vectors"),
		manualHits: manual.length,
		autoHits: auto.length,
	});
	db.close();
	stats.hits += embedder.stats.hits;
	stats.misses += embedder.stats.misses;
	missed.push(...embedder.missed);
	index.close();
	rmSync(root, { recursive: true, force: true });
}
const incomplete = rows.filter(r => r.vectors !== r.embeddable);
const report = {
	at: new Date().toISOString(),
	model,
	questions: rows.length,
	stats,
	missed: missed.slice(0, 20),
	incomplete,
	ok: stats.misses === 0 && incomplete.length === 0,
	units: rows.reduce((s, r) => s + r.units, 0),
	vectors: rows.reduce((s, r) => s + r.vectors, 0),
};
writePrivate(`${D1}/vectors/cache-check-${which}.json`, `${JSON.stringify({ ...report, rows }, null, 1)}\n`);
console.log(JSON.stringify(report));
process.exit(report.ok ? 0 : 1);
