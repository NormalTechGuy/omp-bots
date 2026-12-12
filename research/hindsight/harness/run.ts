/**
 * Runner (design v2 §9.1, §3.4, Delta 2 items 6-8): replays a timeline into
 * one arm, asks each query once the arm holds everything available before
 * the query's availability cut (`sourceCut`: `now`, or `historyAsOf` in D1
 * complete-history mode), applies the resolver with the common authority
 * setup (unless the arm runs without it: A.prod, C.native, F) and the
 * renderer, overfetches up to 3 rounds until the bundle is saturated, and
 * records the exact bundle, rendered keys, stage timings and cuts in the run
 * manifest.
 *
 * Failures: an error or timeout of the arm's own recall (`candidates()`)
 * renders an empty bundle, is recorded with its message and counted (§5.6).
 * Everything else propagates and stops the run, never scored as an empty
 * bundle: hard stops (HsrStop: ledger caps, shim stops), resolver and
 * conflict-check errors (e.g. UnpreparedPairError), renderer errors, replay
 * and settle failures, and any candidate returned by the floor arm F.
 */

import type { ArmSpec } from "./arm";
import { type AuthoritySetup, emptyCounts, type ResolvedCandidate, resolve, sourceCut } from "./authority";
import { HsrStop } from "./llm";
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
	/** Common authority setup; required when `spec.resolver` (Delta 2 item 6). */
	authority?: AuthoritySetup;
	/** Per-query recall timeout (ms); default 60 s. */
	timeoutMs?: number;
	snapshotEvery?: number;
	/** Existing run directory parent (tests); default P/runs. */
	runsDir?: string;
	/** Resume this run id: allowed only when inputs, config and code match its manifest. */
	runId?: string;
	/** A prebuilt arm (tests); otherwise spec.factory. */
	arm?: MemoryArm;
}

export interface AnswerOptions {
	authority?: AuthoritySetup;
	timeoutMs?: number;
	runId?: string;
}

function withTimeout<T>(p: Promise<T>, msLimit: number, what: string): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const timer = setTimeout(() => reject(new Error(`${what} timed out after ${msLimit} ms`)), msLimit);
	p.then(resolve, reject).finally(() => clearTimeout(timer));
	return promise;
}

/** "overlay+conflict", "not applicable: …" or "none (no resolver)" for the manifest. */
function authorityLabel(spec: ArmSpec, authority: AuthoritySetup | undefined): string {
	if (!spec.resolver) return "none (no resolver)";
	if (!authority) throw new Error(`arm ${spec.id} runs with the resolver but no authority setup was given (overlay+conflict or notApplicable with a reason)`);
	if ("notApplicable" in authority) {
		if (!authority.notApplicable.trim()) throw new Error("authority notApplicable needs a reason");
		return `not applicable: ${authority.notApplicable}`;
	}
	return "overlay+conflict";
}

/**
 * Complete-history mode is for LongMemEval only (Delta 2 item 7): the
 * timeline must be a D1 timeline and every item available before the cut.
 */
function checkHistoryMode(q: RecallQuery, index: TimelineIndex): void {
	if (q.history === undefined && q.historyAsOf === undefined) return;
	if (q.history !== "complete" || !q.historyAsOf) throw new Error(`query ${q.queryId}: history mode needs history "complete" and historyAsOf`);
	if (!index.datasetId.startsWith("d1")) throw new Error(`query ${q.queryId}: complete-history mode is only allowed on D1 (dataset ${index.datasetId})`);
	if (!(index.lastAvailable < Date.parse(q.historyAsOf))) throw new Error(`query ${q.queryId}: historyAsOf ${q.historyAsOf} does not follow every item of the history`);
}

