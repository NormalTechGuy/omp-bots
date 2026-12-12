/**
 * Runner (design v2 §9.1, §3.4): replays a timeline into one arm, asks each
 * query at its `now`, applies the resolver (unless the arm is A.prod or
 * C.native) and the renderer, overfetches up to 3 rounds until the bundle is
 * saturated, and records the exact bundle, rendered keys, stage timings and
 * cuts in the run manifest. A recall error or timeout renders an empty
 * bundle, is recorded with its message and counted (§5.6).
 */

import type { ArmSpec } from "./arm";
import { emptyCounts, type OwnerOverlay, type ResolvedCandidate, type ResolveOptions, resolve } from "./authority";
import { type RunManifest, RunWriter, sha256Json } from "./manifest";
import { QUERY_CHARS, type Rendered, renderBundle } from "./render";
import { Replay, TimelineIndex } from "./replay";
import type { Candidate, MemoryArm, QueryRecord, RecallQuery, ResolverCounts, Timeline } from "./types";

export const OVERFETCH_ROUNDS = 3;

export interface RunOptions {
	spec: ArmSpec;
	/** Arm config (merged into the factory context and hashed into the manifest). */
	config?: Record<string, unknown>;
	timeline: Timeline;
	queries: RecallQuery[];
	split: string;
	variant: string;
	overlay?: OwnerOverlay;
	/** Fixed conflict check (§3.3 step 6). */
	conflict?: ResolveOptions["conflict"];
	/** Per-query recall timeout (ms); default 60 s. */
	timeoutMs?: number;
	snapshotEvery?: number;
	/** Existing run directory parent (tests); default P/runs. */
	runsDir?: string;
	/** Resume an existing run id (its snapshots.json is reused). */
	runId?: string;
	/** A prebuilt arm (tests); otherwise spec.factory. */
	arm?: MemoryArm;
}

function withTimeout<T>(p: Promise<T>, msLimit: number, what: string): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const timer = setTimeout(() => reject(new Error(`${what} timed out after ${msLimit} ms`)), msLimit);
	p.then(resolve, reject).finally(() => clearTimeout(timer));
	return promise;
}

/** One query against an arm whose state is already at `q.now`. */
export async function answerQuery(arm: MemoryArm, spec: ArmSpec, index: TimelineIndex, q: RecallQuery, opts: { overlay?: OwnerOverlay; conflict?: ResolveOptions["conflict"]; timeoutMs?: number; runId?: string } = {}): Promise<QueryRecord> {
	const queryTruncated = q.text.length > QUERY_CHARS;
	const query: RecallQuery = queryTruncated ? { ...q, text: q.text.slice(0, QUERY_CHARS) } : q;
	const timings = { ingestMs: 0, settleMs: 0, candidatesMs: 0, resolveMs: 0, renderMs: 0 };
	let rendered: Rendered = { bundle: "", bundleBytes: 0, items: [], budgetCut: 0 };
	let counts: ResolverCounts = emptyCounts();
	let rounds = 0;
	let candidateCount = 0;
	let error: string | undefined;
	try {
		let prevCount = -1;
		for (let round = 0; round < OVERFETCH_ROUNDS; round++) {
			rounds = round + 1;
			let t0 = performance.now();
			const cands: Candidate[] = await withTimeout(arm.candidates(query, round), opts.timeoutMs ?? 60_000, `candidates(${q.queryId})`);
			timings.candidatesMs += performance.now() - t0;
			candidateCount = cands.length;
			t0 = performance.now();
			let resolved: ResolvedCandidate[];
			if (spec.resolver) {
				const r = await resolve(cands, query, { view: index, ...(opts.overlay ? { overlay: opts.overlay } : {}), ...(opts.conflict ? { conflict: opts.conflict } : {}) });
				resolved = r.items;
				counts = r.counts;
			} else resolved = cands.map(c => ({ ...c, cls: "record" as const }));
			timings.resolveMs += performance.now() - t0;
			t0 = performance.now();
			rendered = renderBundle(query, resolved, { labels: spec.resolver, ...(spec.excerptChars ? { excerptChars: spec.excerptChars } : {}) });
			timings.renderMs += performance.now() - t0;
			// Saturated (limit reached or the budget cut items) or nothing new: stop overfetching.
			if (rendered.items.length >= query.limit || rendered.budgetCut > 0 || cands.length <= prevCount || cands.length === 0) break;
			prevCount = cands.length;
		}
	} catch (e) {
		error = String((e as Error)?.message ?? e).slice(0, 500);
		rendered = { bundle: "", bundleBytes: 0, items: [], budgetCut: 0 };
	}
	const rec: QueryRecord = {
		runId: opts.runId ?? "",
		armId: arm.id,
		queryId: q.queryId,
		now: q.now,
		mode: q.mode,
		queryTruncated,
		bundle: rendered.bundle,
		bundleBytes: rendered.bundleBytes,
		items: rendered.items,
		overfetchRounds: rounds,
		candidateCount,
		budgetCut: rendered.budgetCut,
		resolver: counts,
		timings,
	};
	if (error) rec.error = error;
	return rec;
}

/**
 * A whole run: queries in time order (stable by query id), replay before
 * each, manifest written as it goes. Returns the manifest. A replay or settle
 * failure stops the run (status failed) and rethrows.
 */
export async function runArm(o: RunOptions): Promise<RunManifest> {
	const index = new TimelineIndex(o.timeline);
	const queries = [...o.queries].sort((a, b) => Date.parse(a.now) - Date.parse(b.now) || (a.queryId < b.queryId ? -1 : a.queryId > b.queryId ? 1 : 0));
	const config = o.config ?? {};
	const writer = new RunWriter(
		{ armId: o.spec.id, datasetId: o.timeline.datasetId, split: o.split, variant: o.variant },
		{
			armConfig: config,
			resolver: o.spec.resolver,
			data: { timelineSha256: sha256Json(o.timeline), queriesSha256: sha256Json(o.queries), items: o.timeline.items.length, removals: o.timeline.removals.length, queries: o.queries.length },
			...(o.runsDir ? { runsDir: o.runsDir } : {}),
			...(o.runId ? { runId: o.runId } : {}),
		},
	);
	const m = writer.manifest;
	const arm = o.arm ?? (await o.spec.factory({ runDir: m.runDir, datasetId: o.timeline.datasetId, config }));
	const replay = new Replay(index, arm, { runDir: m.runDir, ...(o.snapshotEvery ? { snapshotEvery: o.snapshotEvery } : {}) });
	try {
		await replay.start();
		for (const q of queries) {
			const before = { ingest: replay.stats.ingestMs, settle: replay.stats.settleMs };
			await replay.advanceTo(q.now);
			const t0 = performance.now();
			const rec = await answerQuery(arm, o.spec, index, q, { ...(o.overlay ? { overlay: o.overlay } : {}), ...(o.conflict ? { conflict: o.conflict } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), runId: m.runId });
			m.timings.queryMs += performance.now() - t0;
			rec.timings.ingestMs = replay.stats.ingestMs - before.ingest;
			rec.timings.settleMs = replay.stats.settleMs - before.settle;
			writer.record(rec);
		}
		m.counts.events = index.events.length;
		m.counts.deduplicated = index.deduplicated;
		m.counts.restores = replay.stats.restores;
		m.timings.ingestMs = replay.stats.ingestMs;
		m.timings.settleMs = replay.stats.settleMs;
		writer.finish("ok");
		return m;
	} catch (e) {
		writer.finish("failed", String((e as Error)?.message ?? e));
		throw e;
	} finally {
		await arm.close();
	}
}
