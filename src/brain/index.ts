/**
 * The brain index: one SQLite file per agent holding, for every unit of
 * knowledge (library note or section, session message, project document
 * section), its metadata, a contentless FTS5 keyword index (porter-stemmed
 * words plus trigrams for identifiers), an optional embedding vector and its
 * outgoing links. The unit text itself is never stored: the index is derived
 * and can be rebuilt from the sources at any time.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type BrainExperiments,
	type Embedder,
	type GraphExperiment,
	type Hit,
	MEMORY_KINDS,
	MEMORY_STATES,
	type RerankExperiment,
	type SearchQuery,
	type Unit,
	type UnitDraft,
	type UnitSource,
} from "../core/types";
import { wikiTarget } from "../library/frontmatter";
import { queryTerms, trigramMatch, wordsMatch } from "./tokenize";
import { AUTO_CANDIDATES, AUTO_MIN_COSINE, AUTO_MIN_SHARE, pairDoc, scoreOrFallback } from "./rerank";
import { parseWindow, type TemporalCandidate, temporalEntries, temporalFactor, type TimeWindow } from "./temporal";
import { DEFAULT_SEED_MIN_COS, GraphStore, SEEDS } from "./graph";

/**
 * Bump when the schema or what is indexed changes: an index with another
 * version is dropped and rebuilt. v2: tool output capped lower in the
 * trigram table. v3: notes take their project from a front matter
 * `project` too.
 */
const SCHEMA_VERSION = 3;
/** Reciprocal rank fusion constant. */
const RRF_K = 60;
const EMBED_BATCH = 32;
/** Texts longer than this stay out of the trigram table (bounds its size). */
const TRIGRAM_MAX_CHARS = 20_000;
/** Lower trigram cap for tool output (kind "tool"), the bulk of a session journal. */
const TRIGRAM_MAX_TOOL_CHARS = 8_000;
/** Characters of a unit queued for embedding (the embedder truncates further). */
const EMBED_MAX_CHARS = 4000;
/** Score factor for a unit reached over one link from a result. */
const LINK_DAMP = 0.5;
/** Supersession steps followed from a superseded memory to the current one. */
const SUCCESSOR_HOPS = 3;
const DEFAULT_LIMIT = 12;
/** Longest wait for the query embedding before searching without vectors (model still loading). */
const DEFAULT_QUERY_EMBED_MS = 4000;
/**
 * Vector candidates at or below this cosine are ignored. Checked on
 * fast-bge-base-en-v1.5: 8 related query/passage pairs scored 0.50–0.71,
 * 56 unrelated pairs a median of 0.37 (max 0.47).
 */
const DEFAULT_MIN_SIMILARITY = 0.4;
/*
 * Automatic recall (SearchQuery.auto). Fused RRF scores are relative, so a unit is
 * recalled only on an absolute signal: its relevance, cosine + AUTO_SHARE_WEIGHT ×
 * keyword share (the query's idf-weighted terms the unit holds), at least
 * AUTO_MIN_RELEVANCE; or a keyword match holding most of the query's informative
 * weight (the path for units without a vector, or when the query vector is late).
 * Calibrated with fast-bge-base-en-v1.5 on 76 owner messages replayed against a
 * 4.9k-unit PM index, 2,186 candidates model-judged relevant/loose/unrelated: units at
 * cosine 0.4–0.5 were 10% relevant, at 0.6+ 41%, at 0.7+ 65%; keyword share added
 * precision at every cosine; project docs were rarely relevant below cosine 0.65;
 * raw tool output was 6% relevant at any keyword share. Acknowledgements ("great!
 * are you ready to get to work?") topped out at cosine 0.48–0.56 and recall nothing.
 */
/** Least relevance (cosine + share bonus − doc penalty) for automatic recall. */
const AUTO_MIN_RELEVANCE = 0.58;
/** Relevance bonus for a unit holding all of the query's idf-weighted terms. */
const AUTO_SHARE_WEIGHT = 0.1;
/** Project doc sections need this much more cosine than conversation and memory. */
const AUTO_DOC_PENALTY = 0.05;
/** A keyword match counts when the unit holds this share of the query's idf weight… */
const AUTO_MIN_KEYWORD_SHARE = 0.8;
/**
 * …terms worth this much, a term counting ln(N/df)/ln(N) (1 when only this unit
 * has it, near 0 when every unit does), and every identifier-like term. Rejects
 * acknowledgements whose few words occur everywhere.
 */
const AUTO_MIN_KEYWORD_WEIGHT = 1.4;
/** Rank factor by origin: conversation, memories and notes first, then summaries, docs, tool output. */
function autoWeight(row: { source: string; kind: string }): number {
	if (row.source === "doc") return 0.8;
	if (row.source !== "session") return 1;
	return row.kind === "tool" ? 0.6 : row.kind === "summary" ? 0.9 : 1;
}
/** After the embedder failed, missing vectors are not backfilled for this long. */
const EMBED_RETRY_MS = 10 * 60_000;
const SOURCES: readonly UnitSource[] = ["library", "session", "doc"];
const VIA_ORDER: readonly Hit["via"][number][] = ["keyword", "vector", "link"];

const SCHEMA = `
CREATE TABLE units (
	rowid INTEGER PRIMARY KEY,
	id TEXT NOT NULL UNIQUE,
	source TEXT NOT NULL,
	path TEXT NOT NULL,
	anchor TEXT,
	kind TEXT NOT NULL,
	project TEXT,
	memory_kind TEXT,
	state TEXT,
	scope TEXT,
	title TEXT NOT NULL,
	ts TEXT,
	hash TEXT NOT NULL,
	meta TEXT NOT NULL,
	chars INTEGER NOT NULL,
	line_offset INTEGER,
	embed INTEGER NOT NULL
);
CREATE INDEX units_by_path ON units(source, path);
CREATE VIRTUAL TABLE fts_words USING fts5(title, text, content='', contentless_delete=1, tokenize='porter unicode61');
CREATE VIRTUAL TABLE fts_tri USING fts5(title, text, content='', contentless_delete=1, tokenize='trigram');
CREATE TABLE vectors (rowid INTEGER PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, hash TEXT NOT NULL, vec BLOB NOT NULL);
CREATE TABLE links (src_rowid INTEGER NOT NULL, rel TEXT NOT NULL, target TEXT NOT NULL, target_key TEXT NOT NULL);
CREATE INDEX links_by_src ON links(src_rowid);
CREATE INDEX links_by_target ON links(target_key);
CREATE TABLE unit_keys (ukey TEXT NOT NULL, unit_rowid INTEGER NOT NULL, PRIMARY KEY (ukey, unit_rowid)) WITHOUT ROWID;
CREATE INDEX unit_keys_by_rowid ON unit_keys(unit_rowid);
CREATE TABLE files (
	source TEXT NOT NULL,
	path TEXT NOT NULL,
	project TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime REAL NOT NULL,
	end_offset INTEGER,
	mark TEXT,
	cwd TEXT,
	session_project TEXT,
	PRIMARY KEY (source, path, project)
);
`;

