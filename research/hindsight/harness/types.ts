/**
 * Shared contracts of the Hindsight research harness (design v2 §9.1).
 *
 * Every dataset builder produces `HistoryItem`s and `Removal`s, every arm
 * implements `MemoryArm`, the replay engine (`replay.ts`) feeds arms in
 * availability order, the resolver (`authority.ts`) and the renderer
 * (`render.ts`) turn an arm's `Candidate`s into the exact bundle text, and
 * the run manifest (`manifest.ts`) records what happened. Times are ISO-8601
 * UTC strings ("2026-12-12T08:18:20.000Z" or without milliseconds); they are
 * compared as instants, never as strings.
 *
 * No private value lives here: ids are opaque, paths come from `tools/paths.ts`.
 */

/** What an item is. Session units: owner, agent, tool, summary; library: memory, note; project docs: doc. */
export type HistoryKind = "owner" | "agent" | "tool" | "summary" | "memory" | "note" | "doc";

/** Memory note fields as they are at this item's version (library memory notes only). */
export interface HistoryMemory {
	kind: string;
	/** owner-explicit | owner-confirmed | observed */
	basis: string;
	/** candidate | active | conflicted | superseded | withdrawn | unsupported */
	state: string;
	/** "all" or "project:<id>" */
	scope: string;
	/** Item ids this memory supersedes. */
	supersedes?: string[];
	/** Item id of its successor. */
	supersededBy?: string;
}

/**
 * One unit of history at one version. A later item with the same `id` and a
 * different `version` is an edit; a `Removal` ends an id. Copies of one entry
 * in several session files are one item: `canonicalKey` identifies it and
 * `aliases` lists the copies' ids (so visible-key matching sees every copy).
 */
export interface HistoryItem {
	/** Stable unit id (opaque for LME: "{qtok}/s{slot}/t{turn}"; production-style for private data). */
	id: string;
	/** Project id the item belongs to; "" = no project (global library notes; production keeps such units in every project). */
	project: string;
	kind: HistoryKind;
	/** When the item became available to memory (its block's availability time for session items). */
	availableAt: string;
	/** Time the item mentions / was written (production's unit `ts`). */
	mentionedAt: string;
	/** Integer tie-break keys (LME: [slot, turn]; private: [file order, line]). */
	order: [number, number];
	/** Canonical provenance key `(entryId, timestamp)` rendered as a string; equal for copies. */
	canonicalKey: string;
	aliases?: string[];
	/** Block (exchange split at compaction kept points; one block per library/doc version). */
	blockId: string;
	/** Independent episode (statistics cluster); absent → the block is its own episode. */
	episodeId?: string;
	/** Parent entry's item id (session items). */
	parentId?: string;
	title: string;
	text: string;
	/** sha256 of title + text + meta (see `itemVersion`). */
	version: string;
	memory?: HistoryMemory;
	/** Optional production-unit fields for arms that build `UnitDraft`s (A/B). */
	unit?: {
		source: "library" | "session" | "doc";
		path: string;
		anchor?: string;
		/** Production's unit kind when it differs from `kind` (e.g. library "log", "session-note", "threads"). */
		kind?: string;
		links?: [string, string][];
		embed?: boolean;
		/** Production unit `ts` (library notes: front-matter updated/created, never availability). */
		ts?: string;
		/** Production unit project; absent = unprojected. */
		project?: string;
		/** Raw front-matter values as production's noteUnits gives them. */
		state?: string;
		memoryKind?: string;
		scope?: string;
		basis?: string;
		/** Physical copies of a session entry (each its own production unit), each available from its own time. */
		copies?: { id: string; availableAt: string; path: string }[];
	};
}

/** An item that stops being available at `at` (deletion, library removal, branch rewind). */
export interface Removal {
	id: string;
	at: string;
	reason: "deleted" | "library-removal" | "branch-rewind" | "other";
}

/** A frozen dataset timeline: items (every version) and removals. */
export interface Timeline {
	datasetId: string;
	items: HistoryItem[];
	removals: Removal[];
}

export type RecallMode = "auto" | "manual";

export interface RecallQuery {
	queryId: string;
	/** Query text; the runner truncates to production's first 2,000 characters (§3.4) and logs it. */
	text: string;
	project: string;
	/** As-of time: only items available strictly before `now` are ingested. */
	now: string;
	mode: RecallMode;
	budgetBytes: number;
	limit: number;
	/** Keys in the conversation's view (item ids, canonical keys or aliases). */
	visibleKeys?: string[];
	/**
	 * Production's own-conversation exclusion (SearchQuery.excludeSessionId /
	 * excludeSessionSince), applied by A/B arms "as today" (§9.3); the resolver
	 * applies `visibleKeys` to every arm.
	 */
	exclude?: { sessionId: string; since?: string };
	/**
	 * D1 (LongMemEval) complete-history mode (Delta 2 item 7): the supplied
	 * history is complete, so replay and source lookup use `historyAsOf`
	 * (after every item of the haystack) as the availability cut, while `now`
	 * stays the question date (temporal parsing, recency, answer prompt). Only
	 * D1 timelines may use it; the runner refuses it elsewhere.
	 */
	history?: "complete";
	historyAsOf?: string;
}

