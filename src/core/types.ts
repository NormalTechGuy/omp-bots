/**
 * Shared contracts between omp-bots modules. Modules depend on these types,
 * never on each other's internals. Pure modules (context, library, memory,
 * brain, observer) must not import omp packages at runtime so they can be
 * tested with `bun test` alone; the extension adapts omp objects to these.
 */

// ---------------------------------------------------------------------------
// Configuration (~/.config/omp-bots/config.json)
// ---------------------------------------------------------------------------

export interface BotsConfig {
	version: 1;
	/** Library root (default "~/Agents"). */
	library?: string;
	defaultAgent?: string;
	agents: Record<string, AgentConfig>;
}

export interface AgentConfig {
	/** Display name, e.g. "PM". */
	name: string;
	/** omp profile name (default: the agent id). */
	profile?: string;
	/** Library folder name (default: `name`). */
	folder?: string;
	/** Identity template under agents/<template>/ in the app (default: the agent id). */
	template?: string;
	model?: string;
	thinking?: string;
	defaultProject?: string;
	projects: Record<string, ProjectConfig>;
	/** Extra environment for the agent process, e.g. GLAB_CONFIG_DIR. `~` is expanded. */
	env?: Record<string, string>;
	tern?: { label?: string; keys?: string[] };
	context?: Partial<ContextSettings>;
	observer?: Partial<ObserverSettings>;
	brain?: Partial<BrainSettings>;
}

export interface ProjectConfig {
	/** Repository path (`~` allowed). */
	path: string;
	/** GitLab project path, informational for the agent. */
	gitlab?: string;
	/** Repo-relative files copied verbatim into the fixed rules block (e.g. docs/decisions.md). */
	rules?: string[];
	/** Repo-relative globs of documents to index for search (default: none). */
	docs?: string[];
}

export interface ContextSettings {
	/** Master switch for the context engine (view trimming + fold). */
	enabled: boolean;
	/** Most recent user turns always shown in full. */
	keepTurns: number;
	/**
	 * Most recent conversation (estimated tokens) always shown in full, also inside one
	 * long owner turn: older output of the current turn may be trimmed beyond this tail.
	 */
	keepTailTokens: number;
	/** Untrimmed aged output (estimated tokens) that triggers a batch cut. */
	batchTokens: number;
	/** Provider prompt-cache lifetime in minutes (Anthropic OAuth: 60). */
	cacheTtlMinutes: number;
	/** Tool output shorter than this (characters) is left as is. */
	minMaskChars: number;
	/** Tool-call argument strings longer than this are shortened in aged messages. */
	argMaxChars: number;
	/** Characters per token used for estimates. */
	charsPerToken: number;
	/** Replace omp's own compaction summary with the library-built fold. */
	fold: boolean;
}

export interface ObserverSettings {
	enabled: boolean;
	/** Model spec or role alias, e.g. "@smol" or "anthropic/claude-haiku-5-5". */
	model: string;
	/** Minutes of idleness before the note-taker runs. */
	idleMinutes: number;
	/** Minimum new conversation (estimated tokens) before it runs. */
	minNewTokens: number;
	/** Commit the library to git after writing. */
	autoCommit: boolean;
}

export interface BrainSettings {
	/** Local embedding model for omp's worker (fastembed id), or false for keyword + graph only. */
	embedModel: string | false;
	/** Byte budget of the automatic recall added to each owner message. */
	recallBytes: number;
	/** Byte budget of the fixed rules block. */
	rulesBytes: number;
}

export const DEFAULT_CONTEXT: ContextSettings = {
	enabled: true,
	keepTurns: 2,
	keepTailTokens: 24_000,
	batchTokens: 50_000,
	cacheTtlMinutes: 60,
	minMaskChars: 400,
	argMaxChars: 600,
	charsPerToken: 2.3,
	fold: true,
};

export const DEFAULT_OBSERVER: ObserverSettings = {
	enabled: true,
	model: "@smol",
	idleMinutes: 10,
	minNewTokens: 4_000,
	autoCommit: true,
};

export const DEFAULT_BRAIN: BrainSettings = {
	embedModel: "fast-bge-base-en-v1.5",
	recallBytes: 2_400,
	rulesBytes: 24_000,
};