interface UnitRow {
	rowid: number;
	id: string;
	source: string;
	path: string;
	anchor: string | null;
	kind: string;
	project: string | null;
	memory_kind: string | null;
	state: string | null;
	scope: string | null;
	title: string;
	ts: string | null;
	hash: string;
	meta: string;
	chars: number;
	line_offset: number | null;
	embed: number;
}

interface FileRow {
	source: string;
	path: string;
	project: string;
	size: number;
	mtime: number;
	end_offset: number | null;
	mark: string | null;
	cwd: string | null;
	session_project: string | null;
}

/** What the context service remembers about an indexed source file, for incremental reconciles. */
export interface FileState {
	source: UnitSource;
	/** Library-relative path, session file path or repo-relative doc path. */
	path: string;
	/** Doc files: the project they belong to; "" for library and session files. */
	project: string;
	size: number;
	mtimeMs: number;
	/** Session journals: offset just past the last line read. */
	endOffset?: number;
	/** Session journals: fingerprint of the bytes before endOffset (detects rewrites). */
	mark?: string;
	/** Session journals: cwd from the header. */
	cwd?: string;
	/** Session journals: project the units were given ("" for none). */
	sessionProject?: string;
}

export interface UpsertResult {
	added: number;
	updated: number;
	unchanged: number;
}

interface EmbedJob {
	rowid: number;
	hash: string;
	text: string;
}

type Via = Hit["via"][number];

interface Scored {
	row: UnitRow;
	score: number;
	via: Set<Via>;
}

/** sha256 (hex) of a unit's title and text: the unit's content hash. */
export function unitHash(title: string, text: string): string {
	return createHash("sha256").update(`${title}\n${text}`).digest("hex");
}

/**
 * Normalized link key: wikilink brackets/aliases removed, lowercased, a
 * `.md` extension and a `@sha256:…` version suffix (doc sources) dropped.
 */
function linkKey(target: string): string {
	let t = wikiTarget(target).trim().toLowerCase();
	t = t.replace(/@sha256:[0-9a-f…]*$/, "");
	return t.endsWith(".md") ? t.slice(0, -3) : t;
}

/**
 * Keys other units can link to this unit by: its id, and for a head unit
 * (no anchor) its note name and path (library) or `doc:<path>` (doc);
 * session units answer to `session:<sessionId>/<entryId>` and the 8-char
 * session-id form used in memory sources.
 */
function unitKeys(d: UnitDraft): string[] {
	const keys = new Set<string>([linkKey(d.id)]);
	if (d.anchor === undefined && d.source === "library") {
		keys.add(linkKey(d.path));
		keys.add(linkKey(path.posix.basename(d.path)));
	}
	if (d.anchor === undefined && d.source === "doc") keys.add(linkKey(`doc:${d.path}`));
	const s = d.source === "session" ? /^s:([^/]+)\/(.+)$/.exec(d.id) : null;
	if (s?.[1] && s[2]) {
		keys.add(linkKey(`session:${s[1]}/${s[2]}`));
		keys.add(linkKey(`session:${s[1].slice(0, 8)}/${s[2]}`));
	}
	return [...keys];
}

function metaOf(d: UnitDraft): string {
	return JSON.stringify([
		d.source,
		d.path,
		d.anchor ?? null,
		d.kind,
		d.project ?? null,
		d.memoryKind ?? null,
		d.state ?? null,
		d.scope ?? null,
		d.ts ?? null,
		d.offset ?? null,
		d.embed,
		d.links ?? [],
	]);
}

function normalize(v: Float32Array): Float32Array | undefined {
	let sum = 0;
	for (let i = 0; i < v.length; i++) sum += (v[i] as number) * (v[i] as number);
	if (!(sum > 0) || !Number.isFinite(sum)) return undefined;
	const inv = 1 / Math.sqrt(sum);
	const out = new Float32Array(v.length);
	for (let i = 0; i < v.length; i++) out[i] = (v[i] as number) * inv;
	return out;
}

function byScoreThenId(a: Scored, b: Scored): number {
	return b.score - a.score || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0);
}

/**
 * Project isolation, source/kind filters and the asking conversation's own
 * session units (SearchQuery.excludeSessionId/Since). Memory state is
 * checked separately. Mirrors the SQL filter of #ftsList.
 */
function eligible(row: UnitRow, q: SearchQuery): boolean {
	if (q.project !== undefined && row.project !== null && row.project !== q.project) return false;
	if (q.sources?.length && !q.sources.some(s => s === row.source)) return false;
	if (q.kinds?.length && !q.kinds.includes(row.kind)) return false;
	if (!q.excludeSessionId || row.source !== "session" || !row.id.startsWith(`s:${q.excludeSessionId}/`)) return true;
	if (q.excludeSessionSince === undefined) return false;
	return row.ts === null || !(Date.parse(row.ts) >= Date.parse(q.excludeSessionSince));
}

/**
 * A session unit's message identity: entry id and time. omp keeps both when it
 * copies a conversation (fork, cutover, a moved session), so the copies of one
 * message in several session files share it. Undefined for other units.
 */
function messageKey(row: { id: string; source: string; ts: string | null }): string | undefined {
	if (row.source !== "session" || row.ts === null) return undefined;
	const slash = row.id.indexOf("/");
	return slash < 0 ? undefined : `${row.id.slice(slash + 1)}@${row.ts}`;
}

/** Memories count only while active, unless the query asks for history. */
function current(row: UnitRow, q: SearchQuery): boolean {
	return row.kind !== "memory" || q.includeInactive === true || row.state === "active";
}

/**
 * Persistent hybrid index over units. Writes are synchronous SQLite
 * transactions; embeddings are computed in the background (a queue drained
 * in batches of 32), so `upsert` returns once keyword search sees the units
 * and `embedded()` resolves when their vectors are written.
 *
 * Invariants: one row per unit id; a unit whose title+text hash is unchanged
 * is never re-indexed or re-embedded; a vector is only written for the text
 * version it was computed from; when the embedder is unavailable searches
 * run on keywords and links alone.
 */
export class BrainIndex {
	readonly #db: Database;
	readonly #embedder: Embedder | null;
	readonly #queryEmbedMs: number;
	readonly #minSimilarity: number;
	readonly #experiments: BrainExperiments | undefined;
	/** M4 graph tables, kept only when the index was opened with `experiments.graph`. */
	readonly #graph: GraphStore | undefined;
	readonly #queue = new Map<number, EmbedJob>();
	#draining: Promise<void> | undefined;
	#embedFailedAt = 0;
	#vectors: { model: string; version: number; byRowid: Map<number, Float32Array> } | undefined;
	#closed = false;

