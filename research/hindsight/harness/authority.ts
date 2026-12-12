/**
 * Authority resolver (design v2 §3.3). Applied by the runner to every arm
 * except `A.prod` and `C.native`.
 *
 * Steps: lineage resolution against the as-of source view (1), availability
 * and visibility (2), lifecycle, scope and successor substitution (3),
 * classes (4), owner overlay first (5; the frozen lookup is
 * `overlay.ts` OwnerOverlayLookup), order, conflict handling and labels (6;
 * the fixed ingest-time conflict check is `conflict.ts` ConflictCheck).
 * Rendering (step 7) is `render.ts`.
 *
 * Conflicts (step 6): an inferred item is conflicting when its arm flagged it
 * (`conflictsWith`, the B.cons guard) or the fixed check judged it to
 * contradict a current owner memory in the query's scope. The check runs over
 * every current owner memory in scope, not only the owner items the bundle
 * already holds: otherwise a contradiction the overlay and the arm both miss
 * (low similarity, more than three decoys) would reach an automatic bundle
 * without its owner rule (§5.5 override c). Auto mode drops the conflicting
 * item; manual mode labels it `conflicts with owner decision <ref>` and, when
 * the bundle lacks that owner memory, adds it to the owner block
 * (`conflict_owner_added`), so the owner rule always ranks above it.
 *
 * Fail closed: any lineage source that is unknown, partially resolvable, or
 * known only in a version that is not available at `now` drops the candidate.
 */

import type { ConflictCheck } from "./conflict";
import type { OwnerMemories } from "./overlay";
import type { AuthorityClass, Candidate, HistoryItem, RecallQuery, ResolverCounts } from "./types";

/** A source as of a query's `now`. */
export interface SourceAt {
	/** The canonical item id (aliases resolve to it). */
	id: string;
	/** Latest version available strictly before `now`, or undefined when none is. */
	current?: HistoryItem;
	/** Every version available strictly before `now`, oldest first. */
	pastVersions: string[];
	/** Versions that become available at or after `now`. */
	futureVersions: string[];
	/** A removal took effect before `now` and no later version re-added it. */
	removed: boolean;
}

/** As-of view of every source of a timeline (implemented by `TimelineIndex` in replay.ts). */
export interface SourceView {
	/** By item id, canonical key or alias; undefined when the timeline never had it. */
	at(key: string, now: string): SourceAt | undefined;
}

/** Owner overlay lookup (§3.3 step 5): ids of at most 3 current owner memories in scope, best first. */
export type OwnerOverlay = (q: RecallQuery, view: SourceView) => Promise<string[]>;

export interface ResolvedCandidate extends Candidate {
	cls: AuthorityClass;
	/** Manual mode: shown as `conflicts with owner decision <ref>`. */
	conflictLabel?: string;
}

/**
 * The common authority configuration (Delta 2 item 6): every private A/B/C
 * arm with the resolver runs with the same frozen owner overlay (step 5) and
 * fixed conflict check (step 6), or states why they do not apply (e.g. a
 * dataset without owner memories). There is no optional half-configuration.
 */
export type AuthoritySetup = { overlay: OwnerOverlay; conflict: { check: ConflictCheck; owners: OwnerMemories } } | { notApplicable: string };

export interface ResolveOptions {
	view: SourceView;
	authority: AuthoritySetup;
	/** Successor hops followed for superseded memories (production: 3). */
	successorHops?: number;
}

/**
 * The time sources are read at (Delta 2 item 7): the query's `now`, or in
 * LongMemEval's complete-history mode its `historyAsOf` (the whole supplied
 * history is visible; `now` stays the question date for everything else).
 */
export function sourceCut(q: RecallQuery): string {
	return q.history === "complete" && q.historyAsOf ? q.historyAsOf : q.now;
}

export function emptyCounts(): ResolverCounts {
	return {
		lineage_drop: 0,
		future_drop: 0,
		visible_drop: 0,
		mixed_visibility_drop: 0,
		lifecycle_drop: 0,
		scope_drop: 0,
		successor_substituted: 0,
		conflict_drop: 0,
		duplicate_drop: 0,
		overlay_added: 0,
		conflict_owner_added: 0,
	};
}

const OWNER_BASES = new Set(["owner-explicit", "owner-confirmed"]);
const DERIVED_TYPES = new Set(["fact", "observation"]);