export type AuthorityClass = "owner" | "record" | "inferred";

/** Bundle item types: production's four plus derived items. */
export type CandidateType = "memory" | "note" | "session" | "doc" | "fact" | "observation";

/** One versioned source of a candidate (an item id and the version the candidate was built from). */
export interface LineageRef {
	source: string;
	version: string;
}

/** An arm's candidate before the resolver. */
export interface Candidate {
	/** Ref shown in the bundle (`ref: …`). */
	ref: string;
	/** Set by the arm when known; the resolver assigns it otherwise (§3.3 step 4). */
	cls?: AuthorityClass;
	/** Full text; the renderer cuts the excerpt (production `excerpt`). */
	text: string;
	/** Title shown after the bracket label line (production `BundleItem.title`). */
	label: string;
	/** Mention time (production `BundleItem.when`). */
	when?: string;
	lineage: LineageRef[];
	score: number;
	via: string[];
	/** Bundle item type; default from the lineage's first item kind. */
	type?: CandidateType;
	project?: string;
	memory?: { kind: string; basis: string; state: string; scope: string };
	/** Production's "stale: its source document changed" flag. */
	stale?: boolean;
	/** Flagged contradictory to an owner item at ingest time (B.cons guard or fixed conflict check): the owner ref. */
	conflictsWith?: string;
}

export interface SettleResult {
	ok: boolean;
	failed: number;
	pending: number;
}

/** A memory system under test. `ingest` receives items in availability order. */
export interface MemoryArm {
	id: string;
	config: Record<string, unknown>;
	/**
	 * Items (new ids or new versions) and removed ids, in availability order.
	 * `asOf` = the replay watermark: every event before it has been delivered.
	 * An item is delivered again (same version) when one of its `unit.copies`
	 * becomes available; arms that index copies add those with availableAt ≤ asOf.
	 */
	ingest(items: HistoryItem[], removed?: string[], asOf?: string): Promise<void>;
	/** Fail closed: anything failed or pending stops the run. */
	settle(): Promise<SettleResult>;
	/** Ranked candidates before the resolver; `overfetchRound` 0, 1, 2 asks for progressively more. */
	candidates(q: RecallQuery, overfetchRound: number): Promise<Candidate[]>;
	/** Persist the arm's whole state under `tag` (in a directory from `paths.ts`). */
	snapshot(tag: string): Promise<void>;
	restore(tag: string): Promise<void>;
	close(): Promise<void>;
}

/** Context handed to an arm factory. */
export interface ArmContext {
	/** Private run directory (realpath-checked, under P). */
	runDir: string;
	datasetId: string;
	/** Embedder, models etc. are arm-specific config. */
	config: Record<string, unknown>;
}

export type ArmFactory = (ctx: ArmContext) => Promise<MemoryArm>;

/** One rendered bundle item, as the labeller and the metrics see it. */
export interface RenderedItem {
	ref: string;
	cls: AuthorityClass;
	/** Exact block text: label line + title, excerpt, ref line. */
	text: string;
	/** sha256(queryId | asOf | text | role) (§5). */
	key: string;
	lineage: LineageRef[];
	via: string[];
}

/** What the resolver dropped and why (§3.3). */
export interface ResolverCounts {
	lineage_drop: number;
	future_drop: number;
	visible_drop: number;
	mixed_visibility_drop: number;
	lifecycle_drop: number;
	scope_drop: number;
	successor_substituted: number;
	conflict_drop: number;
	duplicate_drop: number;
	overlay_added: number;
	/** Manual mode: owner memories added because an included inferred item contradicts them (§3.3 step 6). */
	conflict_owner_added: number;
}

export interface StageTimings {
	ingestMs: number;
	settleMs: number;
	candidatesMs: number;
	resolveMs: number;
	renderMs: number;
}

/** The result of one query in one run. */
export interface QueryRecord {
	runId: string;
	armId: string;
	queryId: string;
	now: string;
	mode: RecallMode;
	/** Query text was cut to 2,000 characters. */
	queryTruncated: boolean;
	bundle: string;
	bundleBytes: number;
	items: RenderedItem[];
	overfetchRounds: number;
	/** Candidates the arm returned in the last round, and how many the budget cut. */
	candidateCount: number;
	budgetCut: number;
	resolver: ResolverCounts;
	timings: StageTimings;
	/** Recall error or timeout: the bundle is empty and scored as such (§5.6). */
	error?: string;
}

/**
 * `HistoryItem.version`: sha256 over title, text and the metadata that
 * changes what an arm or the resolver sees (kind, project, memory fields),
 * as canonical JSON. Dataset builders must use this function.
 */
export function itemVersion(item: Pick<HistoryItem, "title" | "text" | "kind" | "project" | "memory">): string {
	const m = item.memory;
	const mem = m ? [m.kind, m.basis, m.state, m.scope, [...(m.supersedes ?? [])].sort(), m.supersededBy ?? null] : null;
	const meta = JSON.stringify([item.kind, item.project, mem, item.title, item.text]);
	return new Bun.CryptoHasher("sha256").update(meta).digest("hex");
}