/** One query against an arm whose state is already at the query's availability cut. */
export async function answerQuery(arm: MemoryArm, spec: ArmSpec, index: TimelineIndex, q: RecallQuery, opts: AnswerOptions = {}): Promise<QueryRecord> {
	checkHistoryMode(q, index);
	authorityLabel(spec, opts.authority);
	const queryTruncated = q.text.length > QUERY_CHARS;
	const query: RecallQuery = queryTruncated ? { ...q, text: q.text.slice(0, QUERY_CHARS) } : q;
	const timings = { ingestMs: 0, settleMs: 0, candidatesMs: 0, resolveMs: 0, renderMs: 0 };
	let rendered: Rendered = { bundle: "", bundleBytes: 0, items: [], budgetCut: 0 };
	let counts: ResolverCounts = emptyCounts();
	let rounds = 0;
	let candidateCount = 0;
	let error: string | undefined;
	let prevCount = -1;
	for (let round = 0; round < OVERFETCH_ROUNDS; round++) {
		rounds = round + 1;
		let t0 = performance.now();
		let cands: Candidate[];
		try {
			cands = await withTimeout(arm.candidates(query, round), opts.timeoutMs ?? 60_000, `candidates(${q.queryId})`);
		} catch (e) {
			if (e instanceof HsrStop) throw e;
			// The arm's own recall failed or timed out: scored as an empty bundle (§5.6).
			error = String((e as Error)?.message ?? e).slice(0, 500);
			rendered = { bundle: "", bundleBytes: 0, items: [], budgetCut: 0 };
			break;
		}
		timings.candidatesMs += performance.now() - t0;
		candidateCount = cands.length;
		if (spec.strictEmpty) {
			if (cands.length) throw new Error(`floor arm ${spec.id} returned ${cands.length} candidate(s)`);
			break;
		}
		t0 = performance.now();
		let resolved: ResolvedCandidate[];
		if (spec.resolver) {
			const r = await resolve(cands, query, { view: index, authority: opts.authority as AuthoritySetup });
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
 * A whole run: queries in availability-cut order (stable by query id),
 * replay before each, one record per query. Reopening a run id resumes only
 * when its manifest binding matches (inputs, arm config, authority, code);
 * queries already recorded are skipped, and the replay reuses snapshots bound
 * to the same binding. A replay, settle, resolver or hard-stop failure stops
 * the run (status failed) and rethrows.
 */
export async function runArm(o: RunOptions): Promise<RunManifest> {
	const index = new TimelineIndex(o.timeline);
	const authority = authorityLabel(o.spec, o.authority);
	for (const q of o.queries) checkHistoryMode(q, index);
	const ids = new Set(o.queries.map(q => q.queryId));
	if (ids.size !== o.queries.length) throw new Error("duplicate query ids");
	const cutMs = (q: RecallQuery) => Date.parse(sourceCut(q));
	const queries = [...o.queries].sort((a, b) => cutMs(a) - cutMs(b) || (a.queryId < b.queryId ? -1 : a.queryId > b.queryId ? 1 : 0));
	const config = o.config ?? {};
	const writer = new RunWriter(
		{ armId: o.spec.id, datasetId: o.timeline.datasetId, split: o.split, variant: o.variant },
		{
			armConfig: config,
			resolver: o.spec.resolver,
			authority,
			data: { timelineSha256: sha256Json(o.timeline), queriesSha256: sha256Json(o.queries), items: o.timeline.items.length, removals: o.timeline.removals.length, queries: o.queries.length },
			...(o.runsDir ? { runsDir: o.runsDir } : {}),
			...(o.runId ? { runId: o.runId } : {}),
		},
	);
	const m = writer.manifest;
	for (const done of writer.completed) if (!ids.has(done)) throw new Error(`run ${m.runId} holds a record for unknown query ${done}`);
	const arm = o.arm ?? (await o.spec.factory({ runDir: m.runDir, datasetId: o.timeline.datasetId, config }));
	const replay = new Replay(index, arm, { runDir: m.runDir, binding: m.binding, ...(o.snapshotEvery ? { snapshotEvery: o.snapshotEvery } : {}) });
	try {
		await replay.start();
		for (const q of queries) {
			if (writer.completed.has(q.queryId)) continue;
			const before = { ingest: replay.stats.ingestMs, settle: replay.stats.settleMs };
			await replay.advanceTo(sourceCut(q));
			const t0 = performance.now();
			const rec = await answerQuery(arm, o.spec, index, q, { ...(o.authority ? { authority: o.authority } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), runId: m.runId });
			m.timings.queryMs += performance.now() - t0;
			rec.timings.ingestMs = replay.stats.ingestMs - before.ingest;
			rec.timings.settleMs = replay.stats.settleMs - before.settle;
			writer.record(rec);
		}
		m.counts.events = index.events.length;
		m.counts.deduplicated = index.deduplicated;
		m.counts.restores += replay.stats.restores;
		m.timings.ingestMs += replay.stats.ingestMs;
		m.timings.settleMs += replay.stats.settleMs;
		writer.finish("ok");
		return m;
	} catch (e) {
		writer.finish("failed", String((e as Error)?.message ?? e));
		throw e;
	} finally {
		await arm.close();
	}
}
