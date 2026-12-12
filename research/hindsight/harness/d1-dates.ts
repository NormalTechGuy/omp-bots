/**
 * D1 session dates through the A family (follow-up to package 1g, 2026-12-12).
 * LongMemEval turns are session units; production gives a session unit its
 * entry's timestamp and renders it in the label, so arm A.prod (and A, B.*)
 * must render each turn's session date. For each D1 dev question (or all):
 *
 *   1. arm A.prod (ProductionArm, D1 vector cache) replays the haystack and
 *      answers the question in manual and automatic mode;
 *   2. the vector cache must answer every embedding (0 misses: the embedded
 *      text did not change, only the label line) and every embeddable unit
 *      must have a vector;
 *   3. every rendered item's label must carry its turn's mention time
 *      (`[session · YYYY-MM-DD HH:MM]`; D1 units carry no project, as in the
 *      1c freeze);
 *   4. the same haystack written as omp session journals and read by
 *      production's ContextService (as `datasets/lme.cache-check.ts` does)
 *      gives the reference bundle; with refs mapped back to item ids, the
 *      arm's bundle must be byte-identical, or the two raw index results
 *      (limit + 4) must hold the same score sequence with ids differing only
 *      inside groups of equal score (`tieOrder`: production breaks score ties
 *      by unit id; journal and item ids are padded to sort alike, so this
 *      should not occur).
 *
 *   bun research/hindsight/harness/d1-dates.ts [dev|all|<tok>,<tok>…]   → P/batch1/1g/d1-dates-<which>.json
 */

import { readFileSync, rmSync } from "node:fs";
import { BrainIndex } from "../../../src/brain/index";
import { ContextService, formatBundle } from "../../../src/brain/service";
import type { LibraryReader } from "../../../src/core/types";
import { ARM, D1, type D1Item, type D1Query, itemId } from "../datasets/lme.common";
import { CachedEmbedder } from "../datasets/lme.embed-cache";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { Replay, TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import type { RecallMode, RecallQuery } from "./types";

const which = process.argv[2] ?? "dev";
const splits = JSON.parse(readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[]; test: string[] };
const toks = which === "all" ? [...splits.dev, ...splits.test] : which === "dev" ? splits.dev : which.split(",");
const queries = new Map(
	readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Query)
		.map(q => [q.queryId, q]),
);
const MODES: Record<RecallMode, { limit: number; budget: number }> = { auto: { limit: 8, budget: 2400 }, manual: { limit: 12, budget: 12_000 } };

/**
 * Journal ids. Every slot's file carries the question token as its session
 * id and each turn the entry id `NNN-TTT` (slot, turn), so the journal unit id
 * `s:<tok>/NNN-TTT` (a) is unique across the haystack's sessions (entry ids
 * repeated across sessions, as `t<turn>` in lme.cache-check.ts, make
 * production treat same-dated turns of two sessions as copies of one message
 * and keep one), (b) sorts as the arm's item ids `<tok>/sNNN/tTTT` do
 * (production breaks score ties by id) and (c) has the same length, so the
 * byte budget cuts both bundles alike.
 */
const entryId = (slot: number, turn: number) => `${String(slot).padStart(3, "0")}-${String(turn).padStart(3, "0")}`;
const fromEntry = (tok: string, e: string) => {
	const [slot, turn] = e.split("-").map(Number);
	return itemId(tok, slot as number, turn as number);
};

/** Production label time of a session unit (service.ts `label`). */
const labelTime = (iso: string) => iso.slice(0, 16).replace("T", " ");

