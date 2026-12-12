/**
 * M4 graph relations (design v2 §2 M4), research experiment `graph`: G-ent
 * (shared entity keys), G-adj (session parent and neighbours, ≤ 3 links),
 * G-sem (k nearest neighbours, deterministic) and G-typed (predefined
 * relations) kept in on-demand tables beside the brain index, and the graph
 * arm that reads them. Absent experiment = none of this runs.
 */

import type { Database } from "bun:sqlite";
import type { UnitDraft } from "../core/types";

/**
 * Deterministic entity keys of a text (design v2 §2 M4 G-ent, §3.3 step 6).
 * The authority resolver's conflict check pairs an inferred item with an
 * owner memory when they share a key; the graph arm's G-ent adds the
 * per-scope document-frequency cut and the fan-out cap.
 *
 * Keys, lowercased and deduplicated in text order:
 *   - GitLab refs: `#12`, `!34`, `group/project#12`, `group/project!34`;
 *   - commit SHAs: 7-40 hex characters holding a digit and a letter;
 *   - file paths: a `/`-separated token with a file extension, or a bare
 *     name with an extension of 1-5 letters (`service.ts`);
 *   - identifiers: CamelCase (inner lower→upper change), snake_case,
 *     kebab-case (letters on both sides of each `-`), each ≥ 3 characters;
 *   - quoted titles: 3-80 characters between straight or curly double quotes;
 *   - capitalised multi-word names: two or more consecutive capitalised words
 *     (`Release Board`), excluding the sentence's first word when it stands
 *     alone with one other.
 */

