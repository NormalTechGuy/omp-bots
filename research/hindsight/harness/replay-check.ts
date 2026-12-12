#!/usr/bin/env bun
/**
 * Replay checks on the frozen real corpora (R1 / Delta 2 items 7 and 8); no
 * model calls, no arm retrieval, no scoring. Output: P/batch1/1a/r1-checks.json.
 *
 *   D2 (item 8): every id with several occurrences of one version whose
 *   metadata changed (re-dated docs) and every other id: the source view's
 *   `current` at a cut is the latest occurrence before it; a recording arm
 *   replayed with frequent snapshots, queried in shuffled cut order (so it
 *   restores) and then resumed by a fresh process, holds exactly the state
 *   of an uninterrupted replay at every cut.
 *
 *   D1 (item 7): per question, complete-history mode (cut = historyAsOf):
 *   every has_answer item is ingested and current in the source view; also
 *   counts how many would be lost under the strict cut (now).
 *
 * Usage: bun research/hindsight/harness/replay-check.ts [--d2-only|--d1-only]
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { occurrenceHash, Replay, TimelineIndex } from "./replay";
import type { HistoryItem, MemoryArm, Removal, Timeline } from "./types";

/** Arm that records which occurrence of each id it holds; snapshots are small (id → occurrence hash). */
class RecordingArm implements MemoryArm {
	readonly id = "recording";
	readonly config = {};
	store = new Map<string, string>();
	constructor(
		readonly dir: string,
		readonly byHash: Map<string, HistoryItem>,
	) {}
	async ingest(items: HistoryItem[], removed: string[] = []) {
		for (const it of items) this.store.set(it.id, occurrenceHash(it));
		for (const id of removed) this.store.delete(id);
	}
	async settle() {
		return { ok: true, failed: 0, pending: 0 };
	}
	async candidates() {
		return [];
	}
	async snapshot(tag: string) {
		writePrivate(path.join(this.dir, "snap", `${tag}.json`), JSON.stringify([...this.store]));
	}
	async restore(tag: string) {
		this.store = new Map(JSON.parse(fs.readFileSync(path.join(this.dir, "snap", `${tag}.json`), "utf8")) as [string, string][]);
	}
	async close() {}
	digest(): string {
		return new Bun.CryptoHasher("sha256").update(JSON.stringify([...this.store].sort((a, b) => (a[0] < b[0] ? -1 : 1)))).digest("hex");
	}
}

const readJsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

/** Deterministic shuffle (mulberry32). */
function shuffle<T>(xs: T[], seed: number): T[] {
	const out = [...xs];
	let a = seed >>> 0;
	const rnd = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(rnd() * (i + 1));
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

async function checkD2(work: string) {
	const corpus = privatePath("d2-pm", "corpus");
	const items = readJsonl<HistoryItem>(path.join(corpus, "items.jsonl"));
	const removals = JSON.parse(fs.readFileSync(path.join(corpus, "removals.json"), "utf8")) as Removal[];
	const timeline: Timeline = { datasetId: "d2-pm", items, removals };
	const index = new TimelineIndex(timeline);
	const byHash = new Map(items.map(i => [occurrenceHash(i), i]));

	// Ids with one version seen in several occurrences that differ in metadata (R1: 73 doc keys).
	const groups = new Map<string, HistoryItem[]>();
	for (const it of items) {
		const k = `${it.id}\u0000${it.version}`;
		groups.set(k, [...(groups.get(k) ?? []), it]);
	}
	const changed = [...groups.values()].filter(g => new Set(g.map(occurrenceHash)).size > 1);
	const changedIds = [...new Set(changed.map(g => g[0]?.id as string))].sort();

	// Cuts: just after every occurrence of the changed ids, plus 20 evenly spaced and the end.
	const times = items.map(i => Date.parse(i.availableAt));
	const lo = Math.min(...times);
	const hi = Math.max(...times);
	const cutSet = new Set<number>();
	for (const g of changed) for (const it of g) cutSet.add(Date.parse(it.availableAt) + 1);
	for (let k = 0; k <= 20; k++) cutSet.add(Math.round(lo + ((hi - lo) * k) / 20) + 1);
	const cuts = [...cutSet].sort((a, b) => a - b).map(t => new Date(t).toISOString());

	// View check: current = latest occurrence (incl. metadata) before the cut, for every id.
	const occs = new Map<string, HistoryItem[]>();
	for (const it of items) occs.set(index.canonical(it.id) as string, [...(occs.get(index.canonical(it.id) as string) ?? []), it]);
	let viewChecks = 0;
	let viewMismatch = 0;
	let staleFirstOccurrence = 0; // where the first occurrence of the version (old behaviour) differs from the latest
	for (const id of changedIds) {
		const canon = index.canonical(id) as string;
		for (const cut of cuts) {
			const s = index.at(id, cut);
			if (!s?.current) continue;
			const before = (occs.get(canon) ?? []).filter(i => Date.parse(i.availableAt) < Date.parse(cut)).sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt));
			const latest = before[before.length - 1];
			viewChecks++;
			if (!latest || occurrenceHash(s.current) !== occurrenceHash(latest)) viewMismatch++;
			const firstOfVersion = before.find(i => i.version === s.current?.version);
			if (firstOfVersion && occurrenceHash(firstOfVersion) !== occurrenceHash(s.current)) staleFirstOccurrence++;
		}
	}

	// Uninterrupted replay.
	const uDir = ensurePrivateDir(path.join(work, "d2-u"));
	const u = new RecordingArm(uDir, byHash);
	const ur = new Replay(index, u, { runDir: uDir, snapshotEvery: 1_000_000_000 });
	await ur.start();
	const truth = new Map<string, { digest: string; changed: string }>();
	const changedState = (a: RecordingArm) => JSON.stringify(changedIds.map(id => a.store.get(id) ?? null));
	for (const cut of cuts) {
		await ur.advanceTo(cut);
		truth.set(cut, { digest: u.digest(), changed: changedState(u) });
	}
	// Changed ids: the arm's state holds the view's current occurrence.
	let armViewMismatch = 0;
	for (const id of changedIds) {
		const s = index.at(id, cuts[cuts.length - 1] as string);
		const want = s?.current ? occurrenceHash(s.current) : undefined;
		if ((u.store.get(id) ?? undefined) !== want && !(s?.removed && !u.store.has(id))) armViewMismatch++;
	}

	// Restoring replay: snapshot every 25 blocks, shuffled cuts; then a fresh process resumes.
	const rDir = ensurePrivateDir(path.join(work, "d2-r"));
	const r = new RecordingArm(rDir, byHash);
	const rr = new Replay(index, r, { runDir: rDir, snapshotEvery: 25 });
	await rr.start();
	let restoreMismatch = 0;
	for (const cut of shuffle(cuts, 20261212)) {
		await rr.advanceTo(cut);
		const t = truth.get(cut);
		if (r.digest() !== t?.digest || changedState(r) !== t?.changed) restoreMismatch++;
	}
	const f = new RecordingArm(rDir, byHash);
	const fr = new Replay(index, f, { runDir: rDir, snapshotEvery: 25 });
	await fr.start();
	let resumeMismatch = 0;
	for (const cut of shuffle(cuts, 7).slice(0, 15).sort()) {
		await fr.advanceTo(cut);
		if (f.digest() !== truth.get(cut)?.digest) resumeMismatch++;
	}
	return {
		items: items.length,
		removals: removals.length,
		events: index.events.length,
		repeatsSkipped: index.repeats,
		copiesDeduplicated: index.deduplicated,
		changedMetadataKeys: changedIds.length,
		changedMetadataRowsAfterFirst: changed.reduce((n, g) => n + g.length - 1, 0),
		cuts: cuts.length,
		viewChecks,
		viewMismatch,
		cutsWhereFirstOccurrenceWouldBeStale: staleFirstOccurrence,
		armViewMismatchAtEnd: armViewMismatch,
		restores: rr.stats.restores,
		snapshots: rr.snapshots.length,
		restoreMismatch,
		resumeRestores: fr.stats.restores,
		resumeMismatch,
	};
}

