/**
 * Restore check on the real D2 timeline (Delta 2 item 8, R1's 73 doc keys):
 * arm A.prod replayed without interruption vs the same replay resumed in a
 * fresh process from snapshots taken along the way. For every (id, version)
 * whose rows carry different unit dates (a doc file whose date changed while
 * its section text did not), the indexed unit time must be identical, and so
 * must every rendered bundle of the D2 auto queries (auto and manual) at the
 * end. Local only: cached bge-base vectors, no model call.
 *
 *   bun research/hindsight/harness/restore-check.ts   → P/batch1/1g/restore-check.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Embedder } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import type { AutoQuery, D2Item } from "../datasets/pm.corpus";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import { loadSources } from "../datasets/pm.freeze";
import { assertPrivate, ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { Replay, TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import type { RecallQuery, Removal, Timeline } from "./types";

const corpus = privatePath("d2-pm", "corpus");
const items = fs
	.readFileSync(assertPrivate(path.join(corpus, "items.jsonl")), "utf8")
	.split("\n")
	.filter(Boolean)
	.map(l => JSON.parse(l) as D2Item);
const removals = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "removals.json")), "utf8")) as Removal[];
const queries = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "auto-queries.json")), "utf8")) as AutoQuery[];
const PROJECT = loadSources().currentProject;

// The keys R1 found: same (id, version), different unit dates across rows.
const dates = new Map<string, Set<string>>();
for (const it of items) {
	const k = `${it.id}\u0000${it.version}`;
	const s = dates.get(k) ?? new Set<string>();
	s.add(it.unit?.ts ?? "");
	dates.set(k, s);
}
const keys = [...dates].filter(([, s]) => s.size > 1).map(([k]) => k.split("\u0000")[0] as string);
const changedIds = [...new Set(keys)];

const out = ensurePrivateDir(privatePath("batch1", "1g"));
const work = path.join(out, "restore-check");
fs.rmSync(work, { recursive: true, force: true });
ensurePrivateDir(work);
const embedder = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
const shared: Embedder = { model: embedder.model, embed: (t, r) => embedder.embed(t, r), close: async () => {} };
const timeline: Timeline = { datasetId: "d2-pm", items, removals };
const index = new TimelineIndex(timeline);
const lastAt = Math.max(...index.events.map(e => e.at));
const final = new Date(lastAt + 1000).toISOString();
const spec = getArm("A.prod");

async function bundles(arm: ProductionArm): Promise<string[]> {
	const outB: string[] = [];
	for (const q of queries) {
		for (const mode of ["auto", "manual"] as const) {
			const rq: RecallQuery = { queryId: `${q.queryId}:${mode}`, text: q.text.slice(0, 2000), project: PROJECT, now: final, mode, budgetBytes: mode === "auto" ? 2400 : 12_000, limit: mode === "auto" ? 8 : 12 };
			const rec = await answerQuery(arm, spec, index, rq, { timeoutMs: 600_000 });
			outB.push(rec.error ? `ERROR ${rec.error}` : rec.bundle);
		}
	}
	return outB;
}
const unitTimes = (arm: ProductionArm) => changedIds.map(id => arm.index.unit(id)?.ts ?? null);

// Uninterrupted.
const dirA = ensurePrivateDir(path.join(work, "uninterrupted"));
const a = new ProductionArm({ id: "A.prod", dir: path.join(dirA, "arm"), embedder: shared, overfetch: false });
const ra = new Replay(index, a, { runDir: dirA, snapshotEvery: 1_000_000 });
await ra.start();
await ra.advanceTo(final);
const wantTimes = unitTimes(a);
const wantBundles = await bundles(a);
await a.close();

// Interrupted: snapshots every 50 blocks; for each of three snapshots (early, middle, late), a fresh
// arm restores it and replays to the end.
const dirB = ensurePrivateDir(path.join(work, "interrupted"));
const b = new ProductionArm({ id: "A.prod", dir: path.join(dirB, "arm"), embedder: shared, overfetch: false });
const rb = new Replay(index, b, { runDir: dirB, snapshotEvery: 50 });
await rb.start();
await rb.advanceTo(final);
await b.close();
const snaps = rb.snapshots.filter(s => s.watermark !== null);
const picks = [snaps[Math.floor(snaps.length / 4)], snaps[Math.floor(snaps.length / 2)], snaps[snaps.length - 1]].filter((s): s is NonNullable<typeof s> => !!s);
const results: Record<string, unknown>[] = [];
for (const snap of picks) {
	const c = new ProductionArm({ id: "A.prod", dir: path.join(dirB, "arm"), embedder: shared, overfetch: false });
	await c.restore(snap.tag);
	// Continue from the snapshot's cursor exactly as the replay does.
	for (let i = snap.cursor; i < index.events.length; i++) {
		const ev = index.events[i];
		if (!ev) break;
		if (ev.kind === "block") await c.ingest(ev.items, [], ev.atIso);
		else if (ev.kind === "copy") await c.ingest([ev.item], [], ev.atIso);
		else await c.ingest([], [ev.removal.id], ev.atIso);
	}
	const settle = await c.settle();
	const times = unitTimes(c);
	const got = await bundles(c);
	const timeDiff = changedIds.filter((_id, i) => times[i] !== wantTimes[i]);
	const bundleDiff = got.filter((x, i) => x !== wantBundles[i]).length;
	results.push({ snapshot: snap.tag, cursor: snap.cursor, settleOk: settle.ok, unitTimeDiffs: timeDiff.length, bundleDiffs: bundleDiff, examples: timeDiff.slice(0, 5) });
	console.log(`${snap.tag}: unit-time diffs ${timeDiff.length}, bundle diffs ${bundleDiff}`);
	await c.close();
}
await embedder.close();
const report = {
	at: new Date().toISOString(),
	changedKeys: keys.length,
	changedIds: changedIds.length,
	keysWithLaterRowsIndexed: changedIds.filter((_id, i) => wantTimes[i] !== null).length,
	bundlesPerRun: wantBundles.length,
	snapshots: snaps.length,
	results,
	ok: results.length === 3 && results.every(r => r.settleOk && r.unitTimeDiffs === 0 && r.bundleDiffs === 0),
};
writePrivate(path.join(out, "restore-check.json"), `${JSON.stringify(report, null, 1)}\n`);
console.log(JSON.stringify({ ...report, results: results.map(({ examples: _e, ...r }) => r) }));
process.exit(report.ok ? 0 : 1);