const out = ensurePrivateDir(privatePath("batch1", "1g"));
const totals = { questions: 0, bundles: 0, items: 0, datedItems: 0, identical: 0, tieOrder: 0, differ: 0, armMisses: 0, prodMisses: 0, incompleteVectors: 0 };
const diffs: unknown[] = [];
for (const tok of toks) {
	const root = ensurePrivateDir(`${D1}/tmp/1g-dates/${tok}`);
	rmSync(root, { recursive: true, force: true });
	ensurePrivateDir(`${root}/library`);
	const items = readFileSync(assertPrivate(`${ARM}/haystacks/${tok}.jsonl`), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D1Item);
	const q = queries.get(tok) as D1Query;
	const byId = new Map(items.map(i => [i.id, i]));

	// 1-3: the arm.
	const armEmb = new CachedEmbedder();
	const arm = new ProductionArm({ id: "A.prod", dir: `${root}/arm`, embedder: armEmb, overfetch: false });
	const index = new TimelineIndex({ datasetId: `d1/${tok}`, items, removals: [] });
	const replay = new Replay(index, arm, { runDir: root, snapshotEvery: 1_000_000 });
	await replay.start();
	// LongMemEval supplies complete histories (§4.1: `now` is an anchor only, some sessions are dated after it):
	// the arm holds every turn, as the journals do.
	await replay.advanceTo(new Date(Math.max(...items.map(i => Date.parse(i.availableAt))) + 1000).toISOString());
	const armBundles = new Map<RecallMode, string>();
	for (const mode of ["manual", "auto"] as const) {
		const rq: RecallQuery = { queryId: `${tok}:${mode}`, text: q.text, project: q.project, now: q.now, mode, budgetBytes: MODES[mode].budget, limit: MODES[mode].limit };
		const rec = await answerQuery(arm, getArm("A.prod"), index, rq, { timeoutMs: 600_000 });
		if (rec.error) throw new Error(`${rq.queryId}: ${rec.error}`);
		armBundles.set(mode, rec.bundle);
		totals.bundles++;
		for (const it of rec.items) {
			totals.items++;
			const src = byId.get(it.ref);
			if (src && it.text.startsWith(`[session · ${labelTime(src.mentionedAt)}] `)) totals.datedItems++;
		}
	}
	const settle = await arm.settle();
	if (!settle.ok) totals.incompleteVectors += settle.pending;
	totals.armMisses += armEmb.stats.misses;

	// 4: production ContextService over the same haystack as omp session journals (lme.cache-check.ts layout).
	const files = new Map<string, string[]>();
	for (const it of items) {
		const p = `${root}/${it.unit.path}`;
		const lines = files.get(p) ?? [JSON.stringify({ type: "session", version: 3, id: tok, timestamp: it.availableAt, cwd: "/lme" })];
		lines.push(
			JSON.stringify({
				type: "message",
				id: entryId(it.order[0], it.order[1]),
				parentId: it.order[1] > 0 ? entryId(it.order[0], it.order[1] - 1) : null,
				timestamp: it.mentionedAt,
				message: { role: it.kind === "owner" ? "user" : "assistant", content: [{ type: "text", text: it.text }] },
			}),
		);
		files.set(p, lines);
	}
	for (const [p, lines] of files) writePrivate(p, `${lines.join("\n")}\n`);
	const lib: LibraryReader = { root: `${root}/library`, read: () => undefined, list: () => [] };
	const prodEmb = new CachedEmbedder();
	const prodIndex = new BrainIndex({ dbPath: `${root}/prod.sqlite`, embedder: prodEmb, queryEmbedMs: 600_000 });
	const service = new ContextService({ index: prodIndex, lib, agentFolder: "PM", sessionsDirs: [`${root}/sessions`], projects: {} });
	await service.reconcile();
	await prodIndex.embedded();
	// Journal unit ids s:<tok>/<eeee> → item ids <tok>/sNNN/tNNN (the arm's refs; same length).
	const mapRef = (bundle: string) => bundle.replace(/^ref: s:([^\s/]+)\/(\d{3}-\d{3})$/gm, (_m, t: string, e: string) => `ref: ${fromEntry(t, e)}`);
	for (const mode of ["manual", "auto"] as const) {
		const items0 = await service.search({ text: q.text.slice(0, 2000), limit: MODES[mode].limit, ...(mode === "auto" ? { auto: true } : {}) }, MODES[mode].budget);
		const prod = mapRef(formatBundle(items0, MODES[mode].budget));
		const armB = armBundles.get(mode) ?? "";
		const sq = { text: q.text.slice(0, 2000), limit: MODES[mode].limit + 4, ...(mode === "auto" ? { auto: true } : {}) };
		const groups = (hits: { unit: { id: string }; score: number }[], map: (id: string) => string) => {
			const g = new Map<number, Set<string>>();
			for (const h of hits) g.set(h.score, (g.get(h.score) ?? new Set()).add(map(h.unit.id)));
			return g;
		};
		const toItem = (id: string) => id.replace(/^s:([^\s/]+)\/(\d{3}-\d{3})$/, (_m, t: string, e: string) => fromEntry(t, e));
		const ah = await arm.index.search(sq);
		const ph = await prodIndex.search(sq);
		const ag = groups(ah, x => x);
		const pg = groups(ph, toItem);
		const lastScore = ah[ah.length - 1]?.score;
		const tie =
			ah.length === ph.length &&
			ah.every((h, i) => h.score === ph[i]?.score) &&
			[...ag].every(([sc, ids]) => sc === lastScore || (ids.size === pg.get(sc)?.size && [...ids].every(x => pg.get(sc)?.has(x))));
		if (prod === armB) totals.identical++;
		else if (tie) {
			totals.tieOrder++;
			if (diffs.length < 10) diffs.push({ tok, mode, tie: true, arm: armB.slice(0, 1500), prod: prod.slice(0, 1500) });
		}
		else {
			totals.differ++;
			if (diffs.length < 10) diffs.push({ tok, mode, arm: armB.slice(0, 1500), prod: prod.slice(0, 1500), armHits: ah.map(h => [h.unit.id, h.score]), prodHits: ph.map(h => [toItem(h.unit.id), h.score]), armUnits: arm.index.files("session").length });
		}
	}
	totals.prodMisses += prodEmb.stats.misses;
	prodIndex.close();
	await arm.close();
	totals.questions++;
	rmSync(root, { recursive: true, force: true });
}
const report = { at: new Date().toISOString(), which, ...totals, ok: totals.armMisses === 0 && totals.prodMisses === 0 && totals.incompleteVectors === 0 && totals.datedItems === totals.items && totals.differ === 0, diffs };
writePrivate(`${out}/d1-dates-${which}.json`, `${JSON.stringify(report, null, 1)}\n`);
console.log(JSON.stringify({ ...report, diffs: diffs.length }));
process.exit(report.ok ? 0 : 1);