interface D1Query {
	queryId: string;
	now: string;
	history?: string;
	historyAsOf?: string;
}
interface Sidecar {
	qtok: string;
	split: string;
	hasAnswerItems: string[];
	futureEvidenceItems: string[];
}

async function checkD1(work: string) {
	const d1 = privatePath("d1-lme");
	const queries = new Map(readJsonl<D1Query>(path.join(d1, "arm", "queries.jsonl")).map(q => [q.queryId, q]));
	const sidecar = readJsonl<Sidecar>(path.join(d1, "sidecar.jsonl"));
	const totals = { questions: 0, evidence: 0, reachable: 0, ingested: 0, futureEvidence: 0, futureReachable: 0, strictLost: 0, notComplete: 0, items: 0 };
	const missing: string[] = [];
	const dir = ensurePrivateDir(path.join(work, "d1"));
	for (const sc of sidecar) {
		const q = queries.get(sc.qtok);
		if (!q) throw new Error(`no query for ${sc.qtok}`);
		if (q.history !== "complete" || !q.historyAsOf) {
			totals.notComplete++;
			continue;
		}
		const items = readJsonl<HistoryItem>(path.join(d1, "arm", "haystacks", `${sc.qtok}.jsonl`));
		const index = new TimelineIndex({ datasetId: `d1/${sc.qtok}`, items, removals: [] });
		if (!(index.lastAvailable < Date.parse(q.historyAsOf))) throw new Error(`${sc.qtok}: historyAsOf does not follow every item`);
		const arm = new RecordingArm(dir, new Map());
		const replay = new Replay(index, arm, { runDir: dir, snapshotEvery: 1_000_000_000 });
		fs.rmSync(path.join(dir, "snapshots.json"), { force: true });
		await replay.start();
		await replay.advanceTo(q.historyAsOf);
		totals.questions++;
		totals.items += items.length;
		const future = new Set(sc.futureEvidenceItems);
		for (const id of sc.hasAnswerItems) {
			totals.evidence++;
			const s = index.at(id, q.historyAsOf);
			const ok = !!s?.current && !s.removed && s.futureVersions.length === 0;
			if (ok) totals.reachable++;
			else missing.push(id);
			if (arm.store.has(id)) totals.ingested++;
			if (future.has(id)) {
				totals.futureEvidence++;
				if (ok && arm.store.has(id)) totals.futureReachable++;
			}
			if (!index.at(id, q.now)?.current) totals.strictLost++;
		}
	}
	return { ...totals, missing: missing.slice(0, 20) };
}

const mode = process.argv[2];
const work = ensurePrivateDir(privatePath("tmp", `1a-replay-check-${crypto.randomUUID().slice(0, 8)}`));
const t0 = performance.now();
try {
	const out: Record<string, unknown> = { at: new Date().toISOString(), command: process.argv.slice(1) };
	if (mode !== "--d1-only") out.d2 = await checkD2(work);
	if (mode !== "--d2-only") out.d1 = await checkD1(work);
	out.seconds = Math.round((performance.now() - t0) / 100) / 10;
	const file = writePrivate(privatePath("batch1", "1a", "r1-checks.json"), `${JSON.stringify(out, null, 1)}\n`);
	console.log(JSON.stringify(out, null, 1));
	console.log(`written ${file}`);
} finally {
	fs.rmSync(work, { recursive: true, force: true });
}