	/**
	 * Open or create the index at `dbPath` (file mode 0600, WAL). An index
	 * written with another schema version is dropped and rebuilt empty.
	 * `queryEmbedMs` bounds the wait for the query vector (default 4 s);
	 * `minSimilarity`: vector candidates at or below this cosine are ignored (default 0.4).
	 * `experiments`: research flag groups for every search (absent = production; a query's own replace them).
	 */
	constructor(opts: { dbPath: string; embedder?: Embedder | null; queryEmbedMs?: number; minSimilarity?: number; experiments?: BrainExperiments }) {
		fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true, mode: 0o700 });
		fs.closeSync(fs.openSync(opts.dbPath, "a", 0o600));
		fs.chmodSync(opts.dbPath, 0o600);
		this.#db = new Database(opts.dbPath, { create: true, strict: true });
		this.#embedder = opts.embedder ?? null;
		this.#queryEmbedMs = opts.queryEmbedMs ?? DEFAULT_QUERY_EMBED_MS;
		this.#minSimilarity = opts.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
		this.#experiments = opts.experiments;
		this.#db.run("PRAGMA journal_mode = WAL");
		this.#db.run("PRAGMA synchronous = NORMAL");
		this.#db.run("PRAGMA busy_timeout = 5000");
		const version = this.#db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
		if (version !== SCHEMA_VERSION) this.#rebuild();
		const graph = opts.experiments?.graph;
		if (graph) {
			const host = {
				vectors: () => (this.#embedder ? this.#vectorCache(this.#embedder.model) : new Map<number, Float32Array>()),
				linkKey,
				...(graph.position ? { position: graph.position } : {}),
			};
			let opened = GraphStore.open(this.#db, host);
			// The tables are built only while units are written (the index keeps no text): units without them start over.
			if (opened.created && this.#db.query("SELECT 1 FROM units LIMIT 1").get()) {
				this.#rebuild();
				opened = GraphStore.open(this.#db, host);
			}
			this.#graph = opened.store;
		} else {
			GraphStore.drop(this.#db);
		}
	}

	#rebuild(): void {
		const db = this.#db;
		db.transaction(() => {
			const names = (sql: string) => db.query<{ name: string }, []>(sql).all().map(r => r.name);
			for (const name of names("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'")) {
				db.run(`DROP TABLE IF EXISTS "${name}"`);
			}
			for (const name of names("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
				db.run(`DROP TABLE IF EXISTS "${name}"`);
			}
			db.run(SCHEMA);
			db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		})();
	}

	/**
	 * Add or update units. Per unit: same title+text hash and metadata → no
	 * work; metadata only (state, links, offset…) → row and links updated;
	 * text changed → keyword rows replaced and the unit queued for
	 * re-embedding (its previous vector stays until the new one is written).
	 * Units with `embed` that lack a vector for the current text are queued too.
	 */
	async upsert(units: UnitDraft[]): Promise<UpsertResult> {
		const jobs: EmbedJob[] = [];
		const result = this.#db.transaction(() => this.#upsertAll(units, jobs))();
		this.#enqueue(jobs);
		return result;
	}

	/**
	 * Make `units` the complete set for (source, path): upsert them and remove
	 * every other unit indexed at that source and path (only those of
	 * `project`, when given: two projects may index the same repo-relative doc
	 * path). Every unit must have this source and path (else it rejects and changes nothing).
	 */
	async replacePath(
		source: UnitSource,
		unitPath: string,
		units: UnitDraft[],
		project?: string,
	): Promise<UpsertResult & { removed: number }> {
		for (const u of units) {
			if (u.source !== source || u.path !== unitPath) {
				throw new Error(`replacePath(${source}, ${unitPath}): unit ${u.id} belongs to ${u.source}:${u.path}`);
			}
		}
		const jobs: EmbedJob[] = [];
		const result = this.#db.transaction(() => {
			const counts = this.#upsertAll(units, jobs);
			const keep = new Set(units.map(u => u.id));
			const rows =
				project === undefined
					? this.#db.query<{ rowid: number; id: string }, [string, string]>("SELECT rowid, id FROM units WHERE source = ? AND path = ?").all(source, unitPath)
					: this.#db
							.query<{ rowid: number; id: string }, [string, string, string]>("SELECT rowid, id FROM units WHERE source = ? AND path = ? AND project = ?")
							.all(source, unitPath, project);
			let removed = 0;
			for (const r of rows) {
				if (keep.has(r.id)) continue;
				this.#remove(r.rowid);
				removed++;
			}
			return { ...counts, removed };
		})();
		this.#enqueue(jobs);
		return result;
	}

	#upsertAll(units: UnitDraft[], jobs: EmbedJob[]): UpsertResult {
		const counts: UpsertResult = { added: 0, updated: 0, unchanged: 0 };
		const model = this.#embedder?.model;
		for (const d of units) {
			const hash = unitHash(d.title, d.text);
			const meta = metaOf(d);
			const row = this.#db.query<{ rowid: number; hash: string; meta: string }, [string]>("SELECT rowid, hash, meta FROM units WHERE id = ?").get(d.id);
			let rowid: number;
			if (!row) {
				rowid = Number(
					this.#db
						.query(
							`INSERT INTO units (id, source, path, anchor, kind, project, memory_kind, state, scope, title, ts, hash, meta, chars, line_offset, embed)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						)
						.run(...this.#rowValues(d, hash, meta)).lastInsertRowid,
				);
				this.#writeText(rowid, d, false);
				this.#writeLinks(rowid, d, false);
				this.#graph?.onUnit(d, true);
				counts.added++;
			} else {
				rowid = row.rowid;
				if (row.hash === hash && row.meta === meta) {
					counts.unchanged++;
				} else {
					this.#db
						.query(
							`UPDATE units SET id = ?, source = ?, path = ?, anchor = ?, kind = ?, project = ?, memory_kind = ?, state = ?, scope = ?,
							 title = ?, ts = ?, hash = ?, meta = ?, chars = ?, line_offset = ?, embed = ? WHERE rowid = ?`,
						)
						.run(...this.#rowValues(d, hash, meta), rowid);
					if (row.hash !== hash) this.#writeText(rowid, d, true);
					this.#writeLinks(rowid, d, true);
					this.#graph?.onUnit(d, row.hash !== hash);
					counts.updated++;
				}
			}
			if (!d.embed) {
				this.#dropVector(rowid);
				continue;
			}
			if (!model) continue;
			const vec = this.#db.query<{ hash: string }, [number, string]>("SELECT hash FROM vectors WHERE rowid = ? AND model = ?").get(rowid, model);
			if (vec?.hash === hash) continue;
			const text = d.source === "session" ? d.text : `${d.title}\n\n${d.text}`;
			jobs.push({ rowid, hash, text: text.slice(0, EMBED_MAX_CHARS) });
		}
		return counts;
	}

	#rowValues(d: UnitDraft, hash: string, meta: string): (string | number | null)[] {
		return [
			d.id,
			d.source,
			d.path,
			d.anchor ?? null,
			d.kind,
			d.project ?? null,
			d.memoryKind ?? null,
			d.state ?? null,
			d.scope ?? null,
			d.title,
			d.ts ?? null,
			hash,
			meta,
			d.text.length,
			d.offset ?? null,
			d.embed ? 1 : 0,
		];
	}

	#writeText(rowid: number, d: UnitDraft, replace: boolean): void {
		if (replace) {
			this.#db.query("DELETE FROM fts_words WHERE rowid = ?").run(rowid);
			this.#db.query("DELETE FROM fts_tri WHERE rowid = ?").run(rowid);
		}
		this.#db.query("INSERT INTO fts_words (rowid, title, text) VALUES (?, ?, ?)").run(rowid, d.title, d.text);
		const triCap = d.kind === "tool" ? TRIGRAM_MAX_TOOL_CHARS : TRIGRAM_MAX_CHARS;
		const tri = d.text.length > triCap ? "" : d.text;
		this.#db.query("INSERT INTO fts_tri (rowid, title, text) VALUES (?, ?, ?)").run(rowid, d.title, tri);
	}

	#writeLinks(rowid: number, d: UnitDraft, replace: boolean): void {
		if (replace) {
			this.#db.query("DELETE FROM links WHERE src_rowid = ?").run(rowid);
			this.#db.query("DELETE FROM unit_keys WHERE unit_rowid = ?").run(rowid);
		}
		for (const [rel, target] of d.links ?? []) {
			const key = linkKey(target);
			if (key) this.#db.query("INSERT INTO links (src_rowid, rel, target, target_key) VALUES (?, ?, ?, ?)").run(rowid, rel, target, key);
		}
		for (const key of unitKeys(d)) this.#db.query("INSERT OR IGNORE INTO unit_keys (ukey, unit_rowid) VALUES (?, ?)").run(key, rowid);
	}

	#dropVector(rowid: number): void {
		this.#db.query("DELETE FROM vectors WHERE rowid = ?").run(rowid);
		this.#vectors?.byRowid.delete(rowid);
		this.#queue.delete(rowid);
		this.#graph?.onVectorDrop(rowid);
	}

	#remove(rowid: number): void {
		this.#db.query("DELETE FROM fts_words WHERE rowid = ?").run(rowid);
		this.#db.query("DELETE FROM fts_tri WHERE rowid = ?").run(rowid);
		this.#db.query("DELETE FROM links WHERE src_rowid = ?").run(rowid);
		this.#db.query("DELETE FROM unit_keys WHERE unit_rowid = ?").run(rowid);
		this.#dropVector(rowid);
		this.#graph?.onRemove(rowid);
		this.#db.query("DELETE FROM units WHERE rowid = ?").run(rowid);
	}

	// ---- embeddings -------------------------------------------------------------------

	#enqueue(jobs: EmbedJob[]): void {
		if (!this.#embedder || jobs.length === 0 || this.#closed) return;
		for (const job of jobs) {
			this.#queue.delete(job.rowid);
			this.#queue.set(job.rowid, job);
		}
		this.#draining ??= this.#drain().finally(() => {
			this.#draining = undefined;
		});
	}

	async #drain(): Promise<void> {
		const embedder = this.#embedder;
		if (!embedder) return;
		while (this.#queue.size > 0 && !this.#closed) {
			const batch: EmbedJob[] = [];
			for (const [rowid, job] of this.#queue) {
				this.#queue.delete(rowid);
				batch.push(job);
				if (batch.length >= EMBED_BATCH) break;
			}
			let vecs: Float32Array[] | null;
			try {
				vecs = await embedder.embed(
					batch.map(j => j.text),
					"document",
				);
			} catch {
				// A background task has no caller to report to: a throwing embedder counts as unavailable.
				vecs = null;
			}
			if (this.#closed) return;
			if (!vecs || vecs.length !== batch.length) {
				this.#embedFailedAt = Date.now();
				this.#queue.clear();
				return;
			}
			const done = vecs;
			this.#db.transaction(() => {
				batch.forEach((job, i) => this.#writeVector(embedder.model, job, done[i]));
			})();
		}
	}

	#writeVector(model: string, job: EmbedJob, raw: Float32Array | undefined): void {
		const unit = this.#db.query<{ hash: string }, [number]>("SELECT hash FROM units WHERE rowid = ?").get(job.rowid);
		const vec = raw && normalize(raw);
		if (unit?.hash !== job.hash || !vec) return;
		const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
		this.#db.query("INSERT OR REPLACE INTO vectors (rowid, model, dim, hash, vec) VALUES (?, ?, ?, ?, ?)").run(job.rowid, model, vec.length, job.hash, blob);
		if (this.#vectors?.model === model) this.#vectors.byRowid.set(job.rowid, vec);
		this.#graph?.onVector(job.rowid);
	}

	/** Resolves once every queued embedding is written (or dropped because the embedder is unavailable). */
	async embedded(): Promise<void> {
		while (this.#draining) await this.#draining;
	}

	/**
	 * Units that should have a vector for the current model but have none for
	 * their current text, in rowid order after `afterRowid` (default 0), at
	 * most `limit`. Empty without an embedder, while embeddings are queued,
	 * and for 10 minutes after the embedder failed. The caller re-reads their
	 * text and upserts it, which queues them.
	 */
	missingVectors(limit: number, afterRowid = 0): Unit[] {
		const model = this.#embedder?.model;
		if (!model || this.#queue.size > 0 || this.#draining || Date.now() - this.#embedFailedAt < EMBED_RETRY_MS) return [];
		return this.#db
			.query<UnitRow, [string, number, number]>(
				`SELECT u.* FROM units u LEFT JOIN vectors v ON v.rowid = u.rowid AND v.model = ? AND v.hash = u.hash
				 WHERE u.embed = 1 AND v.rowid IS NULL AND u.rowid > ? ORDER BY u.rowid LIMIT ?`,
			)
			.all(model, afterRowid, limit)
			.map(r => this.#toUnit(r));
	}

	// ---- search -------------------------------------------------------------------------

	/**
	 * Hybrid search. Keyword (porter words, plus trigrams for identifier-like
	 * terms) and vector (cosine, when an embedder answers in time) ranks are
	 * fused with reciprocal rank fusion (k = 60). A superseded memory that
	 * matches stands in for its current successor; then (unless
	 * `expand === false`) units one link away from the top results are added
	 * with a damped score. Filters, applied before fusion and to linked
	 * units alike: project isolation (units of another project never appear;
	 * unprojected ones do), sources, kinds, the asking conversation's own
	 * session units (`excludeSessionId`, from `excludeSessionSince` when
	 * given) and their copies in other session files, and memories only while
	 * active unless `includeInactive`. Copies of one message (a copied
	 * conversation) are one result, the asking conversation's copy when it has
	 * one. Order: score descending, then id. Default limit 12.
	 *
	 * With `auto` (automatic recall) a unit takes part only when its own match is
	 * strong (see #autoRelevance); its score is that relevance times its origin's
	 * weight (autoWeight), so the result may be empty, and links are not followed
	 * (a superseded memory still stands in for its successor).
	 */
	async search(q: SearchQuery): Promise<Hit[]> {
		if (this.#closed) return [];
		const ex = q.experiments ?? this.#experiments;
		const limit = Math.max(1, Math.floor(q.limit ?? DEFAULT_LIMIT));
		const depth = Math.max(50, limit * 4);
		const { words, idents } = queryTerms(q.text);
		const lists: { via: Via; rowids: number[] }[] = [];
		const wm = wordsMatch(words);
		if (wm) lists.push({ via: "keyword", rowids: this.#ftsList("fts_words", wm, q, depth) });
		const tm = trigramMatch(idents);
		if (tm) lists.push({ via: "keyword", rowids: this.#ftsList("fts_tri", tm, q, depth) });
		const vec = await this.#vectorList(q, depth, q.auto === true || ex !== undefined);
		if (this.#closed) return [];
		if (vec.rowids.length) lists.push({ via: "vector", rowids: vec.rowids });
		// M3 (research): the query's time window; T-arm = in-window units as one more similarity list.
		const temporal = ex?.temporal;
		const nowMs = q.now === undefined ? Date.now() : Date.parse(q.now);
		const window = temporal ? parseWindow(q.text, nowMs) : undefined;
		if (temporal?.arm && window && vec.query) {
			const rowids = this.#temporalList(q, vec.query, window, temporal.minCos);
			if (rowids.length) lists.push({ via: "vector", rowids });
		}
		const inView = this.#inViewKeys(q);
		const visible = (row: UnitRow): boolean => {
			const key = inView && messageKey(row);
			return !key || !inView.has(key);
		};
		// M4 (research): units linked to the top vector hits; one more list (manual) or extra candidates for the gate (auto).
		const graphRowids = ex?.graph && vec.query ? this.#graphList(q, ex.graph, vec.query, depth, visible) : [];
		if (graphRowids.length && !q.auto) lists.push({ via: "link", rowids: graphRowids });

		const fused = new Map<number, { score: number; via: Set<Via> }>();
		for (const list of lists) {
			list.rowids.forEach((rowid, i) => {
				const e = fused.get(rowid) ?? { score: 0, via: new Set<Via>() };
				e.score += 1 / (RRF_K + i + 1);
				e.via.add(list.via);
				fused.set(rowid, e);
			});
		}
		if (q.auto) for (const rowid of graphRowids) if (!fused.has(rowid)) fused.set(rowid, { score: 0, via: new Set<Via>(["link"]) });
		// M2 (research) also needs every candidate's keyword share.
		const shares = q.auto && ex?.rerank?.auto ? new Map<number, number>() : undefined;
		const relevance = q.auto ? this.#autoRelevance(fused.keys(), words, idents, vec.cosine, shares) : undefined;
		const seeds: Scored[] = [];
		for (const [rowid, e] of fused) {
			const row = this.#row(rowid);
			if (!row || !visible(row)) continue;
			if (!relevance) {
				seeds.push({ row, score: e.score, via: e.via });
				continue;
			}
			const r = relevance(row);
			if (r !== undefined) seeds.push({ row, score: r * autoWeight(row), via: e.via });
		}
		seeds.sort(byScoreThenId);
		// M2 (research): the reranker gates automatic recall; undefined (off, or the reranker failed) = production.
		const gated =
			relevance && ex?.rerank?.auto ? await this.#rerankAuto(q, ex.rerank, fused, visible, relevance, shares, vec.cosine, [...idents, ...words]) : undefined;
		if (this.#closed) return [];

		const results = new Map<number, Scored>();
		// Fused ranks add up; an automatic-recall relevance is a level, so a unit reached twice keeps the higher.
		const add = (row: UnitRow, score: number, via: Iterable<Via>): void => {
			const r = results.get(row.rowid);
			if (r) {
				r.score = q.auto ? Math.max(r.score, score) : r.score + score;
				for (const v of via) r.via.add(v);
			} else {
				results.set(row.rowid, { row, score, via: new Set(via) });
			}
		};
		if (gated) for (const s of gated) add(s.row, s.score, s.via);
		else
			for (const s of seeds) {
				if (current(s.row, q)) add(s.row, s.score, s.via);
				else if (s.row.state === "superseded") {
					for (const next of this.#successors(s.row.rowid)) if (eligible(next, q) && current(next, q)) add(next, s.score, ["link"]);
				}
			}
		// M1 (research): the reranker orders the head of manual search before links are followed.
		if (!q.auto && ex?.rerank?.candidates) {
			await this.#rerankHead(q, ex.rerank, results, [...idents, ...words]);
			if (this.#closed) return [];
		}
		if (q.expand !== false && !q.auto) {
			const top = [...results.values()].sort(byScoreThenId).slice(0, limit);
			for (const r of top) {
				for (const rowid of this.#neighbors(r.row.rowid)) {
					const n = rowid === r.row.rowid ? undefined : this.#row(rowid);
					if (n && eligible(n, q) && visible(n) && current(n, q)) add(n, r.score * LINK_DAMP, ["link"]);
				}
			}
		}
		// M3 (research): T-prox and T-rec scale every result by its mention time.
		if (temporal && (temporal.prox || temporal.recency)) {
			for (const r of results.values()) {
				const when = r.row.ts === null ? Number.NaN : Date.parse(r.row.ts);
				r.score *= temporalFactor(temporal, Number.isFinite(when) ? when : undefined, nowMs, window);
			}
		}
		// One result per message: a copy ranks where its best copy ranks and is shown as the
		// asking conversation's copy when it has one (that file is the one that stays).
		const own = q.excludeSessionId ? `s:${q.excludeSessionId}/` : undefined;
		const out: Scored[] = [];
		const byMessage = new Map<string, Scored>();
		for (const r of [...results.values()].sort(byScoreThenId)) {
			const key = messageKey(r.row);
			const first = key === undefined ? undefined : byMessage.get(key);
			if (key === undefined || first === undefined) {
				if (key !== undefined) byMessage.set(key, r);
				out.push(r);
				continue;
			}
			for (const v of r.via) first.via.add(v);
			if (own && r.row.id.startsWith(own)) first.row = r.row;
		}
		return out.slice(0, limit).map(r => ({ unit: this.#toUnit(r.row), score: r.score, via: VIA_ORDER.filter(v => r.via.has(v)) }));
	}

	/**
	 * M1: the top `rr.candidates` results (score order) get score 1 + p, the
	 * reranker's probability; the rest keep their fused score (< 1). Unchanged
	 * when the reranker fails or times out.
	 */
	async #rerankHead(q: SearchQuery, rr: RerankExperiment, results: Map<number, Scored>, terms: string[]): Promise<void> {
		const head = [...results.values()].sort(byScoreThenId).slice(0, Math.max(0, Math.floor(rr.candidates ?? 0)));
		const docs = head.map(r => pairDoc(r.row.title, rr.text(this.#toUnit(r.row)) ?? "", terms, r.row.ts, rr.datePrefix));
		const probs = await scoreOrFallback(rr, "manual", q.text, docs);
		if (probs) head.forEach((r, i) => (r.score = 1 + (probs[i] as number)));
	}

	/**
	 * M2: the fused top `candidates` (default 40) among visible units with cosine
	 * ≥ `minCosine` (0.45) or keyword share ≥ `minShare` (0.5), superseded
	 * memories replaced by their current successors, scored by the reranker;
	 * kept at p ≥ threshold (mode `and`: and passing today's floor), scored p ×
	 * origin weight. Undefined when the reranker fails or times out.
	 */
	async #rerankAuto(
		q: SearchQuery,
		rr: RerankExperiment,
		fused: ReadonlyMap<number, { score: number; via: Set<Via> }>,
		visible: (row: UnitRow) => boolean,
		relevance: (row: UnitRow) => number | undefined,
		shares: ReadonlyMap<number, number> | undefined,
		cosine: ReadonlyMap<number, number> | undefined,
		terms: string[],
	): Promise<Scored[] | undefined> {
		const gate = rr.auto;
		if (!gate) return undefined;
		const minCos = gate.minCosine ?? AUTO_MIN_COSINE;
		const minShare = gate.minShare ?? AUTO_MIN_SHARE;
		const ranked: { row: UnitRow; score: number; via: Set<Via> }[] = [];
		for (const [rowid, e] of fused) {
			const row = this.#row(rowid);
			if (!row || !visible(row)) continue;
			if ((cosine?.get(rowid) ?? -1) >= minCos || (shares?.get(rowid) ?? 0) >= minShare) ranked.push({ row, score: e.score, via: e.via });
		}
		ranked.sort(byScoreThenId);
		const pool: { row: UnitRow; floor: boolean; via: Set<Via> }[] = [];
		const seen = new Set<number>();
		const take = (row: UnitRow, floor: boolean, via: Set<Via>): void => {
			if (seen.has(row.rowid)) return;
			seen.add(row.rowid);
			pool.push({ row, floor, via });
		};
		for (const c of ranked.slice(0, Math.max(0, Math.floor(gate.candidates ?? AUTO_CANDIDATES)))) {
			const floor = relevance(c.row) !== undefined;
			if (current(c.row, q)) take(c.row, floor, c.via);
			else if (c.row.state === "superseded") {
				for (const next of this.#successors(c.row.rowid)) if (eligible(next, q) && current(next, q)) take(next, floor, new Set<Via>(["link"]));
			}
		}
		const docs = pool.map(p => pairDoc(p.row.title, rr.text(this.#toUnit(p.row)) ?? "", terms, p.row.ts, rr.datePrefix));
		const probs = await scoreOrFallback(rr, "auto", q.text, docs);
		if (!probs) return undefined;
		const kept: Scored[] = [];
		pool.forEach((p, i) => {
			const prob = probs[i] as number;
			if (prob >= gate.threshold && (gate.mode === "replace" || p.floor)) kept.push({ row: p.row, score: prob * autoWeight(p.row), via: p.via });
		});
		return kept.sort(byScoreThenId);
	}

	/**
	 * M3 T-arm: eligible units whose time (`ts`) lies in `window`, ranked by
	 * temporalEntries (cosine ≥ `minCos` against the query vector, pool 60, 10
	 * entry points spread over 8 time buckets).
	 */
	#temporalList(q: SearchQuery, query: Float32Array, window: TimeWindow, minCos?: number): number[] {
		const model = this.#embedder?.model;
		if (!model) return [];
		const vectors = this.#vectorCache(model);
		const from = new Date(window.startMs).toISOString();
		const to = new Date(window.endMs).toISOString();
		const rows = this.#db
			.query<UnitRow, [string, string]>("SELECT * FROM units WHERE ts IS NOT NULL AND julianday(ts) >= julianday(?) - 1 AND julianday(ts) <= julianday(?) + 1")
			.all(from, to);
		const candidates: TemporalCandidate[] = [];
		for (const row of rows) {
			const whenMs = Date.parse(row.ts as string);
			const v = vectors.get(row.rowid);
			if (!v || v.length !== query.length || !Number.isFinite(whenMs) || !eligible(row, q)) continue;
			let cos = 0;
			for (let i = 0; i < v.length; i++) cos += (v[i] as number) * (query[i] as number);
			candidates.push({ key: row.rowid, id: row.id, whenMs, cos });
		}
		return temporalEntries(candidates, window, minCos).map(c => c.key);
	}

	/**
	 * M4 graph arm: seeds = the SEEDS (20) units most similar to the query
	 * with cosine ≥ `seedMinCos` (default 0.3) that are eligible and visible
	 * (ties completed, then by id); candidates = units the graph tables link
	 * them to (parts as `g` says), eligible and visible, best first. Empty
	 * when the index keeps no graph tables.
	 */
	#graphList(q: SearchQuery, g: GraphExperiment, query: Float32Array, depth: number, visible: (row: UnitRow) => boolean): number[] {
		const graph = this.#graph;
		const model = this.#embedder?.model;
		if (!graph || !model) return [];
		const floor = g.seedMinCos ?? DEFAULT_SEED_MIN_COS;
		const scored: [number, number][] = [];
		for (const [rowid, v] of this.#vectorCache(model)) {
			if (v.length !== query.length) continue;
			let cos = 0;
			for (let i = 0; i < v.length; i++) cos += (v[i] as number) * (query[i] as number);
			if (cos >= floor) scored.push([rowid, cos]);
		}
		scored.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
		const seeds: { id: string; cos: number }[] = [];
		for (const [rowid, cos] of scored) {
			if (seeds.length >= SEEDS && cos !== seeds[seeds.length - 1]?.cos) break;
			const row = this.#row(rowid);
			if (row && eligible(row, q) && visible(row)) seeds.push({ id: row.id, cos });
		}
		seeds.sort((a, b) => b.cos - a.cos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		const accept = (id: string): number | undefined => {
			const row = this.#db.query<UnitRow, [string]>("SELECT * FROM units WHERE id = ?").get(id);
			return row && eligible(row, q) && visible(row) ? row.rowid : undefined;
		};
		return graph.candidates(seeds.slice(0, SEEDS), g, q.project, accept, depth);
	}

	/**
	 * Message keys of the asking conversation's units that `q` leaves out
	 * (`excludeSessionId`, from `excludeSessionSince`), so that their copies in
	 * other session files are left out too. Undefined without `excludeSessionId`.
	 */
	#inViewKeys(q: SearchQuery): Set<string> | undefined {
		if (!q.excludeSessionId) return undefined;
		// "0" follows "/", so every id with the prefix `s:<id>/` sorts in [lo, hi) and the id index is used.
		const params: string[] = [`s:${q.excludeSessionId}/`, `s:${q.excludeSessionId}0`];
		let sql = "SELECT id, source, ts FROM units WHERE id >= ? AND id < ? AND source = 'session'";
		if (q.excludeSessionSince !== undefined) {
			sql += " AND IFNULL(julianday(ts) >= julianday(?), 0)";
			params.push(q.excludeSessionSince);
		}
		const keys = new Set<string>();
		for (const row of this.#db.query<{ id: string; source: string; ts: string | null }, string[]>(sql).all(...params)) {
			const key = messageKey(row);
			if (key) keys.add(key);
		}
		return keys;
	}

	#ftsList(table: "fts_words" | "fts_tri", match: string, q: SearchQuery, depth: number): number[] {
		const where: string[] = [];
		const params: (string | number)[] = [match];
		if (q.project !== undefined) {
			where.push("(u.project IS NULL OR u.project = ?)");
			params.push(q.project);
		}
		if (q.sources?.length) {
			where.push(`u.source IN (${q.sources.map(() => "?").join(", ")})`);
			params.push(...q.sources);
		}
		if (q.kinds?.length) {
			where.push(`u.kind IN (${q.kinds.map(() => "?").join(", ")})`);
			params.push(...q.kinds);
		}
		if (q.excludeSessionId) {
			const prefix = `s:${q.excludeSessionId}/`;
			const since = q.excludeSessionSince === undefined ? "" : " AND IFNULL(julianday(u.ts) >= julianday(?), 0)";
			where.push(`NOT (u.source = 'session' AND substr(u.id, 1, ?) = ?${since})`);
			params.push(prefix.length, prefix);
			if (q.excludeSessionSince !== undefined) params.push(q.excludeSessionSince);
		}
		params.push(depth);
		const sql = `SELECT ${table}.rowid AS rowid FROM ${table} JOIN units u ON u.rowid = ${table}.rowid
			WHERE ${table} MATCH ?${where.map(w => ` AND ${w}`).join("")}
			ORDER BY bm25(${table}, 2.0, 1.0), u.id LIMIT ?`;
		return this.#db
			.query<{ rowid: number }, (string | number)[]>(sql)
			.all(...params)
			.map(r => r.rowid);
	}

	/**
	 * Eligible units above the similarity floor, most similar first (at most
	 * `depth`, ties completed); with `withCosine` also the cosine of every unit
	 * above the floor and the normalized query vector (automatic recall and experiments).
	 */
	async #vectorList(q: SearchQuery, depth: number, withCosine: boolean): Promise<{ rowids: number[]; cosine?: Map<number, number>; query?: Float32Array }> {
		const embedder = this.#embedder;
		if (!embedder || !q.text.trim()) return { rowids: [] };
		const { promise: timeout, resolve } = Promise.withResolvers<null>();
		const timer = setTimeout(() => resolve(null), this.#queryEmbedMs);
		let got: Float32Array[] | null;
		try {
			got = await Promise.race([embedder.embed([q.text], "query").catch(() => null), timeout]);
		} finally {
			clearTimeout(timer);
		}
		const qv = got?.[0] && normalize(got[0]);
		if (!qv || this.#closed) return { rowids: [] };
		const scored: [number, number][] = [];
		for (const [rowid, v] of this.#vectorCache(embedder.model)) {
			if (v.length !== qv.length) continue;
			let dot = 0;
			for (let i = 0; i < v.length; i++) dot += (v[i] as number) * (qv[i] as number);
			if (dot > this.#minSimilarity) scored.push([rowid, dot]);
		}
		scored.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
		// Take `depth` eligible units, completing the last tie group, then order ties by id (not by rowid,
		// which depends on insertion order).
		const picked: { rowid: number; id: string; score: number }[] = [];
		for (const [rowid, score] of scored) {
			if (picked.length >= depth && score !== picked[picked.length - 1]?.score) break;
			const row = this.#row(rowid);
			if (row && eligible(row, q)) picked.push({ rowid, id: row.id, score });
		}
		picked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		return { rowids: picked.slice(0, depth).map(p => p.rowid), ...(withCosine ? { cosine: new Map(scored), query: qv } : {}) };
	}

	/**
	 * Automatic recall's relevance of a fused candidate, undefined when its own
	 * match is too weak: cosine (`cosine`, units above the similarity floor) plus
	 * AUTO_SHARE_WEIGHT × its keyword share, less AUTO_DOC_PENALTY for docs, when
	 * that reaches AUTO_MIN_RELEVANCE; else AUTO_MIN_RELEVANCE itself when it
	 * holds AUTO_MIN_KEYWORD_SHARE of the query's term weight, terms worth
	 * AUTO_MIN_KEYWORD_WEIGHT and every identifier term. A term weighs
	 * ln((N+1)/df)/ln(N+1) over the whole index; terms no unit has are left out.
	 * One FTS lookup per term (the postings the keyword lists already read).
	 */
	#autoRelevance(
		candidates: Iterable<number>,
		words: readonly string[],
		idents: readonly string[],
		cosine: ReadonlyMap<number, number> | undefined,
		shares?: Map<number, number>,
	): (row: UnitRow) => number | undefined {
		const wanted = new Set(candidates);
		const units = this.#db.query<{ n: number }, []>("SELECT count(*) AS n FROM units").get()?.n ?? 0;
		const lnN = Math.log(units + 1);
		const terms = [
			...words.map(w => ({ table: "fts_words", match: wordsMatch([w]), ident: false })),
			...idents.map(t => ({ table: "fts_tri", match: trigramMatch([t]), ident: true })),
		];
		const matched = new Map<number, { weight: number; idents: number }>();
		let total = 0;
		let required = 0;
		for (const t of terms) {
			if (!t.match) continue;
			const rows = this.#db.query<{ rowid: number }, [string]>(`SELECT rowid FROM ${t.table} WHERE ${t.table} MATCH ?`).all(t.match);
			if (rows.length === 0) continue;
			const weight = Math.log((units + 1) / rows.length) / lnN;
			total += weight;
			if (t.ident) required++;
			for (const { rowid } of rows) {
				if (!wanted.has(rowid)) continue;
				const m = matched.get(rowid) ?? { weight: 0, idents: 0 };
				m.weight += weight;
				if (t.ident) m.idents++;
				matched.set(rowid, m);
			}
		}
		if (shares) for (const [rowid, m] of matched) shares.set(rowid, total > 0 ? m.weight / total : 0);
		return row => {
			const m = matched.get(row.rowid);
			const share = m && total > 0 ? m.weight / total : 0;
			const cos = cosine?.get(row.rowid);
			if (cos !== undefined) {
				const relevance = cos + AUTO_SHARE_WEIGHT * share - (row.source === "doc" ? AUTO_DOC_PENALTY : 0);
				if (relevance >= AUTO_MIN_RELEVANCE) return relevance;
			}
			const strong = m !== undefined && share >= AUTO_MIN_KEYWORD_SHARE && m.weight >= AUTO_MIN_KEYWORD_WEIGHT && m.idents === required;
			return strong ? AUTO_MIN_RELEVANCE : undefined;
		};
	}

	/** Normalized vectors of `model`, loaded once and kept in step with this connection's writes; reloaded after another process wrote. */
	#vectorCache(model: string): Map<number, Float32Array> {
		const version = this.#db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0;
		if (this.#vectors?.model === model && this.#vectors.version === version) return this.#vectors.byRowid;
		const byRowid = new Map<number, Float32Array>();
		for (const r of this.#db.query<{ rowid: number; vec: Uint8Array }, [string]>("SELECT rowid, vec FROM vectors WHERE model = ?").iterate(model)) {
			const v = new Float32Array(r.vec.byteLength / 4);
			new Uint8Array(v.buffer).set(r.vec);
			byRowid.set(r.rowid, v);
		}
		this.#vectors = { model, version, byRowid };
		return byRowid;
	}

	#row(rowid: number): UnitRow | undefined {
		return this.#db.query<UnitRow, [number]>("SELECT * FROM units WHERE rowid = ?").get(rowid) ?? undefined;
	}

	/** Rowids one link away, both directions, ascending. */
	#neighbors(rowid: number): number[] {
		return this.#db
			.query<{ rowid: number }, [number, number]>(
				`SELECT k.unit_rowid AS rowid FROM links l JOIN unit_keys k ON k.ukey = l.target_key WHERE l.src_rowid = ?1
				 UNION
				 SELECT l.src_rowid AS rowid FROM unit_keys k JOIN links l ON l.target_key = k.ukey WHERE k.unit_rowid = ?2
				 ORDER BY 1`,
			)
			.all(rowid, rowid)
			.map(r => r.rowid);
	}

	/** Current units that replace a superseded memory, following up to SUCCESSOR_HOPS supersessions. */
	#successors(rowid: number): UnitRow[] {
		const out: UnitRow[] = [];
		const seen = new Set([rowid]);
		let frontier = [rowid];
		for (let hop = 0; hop < SUCCESSOR_HOPS && frontier.length > 0; hop++) {
			const next: number[] = [];
			for (const from of frontier) {
				const found = this.#db
					.query<{ rowid: number }, [number, number]>(
						`SELECT k.unit_rowid AS rowid FROM links l JOIN unit_keys k ON k.ukey = l.target_key WHERE l.src_rowid = ?1 AND l.rel = 'superseded-by'
						 UNION
						 SELECT l.src_rowid AS rowid FROM unit_keys k JOIN links l ON l.target_key = k.ukey WHERE k.unit_rowid = ?2 AND l.rel = 'supersedes'
						 ORDER BY 1`,
					)
					.all(from, from);
				for (const { rowid: r } of found) {
					if (seen.has(r)) continue;
					seen.add(r);
					const row = this.#row(r);
					if (!row) continue;
					if (row.state === "superseded") next.push(r);
					else out.push(row);
				}
			}
			frontier = next;
		}
		return out;
	}

	#toUnit(row: UnitRow): Unit {
		const source = SOURCES.find(s => s === row.source);
		if (!source) throw new Error(`brain index: unit ${row.id} has unknown source ${row.source}`);
		const unit: Unit = {
			rowid: row.rowid,
			id: row.id,
			source,
			path: row.path,
			kind: row.kind,
			title: row.title,
			embed: row.embed === 1,
			hash: row.hash,
			chars: row.chars,
		};
		if (row.anchor !== null) unit.anchor = row.anchor;
		if (row.project !== null) unit.project = row.project;
		const memoryKind = MEMORY_KINDS.find(k => k === row.memory_kind);
		if (memoryKind) unit.memoryKind = memoryKind;
		const state = MEMORY_STATES.find(s => s === row.state);
		if (state) unit.state = state;
		if (row.scope !== null) unit.scope = row.scope;
		if (row.ts !== null) unit.ts = row.ts;
		if (row.line_offset !== null) unit.offset = row.line_offset;
		const links = this.#db
			.query<{ rel: string; target: string }, [number]>("SELECT rel, target FROM links WHERE src_rowid = ? ORDER BY rowid")
			.all(row.rowid)
			.map((l): [string, string] => [l.rel, l.target]);
		if (links.length) unit.links = links;
		return unit;
	}

	// ---- lookups --------------------------------------------------------------------------

	/** The unit with this id, or undefined. */
	unit(id: string): Unit | undefined {
		const row = this.#db.query<UnitRow, [string]>("SELECT * FROM units WHERE id = ?").get(id);
		return row ? this.#toUnit(row) : undefined;
	}

	// ---- file states (incremental reconcile) ------------------------------------------------

	/** Every remembered file of a source. */
	files(source: UnitSource): FileState[] {
		return this.#db
			.query<FileRow, [string]>("SELECT * FROM files WHERE source = ? ORDER BY path, project")
			.all(source)
			.map(r => {
				const f: FileState = { source, path: r.path, project: r.project, size: r.size, mtimeMs: r.mtime };
				if (r.end_offset !== null) f.endOffset = r.end_offset;
				if (r.mark !== null) f.mark = r.mark;
				if (r.cwd !== null) f.cwd = r.cwd;
				if (r.session_project !== null) f.sessionProject = r.session_project;
				return f;
			});
	}

	/** Remember (insert or replace) a file's state. */
	setFile(f: FileState): void {
		this.#db
			.query(
				`INSERT OR REPLACE INTO files (source, path, project, size, mtime, end_offset, mark, cwd, session_project)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(f.source, f.path, f.project, f.size, f.mtimeMs, f.endOffset ?? null, f.mark ?? null, f.cwd ?? null, f.sessionProject ?? null);
	}

	/** Forget a file's state (its units are removed separately with replacePath). */
	dropFile(source: UnitSource, filePath: string, project: string): void {
		this.#db.query("DELETE FROM files WHERE source = ? AND path = ? AND project = ?").run(source, filePath, project);
	}

	/** Close the database and the embedder (owned by the index from construction). Idempotent. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#queue.clear();
		this.#db.close();
		void this.#embedder?.close();
	}
}