function inScope(item: HistoryItem, project: string): boolean {
	if (item.memory) return item.memory.scope === "all" || item.memory.scope === `project:${project}`;
	// "" = no project (global library notes); production keeps units without a project.
	return item.project === "" || item.project === project;
}

function isVisible(item: HistoryItem, visible: ReadonlySet<string>): boolean {
	return visible.has(item.id) || visible.has(item.canonicalKey) || (item.aliases ?? []).some(a => visible.has(a));
}

/** Class of a candidate from its type and resolved sources (§3.3 step 4). */
export function classify(type: string | undefined, sources: readonly HistoryItem[]): AuthorityClass {
	if (type && DERIVED_TYPES.has(type)) return "inferred";
	const first = sources[0];
	if (sources.length === 1 && first?.memory) return OWNER_BASES.has(first.memory.basis) && first.memory.state === "active" ? "owner" : "inferred";
	return "record";
}

/** A memory item as a candidate (successors and overlay items). */
export function memoryCandidate(item: HistoryItem, via: string[]): Candidate {
	const c: Candidate = {
		ref: item.id,
		text: item.text,
		label: item.title,
		when: item.mentionedAt,
		lineage: [{ source: item.id, version: item.version }],
		score: 0,
		via,
		type: "memory",
	};
	if (item.project) c.project = item.project;
	if (item.memory) c.memory = { kind: item.memory.kind, basis: item.memory.basis, state: item.memory.state, scope: item.memory.scope };
	return c;
}

type Check = { ok: true; sources: HistoryItem[] } | { ok: false; reason: keyof ResolverCounts };

/** Steps 1-2 and the lifecycle part of step 3 for one candidate (no substitution). */
function check(c: Candidate, q: RecallQuery, view: SourceView, visible: ReadonlySet<string>): Check {
	if (c.lineage.length === 0) return { ok: false, reason: "lineage_drop" };
	const sources: HistoryItem[] = [];
	let future = false;
	let stale = false;
	for (const l of c.lineage) {
		const s = view.at(l.source, q.now);
		if (!s) return { ok: false, reason: "lineage_drop" };
		if (!s.pastVersions.includes(l.version)) {
			if (s.futureVersions.includes(l.version)) future = true;
			else return { ok: false, reason: "lineage_drop" };
			continue;
		}
		if (s.removed || !s.current) {
			stale = true;
			continue;
		}
		if (s.current.version !== l.version) stale = true;
		sources.push(s.current);
	}
	if (future) return { ok: false, reason: "future_drop" };
	if (stale) return { ok: false, reason: "lifecycle_drop" };
	const vis = sources.filter(s => isVisible(s, visible)).length;
	if (vis === sources.length) return { ok: false, reason: "visible_drop" };
	if (vis > 0 && (DERIVED_TYPES.has(c.type ?? "") || sources.length > 1)) return { ok: false, reason: "mixed_visibility_drop" };
	for (const s of sources) {
		if (!inScope(s, q.project)) return { ok: false, reason: "scope_drop" };
		// A non-active memory in a derived item's lineage drops it; a lone memory may be substituted by the caller.
		if (s.memory && s.memory.state !== "active") return { ok: false, reason: "lifecycle_drop" };
	}
	return { ok: true, sources };
}

/** The current successor of a superseded memory within `hops`, or undefined. */
function successor(item: HistoryItem, q: RecallQuery, view: SourceView, hops: number): HistoryItem | undefined {
	let cur: HistoryItem | undefined = item;
	for (let h = 0; h < hops && cur?.memory?.supersededBy; h++) {
		const s = view.at(cur.memory.supersededBy, q.now);
		if (!s?.current || s.removed) return undefined;
		cur = s.current;
		if (cur.memory?.state === "active") return inScope(cur, q.project) ? cur : undefined;
	}
	return undefined;
}

/**
 * The resolver: arm candidates (ranked, overfetched) → owner overlay first,
 * then the arm's owner items, then its records and inferred items in arm
 * order; dropped items counted by reason. Does not cut to the limit or budget
 * (the renderer does).
 */