/** The agent/project a running session belongs to, resolved by `src/core/config.ts`. */
export interface Identity {
	agentId: string;
	agent: AgentConfig;
	profile: string;
	projectId?: string;
	project?: ProjectConfig;
	/** Absolute project path. */
	projectPath?: string;
	/** Absolute library root. */
	libraryRoot: string;
	/** Absolute agent folder inside the library. */
	agentDir: string;
	/** Agent folder name inside the library (e.g. "PM"). */
	folder: string;
	/** Absolute derived-state dir: <library>/.omp-bots */
	stateDir: string;
	/** Absolute omp profile agent dir: ~/.omp/profiles/<profile>/agent */
	profileDir: string;
	context: ContextSettings;
	observer: ObserverSettings;
	brain: BrainSettings;
}

// ---------------------------------------------------------------------------
// Conversation messages (structural subset of omp's AgentMessage)
// ---------------------------------------------------------------------------

export interface TextBlock {
	type: "text";
	text: string;
	textSignature?: string;
}
export interface ThinkingBlock {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
}
export interface RedactedThinkingBlock {
	type: "redactedThinking";
	data: string;
}
export interface ImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}
export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	intent?: string;
}
export type AssistantBlock = TextBlock | ThinkingBlock | RedactedThinkingBlock | ImageBlock | ToolCallBlock | { type: string };

export interface UserMsg {
	role: "user";
	content: string | (TextBlock | ImageBlock)[];
	synthetic?: boolean;
	attribution?: "user" | "agent";
	timestamp: number;
}
export interface AssistantMsg {
	role: "assistant";
	content: AssistantBlock[];
	timestamp: number;
	model?: string;
	stopReason?: string;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } };
}
export interface ToolResultMsg {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextBlock | ImageBlock)[];
	isError: boolean;
	timestamp: number;
}
export interface CustomMsg {
	role: "custom";
	customType: string;
	content: string | (TextBlock | ImageBlock)[];
	display: boolean;
	timestamp: number;
}
export interface OtherMsg {
	role: "compactionSummary" | "branchSummary" | "bashExecution" | "pythonExecution" | "hookMessage" | "fileMention" | "developer";
	timestamp?: number;
	[key: string]: unknown;
}
export type Msg = UserMsg | AssistantMsg | ToolResultMsg | CustomMsg | OtherMsg;