const REF = /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+)?[#!]\d+\b/g;
const SHA = /\b[0-9a-f]{7,40}\b/g;
const PATH = /(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6}\b|\b[\w-]+\.(?:[a-z]{1,5})\b/g;
const IDENT = /\b(?:[A-Za-z][A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+|[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)+)\b/g;
const QUOTED = /["“]([^"“”\n]{3,80})["”]/g;
const NAME = /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g;

/** Words that are capitalised for grammar, not as names; a name made only of them is no key. */
const FUNCTION_CAPS: Record<string, true> = Object.fromEntries(["the", "a", "an", "this", "that", "we", "i", "it", "our", "and", "but", "or", "if", "when", "then"].map(w => [w, true]));

export function entityKeys(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (k: string) => {
		const key = k.trim().toLowerCase();
		if (key.length < 2 || seen.has(key)) return;
		seen.add(key);
		out.push(key);
	};
	for (const m of text.matchAll(REF)) add(m[0]);
	for (const m of text.matchAll(SHA)) if (/\d/.test(m[0]) && /[a-f]/.test(m[0])) add(m[0]);
	for (const m of text.matchAll(PATH)) if (!/^\d+(\.\d+)*$/.test(m[0]) && !/\.(?:e\.g|i\.e)$/i.test(m[0])) add(m[0]);
	for (const m of text.matchAll(IDENT)) if (m[0].length >= 3) add(m[0]);
	for (const m of text.matchAll(QUOTED)) add(m[1] ?? "");
	for (const m of text.matchAll(NAME)) {
		const words = m[0].split(/\s+/).filter(w => FUNCTION_CAPS[w.toLowerCase()] !== true);
		if (words.length >= 2) add(words.join(" "));
	}
	return out;
}

// ---------------------------------------------------------------------------
// Graph store: on-demand tables kept in step with the index (design v2 §2 M4)
// ---------------------------------------------------------------------------

/** G-ent: a key held by more than this share of the scope's distinct units links nothing. */
export const ENT_MAX_DF_SHARE = 0.02;
/** G-ent / G-typed: units followed from one key or node per seed. */
export const FAN_OUT = 200;
/** G-adj: previous/next session neighbours link only within this many milliseconds. */
export const ADJ_WINDOW_MS = 30 * 60_000;
/** G-sem: nearest neighbours kept per unit… */
export const SEM_K = 5;
/** …at this cosine or more. */
export const SEM_MIN_COS = 0.8;
/** Graph-arm seeds: top vector hits (after eligibility and visibility)… */
export const SEEDS = 20;
/** …with at least this cosine unless the experiment sets `seedMinCos` (Hindsight's value). */
export const DEFAULT_SEED_MIN_COS = 0.3;

/**
 * The graph tables. Every row is keyed by unit id (never rowid), and each
 * table is a function of the current units and vectors alone, kept exact
 * under insert, update and delete, so a rebuild from the sources gives
 * identical tables:
 *   graph_ent    (unit_id, key)            G-ent keys of the unit's text; the
 *                                          df cut and fan-out apply when read
 *   graph_seq    (unit_id, skey, ord, ts, parent)  a session unit's position
 *   graph_adj    (unit_id, rel, dst)       G-adj: parent, prev, next (≤ 3)
 *   graph_sem    (unit_id, nbr, cos)       G-sem: k = 5 nearest, cos ≥ 0.80, ties by id
 *   graph_typed  (unit_id, rel, node)      G-typed relations to nodes
 * The production schema never holds them: an index opened without the graph
 * experiment drops them (they would go stale).
 */
const GRAPH_SCHEMA = `
CREATE TABLE graph_ent (key TEXT NOT NULL, unit_id TEXT NOT NULL, PRIMARY KEY (key, unit_id)) WITHOUT ROWID;
CREATE INDEX graph_ent_by_unit ON graph_ent(unit_id);
CREATE TABLE graph_seq (unit_id TEXT PRIMARY KEY, skey TEXT NOT NULL, ord REAL NOT NULL, ts REAL, parent TEXT) WITHOUT ROWID;
CREATE INDEX graph_seq_by_pos ON graph_seq(skey, ord, unit_id);
CREATE TABLE graph_adj (unit_id TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, PRIMARY KEY (unit_id, dst)) WITHOUT ROWID;
CREATE INDEX graph_adj_by_dst ON graph_adj(dst);
CREATE TABLE graph_sem (unit_id TEXT NOT NULL, nbr TEXT NOT NULL, cos REAL NOT NULL, PRIMARY KEY (unit_id, nbr)) WITHOUT ROWID;
CREATE INDEX graph_sem_by_nbr ON graph_sem(nbr);
CREATE TABLE graph_typed (unit_id TEXT NOT NULL, rel TEXT NOT NULL, node TEXT NOT NULL, PRIMARY KEY (unit_id, rel, node)) WITHOUT ROWID;
CREATE INDEX graph_typed_by_node ON graph_typed(node);
`;
export const GRAPH_TABLES = ["graph_ent", "graph_seq", "graph_adj", "graph_sem", "graph_typed"] as const;
/** Every graph table's rows, each in a fixed order (rebuild checks). */
export type GraphDump = Record<(typeof GRAPH_TABLES)[number], unknown[][]>;

/** A session unit's place in its conversation (G-adj). */
export interface GraphPosition {
	/** Conversation key (default: the unit's path, i.e. its session file). */
	session?: string;
	/** Order within the conversation (default: the entry's byte offset). */
	order: number;
	/** Unit id of the parent entry, when known. */
	parent?: string;
}

/** Production's default position: session units by their byte offset in the session file; no parent. */
export function defaultPosition(d: UnitDraft): GraphPosition | undefined {
	return d.source === "session" && d.offset !== undefined ? { order: d.offset } : undefined;
}

// ---- G-typed -------------------------------------------------------------------------

/** GitLab closing pattern: `Closes #1`, `fixes group/p#2, #3`, `Resolves: #4`. */
const CLOSING = /\b(?:clos(?:e|es|ed|ing)|fix(?:|es|ed|ing)|resolv(?:e|es|ed|ing))\s*:?\s+((?:[\w.\/-]+)?#\d+(?:(?:\s*,\s*|\s+and\s+)(?:[\w.\/-]+)?#\d+)*)/gi;
const REVERTS_COMMIT = /\bThis reverts commit ([0-9a-f]{7,40})\b/g;
const REVERT_REF = /\bRevert(?:s|ed|ing)?\s+(?:commit\s+|merge request\s+)?([0-9a-f]{7,40}|(?:[\w.\/-]+)?!\d+)\b/gi;
const REVERT_TITLE = /^\s*Revert\s+["“]([^"“”\n]{3,200})["”]/gm;
const GITLAB_SOURCE = /^gitlab:.*?([#!])(\d+)$/i;

function refNode(ref: string): string {
	const m = /([#!])(\d+)$/.exec(ref);
	return m ? `${m[1] === "#" ? "issue" : "mr"}:${m[2]}` : "";
}

/**
 * G-typed relations of a unit, predefined and derived from its own text and
 * links only: `sources` (a `source`/`sources`/`about` link to `gitlab:…#N` or
 * `…!N`) → issue/mr node; `implements` (GitLab closing pattern in the text) →
 * issue node; `reverts` (`This reverts commit <sha>`, `Revert <sha|!N>`,
 * `Revert "<title>"`) → commit / mr / title node; `supersedes` and
 * `superseded-by` links → `unit:<link key>`. Nodes: `issue:N`, `mr:N`,
 * `commit:<sha>`, `title:<lowercased title>`, `unit:<key>` (the project
 * path of a GitLab ref is dropped: one graph per project scope).
 */
export function typedRelations(d: Pick<UnitDraft, "text" | "links">, linkKey: (target: string) => string): [string, string][] {
	const out = new Map<string, [string, string]>();
	const add = (rel: string, node: string) => {
		if (node && !node.endsWith(":")) out.set(`${rel}\u0000${node}`, [rel, node]);
	};
	for (const [rel, target] of d.links ?? []) {
		if (rel === "supersedes" || rel === "superseded-by") add(rel, `unit:${linkKey(target)}`);
		else if (rel === "source" || rel === "sources" || rel === "about") {
			const m = GITLAB_SOURCE.exec(target.trim());
			if (m) add("sources", `${m[1] === "#" ? "issue" : "mr"}:${m[2]}`);
		}
	}
	for (const m of d.text.matchAll(CLOSING)) for (const ref of (m[1] ?? "").match(/#\d+/g) ?? []) add("implements", refNode(ref));
	for (const m of d.text.matchAll(REVERTS_COMMIT)) if (/\d/.test(m[1] ?? "") && /[a-f]/.test(m[1] ?? "")) add("reverts", `commit:${m[1]}`);
	for (const m of d.text.matchAll(REVERT_REF)) {
		const ref = m[1] ?? "";
		if (ref.includes("!")) add("reverts", refNode(ref));
		else if (/\d/.test(ref) && /[a-f]/i.test(ref)) add("reverts", `commit:${ref.toLowerCase()}`);
	}
	for (const m of d.text.matchAll(REVERT_TITLE)) add("reverts", `title:${(m[1] ?? "").trim().toLowerCase()}`);
	return [...out.values()].sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
}

function cmp(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function dot(a: Float32Array, b: Float32Array): number {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
	return s;
}

/** Order of G-sem neighbours: cosine descending, then id. */
function semBefore(a: { id: string; cos: number }, b: { id: string; cos: number }): boolean {
	return a.cos > b.cos || (a.cos === b.cos && a.id < b.id);
}

export interface GraphParts {
	ent?: boolean;
	adj?: boolean;
	sem?: boolean;
	typed?: boolean;
}

export interface GraphSeed {
	id: string;
	cos: number;
}

/** What the store needs from the index it lives in. */
export interface GraphHost {
	/** Normalized vectors of the current model by rowid (empty without an embedder). */
	vectors(): Map<number, Float32Array>;
	/** Production's link-key normalization (supersedes targets). */
	linkKey(target: string): string;
	/** Session position of a unit (G-adj); default `defaultPosition`. */
	position?(d: UnitDraft): GraphPosition | undefined;
}

/**
 * The graph tables of one BrainIndex database. The index calls `onUnit`
 * after writing a unit whose text or metadata changed, `onRemove` before
 * deleting one, `onVector` after writing a vector and `onVectorDrop` after
 * deleting one; `candidates` reads them for the graph arm.
 */
export class GraphStore {
	readonly #db: Database;
	readonly #host: GraphHost;

	private constructor(db: Database, host: GraphHost) {
		this.#db = db;
		this.#host = host;
	}

	/** True when the database holds the graph tables. */
	static present(db: Database): boolean {
		return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${GRAPH_TABLES.map(t => `'${t}'`).join(", ")})`).get()?.n === GRAPH_TABLES.length;
	}

	/** Drop the graph tables if any exist (an index opened without the experiment no longer keeps them current). */
	static drop(db: Database): void {
		const any = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'graph\\_%' ESCAPE '\\'`).get()?.n ?? 0;
		if (any === 0) return;
		db.transaction(() => {
			for (const t of GRAPH_TABLES) db.run(`DROP TABLE IF EXISTS ${t}`);
		})();
	}

	/**
	 * The store of `db`, creating the tables when absent. Tables can only be
	 * built while units are written (the index keeps no text), so the caller
	 * must start from an empty index when they were absent (`created`).
	 */
	static open(db: Database, host: GraphHost): { store: GraphStore; created: boolean } {
		const created = !GraphStore.present(db);
		if (created) {
			db.transaction(() => {
				for (const t of GRAPH_TABLES) db.run(`DROP TABLE IF EXISTS ${t}`);
				db.run(GRAPH_SCHEMA);
			})();
		}
		return { store: new GraphStore(db, host), created };
	}

	// ---- maintenance ----------------------------------------------------------------------

	/** After unit `d` was added or changed (`textChanged`: its title+text hash changed or it is new). */
	onUnit(d: UnitDraft, textChanged: boolean): void {
		const db = this.#db;
		if (textChanged) {
			db.query("DELETE FROM graph_ent WHERE unit_id = ?").run(d.id);
			const ins = db.query("INSERT OR IGNORE INTO graph_ent (key, unit_id) VALUES (?, ?)");
			// The embedded text: session units their text, notes and docs their title and text.
			for (const key of entityKeys(d.source === "session" ? d.text : `${d.title}\n${d.text}`)) ins.run(key, d.id);
		}
		db.query("DELETE FROM graph_typed WHERE unit_id = ?").run(d.id);
		const typed = db.query("INSERT INTO graph_typed (unit_id, rel, node) VALUES (?, ?, ?)");
		for (const [rel, node] of typedRelations(d, this.#host.linkKey)) typed.run(d.id, rel, node);
		const pos = (this.#host.position ?? defaultPosition)(d);
		this.#placeInSequence(d.id, pos && { ...pos, session: pos.session ?? d.path }, d.ts);
	}

	/** Before unit `rowid` is deleted (its row still exists). */
	onRemove(rowid: number): void {
		const id = this.#idOf(rowid);
		if (id === undefined) return;
		const db = this.#db;
		db.query("DELETE FROM graph_ent WHERE unit_id = ?").run(id);
		db.query("DELETE FROM graph_typed WHERE unit_id = ?").run(id);
		this.#placeInSequence(id, undefined, undefined);
	}

	/**
	 * G-adj maintenance, O(log n) per change: the unit leaves its old place
	 * (and/or takes its new one); the adjacency rows of the unit and of its
	 * old and new neighbours are recomputed. No all-pairs step exists.
	 */
	#placeInSequence(id: string, pos: (GraphPosition & { session: string }) | undefined, ts: string | undefined): void {
		const db = this.#db;
		const touched = new Set<string>([id]);
		const old = this.#seqRow(id);
		if (old) {
			for (const side of ["prev", "next"] as const) {
				const n = this.#neighbour(old, side);
				if (n) touched.add(n.unit_id);
			}
			db.query("DELETE FROM graph_seq WHERE unit_id = ?").run(id);
		}
		if (pos) {
			const when = ts === undefined ? Number.NaN : Date.parse(ts);
			const row: SeqRow = { unit_id: id, skey: pos.session, ord: pos.order, ts: Number.isFinite(when) ? when : null, parent: pos.parent ?? null };
			db.query("INSERT INTO graph_seq (unit_id, skey, ord, ts, parent) VALUES (?, ?, ?, ?, ?)").run(row.unit_id, row.skey, row.ord, row.ts, row.parent);
			for (const side of ["prev", "next"] as const) {
				const n = this.#neighbour(row, side);
				if (n) touched.add(n.unit_id);
			}
		}
		for (const u of touched) this.#writeAdjacency(u);
	}

	#seqRow(id: string): SeqRow | undefined {
		return this.#db.query<SeqRow, [string]>("SELECT * FROM graph_seq WHERE unit_id = ?").get(id) ?? undefined;
	}

	/** A unit's G-adj rows: its parent entry, and its previous/next neighbour when within 30 minutes (≤ 3, distinct). */
	#writeAdjacency(id: string): void {
		const db = this.#db;
		db.query("DELETE FROM graph_adj WHERE unit_id = ?").run(id);
		const r = this.#seqRow(id);
		if (!r) return;
		const links: [string, string][] = [];
		if (r.parent !== null && r.parent !== id) links.push(["parent", r.parent]);
		const [prev, next] = [this.#neighbour(r, "prev"), this.#neighbour(r, "next")];
		for (const [rel, n] of [["prev", prev], ["next", next]] as const) {
			if (!n || r.ts === null || n.ts === null || Math.abs(n.ts - r.ts) > ADJ_WINDOW_MS) continue;
			if (!links.some(l => l[1] === n.unit_id)) links.push([rel, n.unit_id]);
		}
		const ins = db.query("INSERT INTO graph_adj (unit_id, dst, rel) VALUES (?, ?, ?)");
		for (const [rel, dst] of links) ins.run(id, dst, rel);
	}

	/**
	 * The previous or next unit of the same conversation (by order, then id):
	 * one index seek on (skey, ord, unit_id). The row-value comparison keeps the
	 * seek (an `ord < ? OR (ord = ? AND …)` form makes SQLite scan the conversation).
	 */
	#neighbour(r: SeqRow, side: "prev" | "next"): SeqRow | undefined {
		const sql =
			side === "prev"
				? "SELECT * FROM graph_seq WHERE skey = ?1 AND (ord, unit_id) < (?2, ?3) ORDER BY ord DESC, unit_id DESC LIMIT 1"
				: "SELECT * FROM graph_seq WHERE skey = ?1 AND (ord, unit_id) > (?2, ?3) ORDER BY ord ASC, unit_id ASC LIMIT 1";
		return this.#db.query<SeqRow, [string, number, string]>(sql).get(r.skey, r.ord, r.unit_id) ?? undefined;
	}

	/**
	 * After the vector of unit `rowid` was written. Exact incremental G-sem:
	 * the unit's own list is recomputed by one scan; in the same scan every
	 * other unit u with cos(u, x) ≥ 0.80 takes x into its top 5 when x ranks
	 * there (top5(S ∪ {x}) = top5(top5(S) ∪ {x})); units that listed the old
	 * vector are recomputed in full.
	 */
	onVector(rowid: number): void {
		const vectors = this.#host.vectors();
		const vx = vectors.get(rowid);
		const id = this.#idOf(rowid);
		if (!vx || id === undefined) return;
		const db = this.#db;
		const listed = this.#listedBy(id);
		db.query("DELETE FROM graph_sem WHERE unit_id = ?1 OR nbr = ?1").run(id);
		const own: { id: string; cos: number }[] = [];
		for (const [r, v] of vectors) {
			if (r === rowid || v.length !== vx.length) continue;
			const c = dot(vx, v);
			if (c < SEM_MIN_COS) continue;
			const other = this.#idOf(r);
			if (other === undefined) continue;
			own.push({ id: other, cos: c });
			if (!listed.has(other)) this.#offer(other, { id, cos: c });
		}
		this.#writeSem(id, own);
		for (const u of listed) this.#recomputeSem(u);
	}

	/** After the vector of unit `rowid` was deleted: its rows go, units that listed it are recomputed. */
	onVectorDrop(rowid: number): void {
		const id = this.#idOf(rowid);
		if (id === undefined) return;
		const listed = this.#listedBy(id);
		this.#db.query("DELETE FROM graph_sem WHERE unit_id = ?1 OR nbr = ?1").run(id);
		for (const u of listed) this.#recomputeSem(u);
	}

	#listedBy(id: string): Set<string> {
		return new Set(this.#db.query<{ unit_id: string }, [string]>("SELECT unit_id FROM graph_sem WHERE nbr = ?").all(id).map(r => r.unit_id));
	}

	#idOf(rowid: number): string | undefined {
		return this.#db.query<{ id: string }, [number]>("SELECT id FROM units WHERE rowid = ?").get(rowid)?.id;
	}

	#rowidOf(id: string): number | undefined {
		return this.#db.query<{ rowid: number }, [string]>("SELECT rowid FROM units WHERE id = ?").get(id)?.rowid;
	}

	/** Offer neighbour `n` to unit `u`'s list (kept at the SEM_K best). */
	#offer(u: string, n: { id: string; cos: number }): void {
		const rows = this.#db.query<{ id: string; cos: number }, [string]>("SELECT nbr AS id, cos FROM graph_sem WHERE unit_id = ?").all(u);
		if (rows.length < SEM_K) {
			this.#db.query("INSERT INTO graph_sem (unit_id, nbr, cos) VALUES (?, ?, ?)").run(u, n.id, n.cos);
			return;
		}
		let worst = rows[0] as { id: string; cos: number };
		for (const r of rows) if (semBefore(worst, r)) worst = r;
		if (!semBefore(n, worst)) return;
		this.#db.query("DELETE FROM graph_sem WHERE unit_id = ? AND nbr = ?").run(u, worst.id);
		this.#db.query("INSERT INTO graph_sem (unit_id, nbr, cos) VALUES (?, ?, ?)").run(u, n.id, n.cos);
	}

	#recomputeSem(id: string): void {
		this.#db.query("DELETE FROM graph_sem WHERE unit_id = ?").run(id);
		const rowid = this.#rowidOf(id);
		const vectors = this.#host.vectors();
		const vx = rowid === undefined ? undefined : vectors.get(rowid);
		if (!vx) return;
		const own: { id: string; cos: number }[] = [];
		for (const [r, v] of vectors) {
			if (r === rowid || v.length !== vx.length) continue;
			const c = dot(vx, v);
			if (c < SEM_MIN_COS) continue;
			const other = this.#idOf(r);
			if (other !== undefined) own.push({ id: other, cos: c });
		}
		this.#writeSem(id, own);
	}

	#writeSem(id: string, cands: { id: string; cos: number }[]): void {
		cands.sort((a, b) => b.cos - a.cos || cmp(a.id, b.id));
		const ins = this.#db.query("INSERT INTO graph_sem (unit_id, nbr, cos) VALUES (?, ?, ?)");
		for (const n of cands.slice(0, SEM_K)) ins.run(id, n.id, n.cos);
	}

	// ---- reading -------------------------------------------------------------------------

	/**
	 * Graph-arm candidates reached from `seeds`, best first: each (seed, part)
	 * that reaches a unit adds the seed's cosine times the link weight (G-sem:
	 * the link's cosine; G-ent, G-adj, G-typed: 1), ties by id. `accept`
	 * returns a unit's rowid when it is eligible and visible for the query
	 * (undefined drops it); `project` is the query's project (G-ent's df scope:
	 * that project's units and unprojected ones). At most `depth` rowids.
	 */
	candidates(seeds: readonly GraphSeed[], parts: GraphParts, project: string | undefined, accept: (id: string) => number | undefined, depth: number): number[] {
		const score = new Map<string, number>();
		const reach = (seed: GraphSeed, ids: Iterable<string>, weight: (id: string) => number = () => 1) => {
			for (const id of new Set(ids)) if (id !== seed.id) score.set(id, (score.get(id) ?? 0) + seed.cos * weight(id));
		};
		const df = parts.ent ? this.#entityScope(project) : undefined;
		for (const seed of seeds) {
			if (df) reach(seed, this.#entityReach(seed.id, df));
			if (parts.adj) reach(seed, this.#adjacent(seed.id));
			if (parts.sem) {
				const links = this.#db.query<{ nbr: string; cos: number }, [string]>("SELECT nbr, cos FROM graph_sem WHERE unit_id = ?").all(seed.id);
				const cosOf = new Map(links.map(l => [l.nbr, l.cos]));
				reach(seed, cosOf.keys(), id => cosOf.get(id) ?? 0);
			}
			if (parts.typed) reach(seed, this.#typedReach(seed.id));
		}
		const ranked = [...score].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
		const out: number[] = [];
		for (const [id] of ranked) {
			if (out.length >= depth) break;
			const rowid = accept(id);
			if (rowid !== undefined) out.push(rowid);
		}
		return out;
	}

	/** G-ent scope of a query: distinct unit contents (copies count once) and a df cache per key. */
	#entityScope(project: string | undefined): EntityScope {
		const n =
			this.#db
				.query<{ n: number }, [string | null]>("SELECT count(DISTINCT hash) AS n FROM units WHERE ?1 IS NULL OR project IS NULL OR project = ?1")
				.get(project ?? null)?.n ?? 0;
		return { project: project ?? null, n, postings: new Map() };
	}

	/**
	 * Units sharing a kept key with `id`: per key, document frequency over the
	 * scope's distinct contents; keys above ENT_MAX_DF_SHARE are dropped; at
	 * most FAN_OUT units per key, nearest in time to the seed first, then id.
	 */
	#entityReach(id: string, scope: EntityScope): string[] {
		const seedTs = this.#tsOf(id);
		const out: string[] = [];
		for (const { key } of this.#db.query<{ key: string }, [string]>("SELECT key FROM graph_ent WHERE unit_id = ? ORDER BY key").all(id)) {
			let p = scope.postings.get(key);
			if (p === undefined) {
				const rows = this.#db
					.query<{ id: string; hash: string; ts: string | null }, [string, string | null]>(
						"SELECT u.id AS id, u.hash AS hash, u.ts AS ts FROM graph_ent e JOIN units u ON u.id = e.unit_id WHERE e.key = ?1 AND (?2 IS NULL OR u.project IS NULL OR u.project = ?2)",
					)
					.all(key, scope.project);
				const df = new Set(rows.map(r => r.hash)).size;
				p = df > ENT_MAX_DF_SHARE * scope.n ? null : rows.map(r => ({ id: r.id, ts: r.ts === null ? Number.NaN : Date.parse(r.ts) }));
				scope.postings.set(key, p);
			}
			if (!p) continue;
			const dist = (t: number) => (Number.isFinite(t) && Number.isFinite(seedTs) ? Math.abs(t - seedTs) : Number.POSITIVE_INFINITY);
			const others = p.filter(r => r.id !== id).sort((a, b) => dist(a.ts) - dist(b.ts) || cmp(a.id, b.id));
			for (const r of others.slice(0, FAN_OUT)) out.push(r.id);
		}
		return out;
	}

	#tsOf(id: string): number {
		const ts = this.#db.query<{ ts: string | null }, [string]>("SELECT ts FROM units WHERE id = ?").get(id)?.ts;
		return ts ? Date.parse(ts) : Number.NaN;
	}

	/** G-adj: the unit's own rows and the rows pointing at it (a parent reaches its children). */
	#adjacent(id: string): string[] {
		return this.#db
			.query<{ id: string }, [string]>("SELECT dst AS id FROM graph_adj WHERE unit_id = ?1 UNION SELECT unit_id AS id FROM graph_adj WHERE dst = ?1 ORDER BY 1")
			.all(id)
			.map(r => r.id);
	}

	/**
	 * G-typed: units sharing a node with the seed (FAN_OUT per node, by id);
	 * `unit:` nodes resolve to the unit(s) answering to that key, and units
	 * whose `unit:` node names one of the seed's keys reach it back.
	 */
	#typedReach(id: string): string[] {
		const db = this.#db;
		const out: string[] = [];
		for (const { node } of db.query<{ node: string }, [string]>("SELECT DISTINCT node FROM graph_typed WHERE unit_id = ? ORDER BY node").all(id)) {
			if (node.startsWith("unit:")) {
				for (const r of db
					.query<{ id: string }, [string]>("SELECT u.id AS id FROM unit_keys k JOIN units u ON u.rowid = k.unit_rowid WHERE k.ukey = ? ORDER BY u.id LIMIT " + FAN_OUT)
					.all(node.slice("unit:".length)))
					out.push(r.id);
			}
			for (const r of db
				.query<{ id: string }, [string, string]>(`SELECT DISTINCT unit_id AS id FROM graph_typed WHERE node = ? AND unit_id <> ? ORDER BY unit_id LIMIT ${FAN_OUT}`)
				.all(node, id))
				out.push(r.id);
		}
		const rowid = this.#rowidOf(id);
		if (rowid !== undefined) {
			for (const r of db
				.query<{ id: string }, [number]>(
					`SELECT DISTINCT t.unit_id AS id FROM unit_keys k JOIN graph_typed t ON t.node = 'unit:' || k.ukey WHERE k.unit_rowid = ? ORDER BY t.unit_id LIMIT ${FAN_OUT}`,
				)
				.all(rowid))
				out.push(r.id);
		}
		return out;
	}

	/** Every graph table's rows in a fixed order (rebuild checks). */
	static dump(db: Database): GraphDump {
		const all = (sql: string) => db.query<Record<string, unknown>, []>(sql).values() as unknown[][];
		return {
			graph_ent: all("SELECT key, unit_id FROM graph_ent ORDER BY key, unit_id"),
			graph_seq: all("SELECT unit_id, skey, ord, ts, parent FROM graph_seq ORDER BY unit_id"),
			graph_adj: all("SELECT unit_id, dst, rel FROM graph_adj ORDER BY unit_id, dst"),
			graph_sem: all("SELECT unit_id, nbr, cos FROM graph_sem ORDER BY unit_id, nbr"),
			graph_typed: all("SELECT unit_id, rel, node FROM graph_typed ORDER BY unit_id, rel, node"),
		};
	}
}

interface SeqRow {
	unit_id: string;
	skey: string;
	ord: number;
	ts: number | null;
	parent: string | null;
}

interface EntityScope {
	project: string | null;
	/** Distinct unit contents in scope. */
	n: number;
	/** Key → units holding it (null: dropped by the df cut). */
	postings: Map<string, { id: string; ts: number }[] | null>;
}