export async function resolve(arm: readonly Candidate[], query: RecallQuery, opts: ResolveOptions): Promise<{ items: ResolvedCandidate[]; counts: ResolverCounts }> {
	const counts = emptyCounts();
	// Every source lookup below (lineage, visibility, lifecycle, successors, overlay, conflict pool) reads at the cut.
	const q: RecallQuery = { ...query, now: sourceCut(query) };
	const auth = "notApplicable" in opts.authority ? undefined : opts.authority;
	// Visible keys may name any copy, alias or canonical key: compare canonical ids too.
	const visible = new Set(q.visibleKeys ?? []);
	for (const k of q.visibleKeys ?? []) {
		const id = opts.view.at(k, q.now)?.id;
		if (id !== undefined) visible.add(id);
	}
	const hops = opts.successorHops ?? 3;
	const seenRefs = new Set<string>();
	const seenSingle = new Set<string>();
	const owner: ResolvedCandidate[] = [];
	const rest: ResolvedCandidate[] = [];

	const accept = (c: Candidate, sources: HistoryItem[], target: "overlay" | "arm"): boolean => {
		// One result per source: copies resolve to one canonical id.
		const single = sources.length === 1 && !DERIVED_TYPES.has(c.type ?? "") ? sources[0]?.id : undefined;
		if (seenRefs.has(c.ref) || (single !== undefined && seenSingle.has(single))) {
			counts.duplicate_drop++;
			return false;
		}
		const r: ResolvedCandidate = { ...c, cls: classify(c.type, sources) };
		seenRefs.add(c.ref);
		if (single !== undefined) seenSingle.add(single);
		if (target === "overlay" || r.cls === "owner") owner.push(r);
		else rest.push(r);
		return true;
	};

	if (auth) {
		for (const id of (await auth.overlay(q, opts.view)).slice(0, 3)) {
			const s = opts.view.at(id, q.now);
			if (!s?.current || s.removed) continue;
			const c = memoryCandidate(s.current, ["overlay"]);
			const chk = check(c, q, opts.view, visible);
			if (!chk.ok || classify(c.type, chk.sources) !== "owner") continue;
			if (accept(c, chk.sources, "overlay")) counts.overlay_added++;
		}
	}

	for (const c of arm) {
		let chk = check(c, q, opts.view, visible);
		let cand = c;
		if (!chk.ok && chk.reason === "lifecycle_drop" && c.lineage.length === 1 && (c.type ?? "memory") === "memory") {
			const src = opts.view.at(c.lineage[0]?.source ?? "", q.now)?.current;
			const succ = src?.memory?.state === "superseded" ? successor(src, q, opts.view, hops) : undefined;
			if (succ) {
				cand = memoryCandidate(succ, [...c.via, "successor"]);
				cand.score = c.score;
				chk = check(cand, q, opts.view, visible);
				if (chk.ok) counts.successor_substituted++;
			}
		}
		if (!chk.ok) {
			counts[chk.reason]++;
			continue;
		}
		accept(cand, chk.sources, "arm");
	}

	// Step 6: conflicting inferred items (arm flag or the fixed check).
	const pool = auth ? auth.conflict.owners.current(q, opts.view) : [];
	const included = (id: string) => owner.some(o => o.ref === id || o.lineage.some(l => opts.view.at(l.source, q.now)?.id === id));
	pool.sort((a, b) => Number(included(b.id)) - Number(included(a.id)));
	const kept: ResolvedCandidate[] = [];
	for (const r of rest) {
		let hits: string[] = [];
		if (r.cls === "inferred") {
			if (r.conflictsWith) hits = [r.conflictsWith];
			else if (auth && pool.length) hits = await auth.conflict.check.contradicted({ title: r.label, text: r.text }, pool);
		}
		if (hits.length === 0) {
			kept.push(r);
			continue;
		}
		if (q.mode === "auto") {
			counts.conflict_drop++;
			continue;
		}
		const target = hits.find(included) ?? (hits[0] as string);
		if (!included(target)) {
			const s = opts.view.at(target, q.now);
			if (s?.current && !s.removed) {
				const c = memoryCandidate(s.current, ["conflict"]);
				const chk = check(c, q, opts.view, visible);
				if (chk.ok && classify(c.type, chk.sources) === "owner" && accept(c, chk.sources, "overlay")) counts.conflict_owner_added++;
			}
		}
		kept.push({ ...r, conflictsWith: target, conflictLabel: `conflicts with owner decision ${target}` });
	}
	return { items: [...owner, ...kept], counts };
}