/** Structural subset of omp's SessionEntry (JSONL line of a session file). */
export interface SessionEntryLike {
	type: string;
	id: string;
	parentId?: string | null;
	timestamp: string;
	message?: Msg;
	customType?: string;
	data?: unknown;
	content?: unknown;
	summary?: string;
	firstKeptEntryId?: string;
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Context engine
// ---------------------------------------------------------------------------

/** A monotonic cut, saved as a session custom entry of type CUT_ENTRY_TYPE. */
export interface CutRecord {
	v: 1;
	/** Messages with timestamp <= throughTs are "aged" (trimmed in the view). */
	throughTs: number;
	/** When the cut was taken (ms). */
	at: number;
	reason: "batch" | "cold" | "manual";
	/**
	 * Effective timestamp of the last owner message when the cut was taken: the
	 * start of the turn then in progress. Aged messages at or after it get the
	 * current-turn rules (tool results and custom messages only; assistant messages
	 * untouched, as the provider requires for an ongoing turn). Absent in cuts
	 * written without it: the turn in progress now is protected instead.
	 */
	openTurnTs?: number;
	/**
	 * Where-things-stand note shown to the model right after the trimmed part
	 * for as long as this is the latest cut (the agent's active work as its
	 * note-taker last wrote it). Kept in the record so the view stays byte-stable.
	 */
	handoff?: string;
}
export const CUT_ENTRY_TYPE = "omp-bots/cut";
/** Custom type of the handoff message the view places after the trimmed part. */
export const HANDOFF_TYPE = "omp-bots/handoff";

// ---------------------------------------------------------------------------
// Library and memory
// ---------------------------------------------------------------------------

export const MEMORY_KINDS = ["preference", "routine", "goal", "context", "episode", "decision", "lesson", "rejected"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_BASES = ["owner-explicit", "owner-confirmed", "observed"] as const;
export type MemoryBasis = (typeof MEMORY_BASES)[number];
export const MEMORY_STATES = ["candidate", "active", "conflicted", "superseded", "withdrawn", "unsupported"] as const;
export type MemoryState = (typeof MEMORY_STATES)[number];

export interface MemoryFrontMatter {
	id: string;
	kind: MemoryKind;
	basis: MemoryBasis;
	state: MemoryState;
	/** "all" or "project:<id>". */
	scope: string;
	created: string;
	updated: string;
	supersedes?: string[];
	superseded_by?: string;
	sources?: string[];
	about?: string[];
	quote?: string;
	/** Why the state changed last (withdrawn, conflicted, unsupported). */
	reason?: string;
	tags?: string[];
}

export interface MemoryNote {
	/** Library-relative path, forward slashes. */
	path: string;
	fm: MemoryFrontMatter;
	statement: string;
	why?: string;
	/** Full body (statement + why + anything else). */
	body: string;
	/** sha256 of the file bytes. */
	hash: string;
	/** True when the file differs from what the memory writer last wrote. */
	ownerEdited: boolean;
}

export interface RememberInput {
	statement: string;
	kind: MemoryKind;
	/** "all" or "project:<id>". */
	scope: string;
	basis: MemoryBasis;
	why?: string;
	sources?: string[];
	about?: string[];
	quote?: string;
	/** Ids or titles of memories this one replaces. */
	supersedes?: string[];
	/** Optional explicit title (file name). */
	title?: string;
}

// ---------------------------------------------------------------------------
// Brain index and context service
// ---------------------------------------------------------------------------

export type UnitSource = "library" | "session" | "doc";

export interface UnitDraft {
	/** Stable id: library "l:<path>#<anchor>", session "s:<sessionId>/<entryId>", doc "d:<project>/<path>#<anchor>". */
	id: string;
	source: UnitSource;
	/** Library-relative path, session file path, or repo-relative doc path. */
	path: string;
	anchor?: string;
	/** library: note kind ("memory", "log", "session-note", "threads", "note"); session: "owner" | "agent" | "tool" | "summary"; doc: "doc". */
	kind: string;
	project?: string;
	/** Memory fields (library memory notes only). */
	memoryKind?: MemoryKind;
	state?: MemoryState;
	scope?: string;
	title: string;
	/** ISO time the unit refers to. */
	ts?: string;
	text: string;
	/** Outgoing links: [relation, target]. Targets are note names (wikilink text), ids or external refs. */
	links?: [string, string][];
	/** Whether this unit should be embedded (owner/agent words, notes; not tool output). */
	embed: boolean;
	/** For session units: byte offset of the JSONL line, to re-read quickly. */
	offset?: number;
}

export interface Unit extends Omit<UnitDraft, "text"> {
	rowid: number;
	hash: string;
	chars: number;
}

export interface SearchQuery {
	text: string;
	/** Current project id; units of other projects are excluded. */
	project?: string;
	sources?: UnitSource[];
	/** Unit kinds to include (default all). */
	kinds?: string[];
	/** Include non-active memories (history). */
	includeInactive?: boolean;
	limit?: number;
	/** Follow links one hop (default true). */
	expand?: boolean;
	/**
	 * Leave out messages of this session that are still in the conversation's view
	 * (session units with ts at or after `excludeSessionSince`, ISO; all of them when
	 * omitted), and their copies in other session files (a copied conversation keeps
	 * entry ids and times). Used by automatic recall so the conversation does not
	 * recall itself.
	 */
	excludeSessionId?: string;
	excludeSessionSince?: string;
	/**
	 * Automatic recall (the context injected before each owner message, not an
	 * explicit search): only units whose match is strong on its own count (vector
	 * similarity, or most of the query's informative terms), so the result may be
	 * empty; owner messages, the agent's replies and library notes and memories
	 * rank above project docs and raw tool output at comparable relevance; links
	 * are not followed.
	 */
	auto?: boolean;
	/** The query's time (ISO), used by research experiments (temporal windows, recency); production ignores it. */
	now?: string;
	/** Research experiments for this query, replacing the index's own (`BrainIndex` option `experiments`). */
	experiments?: BrainExperiments;
}

/** What the brain needs from the library (implemented by `Library` in src/library/notes.ts). */
export interface LibraryReader {
	readonly root: string;
	read(rel: string): { fm: Record<string, unknown> | null; body: string; hash: string; error?: string; mtimeMs: number } | undefined;
	/** Library-relative paths of files under dirRel (forward slashes). */
	list(dirRel: string, opts?: { recursive?: boolean; ext?: string }): string[];
}

export interface Hit {
	unit: Unit;
	score: number;
	via: ("keyword" | "vector" | "link")[];
}

export interface BundleItem {
	type: "memory" | "note" | "session" | "doc";
	/** Unit id; pass to brain_recall for the full text. */
	ref: string;
	title: string;
	excerpt: string;
	when?: string;
	project?: string;
	memory?: { kind: MemoryKind; basis: MemoryBasis; state: MemoryState; scope: string };
	/** Re-read from the source just now and its hash matched (or the index was updated). */
	fresh: boolean;
	/** The memory's supporting document changed since it was written. */
	stale?: boolean;
	via: Hit["via"];
}

// ---------------------------------------------------------------------------
// Research experiments (absent = production behaviour, byte for byte)
// ---------------------------------------------------------------------------

/**
 * Experiment flag groups of the Hindsight research (one group per mechanism).
 * Every field is optional; an absent group leaves search exactly as in production.
 */
export interface BrainExperiments {
	rerank?: RerankExperiment;
	temporal?: TemporalExperiment;
	graph?: GraphExperiment;
}

/** A cross-encoder scoring (query, document) pairs. */
export interface Reranker {
	readonly model: string;
	/** Relevance probabilities in [0, 1], in input order; rejects when the model is unavailable. */
	score(query: string, docs: string[]): Promise<number[]>;
}

/** What a reranked search did (logged by the caller; the search result itself never says). */
export interface RerankEvent {
	mode: "manual" | "auto";
	/** Pairs scored; 0 when nothing was eligible. */
	scored: number;
	ms: number;
	/** Set when the reranker failed or timed out and the search ran the production path. */
	fallback?: "error" | "timeout";
	error?: string;
}

/** M1 (manual search) and M2 (automatic recall gate). */
export interface RerankExperiment {
	reranker: Reranker;
	/** Full text of a unit (the index stores none); undefined leaves the unit with an empty document. */
	text(unit: Unit): string | undefined;
	/** M1: fused units scored in manual search; 0 or absent = manual search unchanged. */
	candidates?: number;
	/** Prefix each document with `[Date: <Month D, YYYY> (<YYYY-MM-DD>)] ` from the unit's time. */
	datePrefix?: boolean;
	/** Longest wait for the scores before the production path runs (default 2,000 ms). */
	timeoutMs?: number;
	/** M2: automatic recall gated by the reranker; absent = automatic recall unchanged. */
	auto?: {
		/** `replace`: p ≥ threshold; `and`: p ≥ threshold and today's absolute floor. */
		mode: "replace" | "and";
		threshold: number;
		/** Fused candidates scored (default 40). */
		candidates?: number;
		/** Candidate floor: cosine at least this (default 0.45)… */
		minCosine?: number;
		/** …or idf keyword share at least this (default 0.5). */
		minShare?: number;
	};
	onEvent?(e: RerankEvent): void;
}

/** M3 (design v2 §2): parts toggled one at a time. */
export interface TemporalExperiment {
	/** T-arm: units with mention time in the parsed window as one more RRF list. */
	arm?: boolean;
	/** T-arm cosine floor (grid 0.1, 0.3). */
	minCos?: number;
	/** T-prox: score × (1 + 0.2·(prox − 0.5)). */
	prox?: boolean;
	/** T-rec: recency multiplier with this decay; absent = off. */
	recency?: "linear-365d" | "exp-30d";
}

/**
 * M4 (design v2 §2, `src/brain/graph.ts`): parts toggled one at a time. The
 * graph tables are kept only by an index opened with a `graph` group (they
 * are built while units are written); a query's own group then selects the parts read.
 */
export interface GraphExperiment {
	/** G-ent: units sharing an entity key (df ≤ 2 % per project scope, ≤ 200 per key). */
	ent?: boolean;
	/** G-adj: a session unit's parent entry and previous/next neighbour within 30 minutes. */
	adj?: boolean;
	/** G-sem: k = 5 nearest neighbours with cosine ≥ 0.80. */
	sem?: boolean;
	/** G-typed: predefined relations (sources, implements, reverts, supersedes). */
	typed?: boolean;
	/** Graph-arm seed cosine floor (grid 0.3, 0.5; default 0.3). */
	seedMinCos?: number;
	/**
	 * A session unit's place in its conversation for G-adj (index option only):
	 * conversation key (default the unit's path), order (default its byte
	 * offset) and parent entry's unit id. Default: session units with an offset, no parent.
	 */
	position?(d: UnitDraft): { session?: string; order: number; parent?: string } | undefined;
}

export interface Embedder {
	readonly model: string;
	/** Vectors in input order, or null when embeddings are unavailable right now. */
	embed(texts: string[], role: "query" | "document"): Promise<Float32Array[] | null>;
	close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Note-taker
// ---------------------------------------------------------------------------

export interface ModelCaller {
	/** One completion; returns text and its cost in USD (0 when unknown). */
	complete(system: string, user: string, opts: { maxTokens: number; signal?: AbortSignal }): Promise<{ text: string; costUsd: number }>;
}
