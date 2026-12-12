/**
 * Arms `A.prod` and `A` (design v2 §3.1): production's BrainIndex fed from a
 * frozen timeline, searched with production's `BrainIndex.search` and
 * `ContextService.search`'s bundle steps on the items' stored text (the
 * timeline is the source; production's fresh re-read finds exactly the
 * current version). Nothing of production's search is reimplemented.
 *
 *   A.prod  omp-bots 6216bae exactly: no caps, no resolver, production's
 *           limit + 4 spare hits in every overfetch round.
 *   A       paired baseline: the frozen paired caps (§4.3,
 *           `P/prereg/caps.json`: tool output and custom messages cut to
 *           their caps before indexing), resolver on; overfetch round r asks
 *           the index for (limit + 4) · 2^r hits.
 *
 * Units: an item's `unit` block gives production's draft fields (D2 builds
 * them with production's adapters). Session units are built as production's
 * `entryUnit` builds them: text trimmed (`contentText`), owner and agent
 * wikilinks as `links-to`, and without `unit.ts` (the LongMemEval turns) the
 * message time `mentionedAt` as the entry timestamp, so the label shows the
 * date. Items without a `unit` block (synthetic fixtures) map as production
 * would: memory and note items are library units (`l:<id>`-style ids are kept as given, path `<id>.md`,
 * supersession as `supersedes` / `superseded-by` links), docs are doc units,
 * owner / agent / summary are embedded session units, tool output is a
 * session unit without a vector. Session units with `unit.copies` are one
 * production unit per physical copy, each indexed once its copy is available
 * (≤ the replay watermark).
 *
 * State: the index SQLite plus a small JSON of live units; every delivered
 * item row is kept in an append-only store keyed by its occurrence (sha256 of
 * the row), so `restore` reproduces exactly the rows (dates, metadata) live
 * at the snapshot, also in a fresh process. A row with an unchanged id and
 * version but new metadata (an update event) re-indexes its unit. Settle
 * fails closed unless every embeddable unit has a current vector.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex } from "../../../src/brain/index";
import type { BrainExperiments, Embedder, GraphExperiment, MemoryBasis, SearchQuery, TemporalExperiment, UnitDraft } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { wikiLinks } from "../../../src/library/frontmatter";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import { registerArm } from "./arm";
import type { ArmContext, Candidate, CandidateType, HistoryItem, MemoryArm, RecallQuery, SettleResult } from "./types";

/** Production's spare hits (src/brain/service.ts SPARE_HITS). */
export const SPARE_HITS = 4;

export interface Caps {
	/** Tool output (session units of kind tool) characters. */
	tool: number;
	/** Custom messages (worker reports) characters. */
	custom: number;
}

export interface ProductionArmOptions {
	id: string;
	/** Private directory for the index, snapshots and item store. */
	dir: string;
	embedder: Embedder | null;
	/** Paired caps (A); absent = none (A.prod). */
	caps?: Caps;
	/** Overfetch beyond production's limit + 4 in later rounds (A). False = production exactly (A.prod). */
	overfetch: boolean;
	/** Query-embedding wait (ms); production 4 s, research runs use a long wait so a slow worker never changes results. */
	queryEmbedMs?: number;
	/**
	 * Research experiments for every search (B arms); absent = production. A
	 * rerank group's `text` is replaced by the arm's own unit text. Queries then
	 * carry `now`.
	 */
	experiments?: BrainExperiments;
	/**
	 * The index class (default: this checkout's production BrainIndex). C12
	 * passes 6216bae's class to replay the same arm on the base code.
	 */
	indexClass?: new (opts: { dbPath: string; embedder?: Embedder | null; queryEmbedMs?: number }) => BrainIndex;
}

/** Experiment settings for the run manifest (functions and model objects as names). */
export function describeExperiments(ex: BrainExperiments): Record<string, unknown> {
	const out: Record<string, unknown> = { ...ex };
	if (ex.rerank) {
		const { reranker, text: _text, onEvent: _onEvent, ...rest } = ex.rerank;
		out.rerank = { model: reranker.model, ...rest };
	}
	return out;
}

type Cap = "tool" | "custom" | "none";

/** Cap class: D2 items carry `cap`; otherwise tool output is `tool`. */
export function capOf(item: HistoryItem): Cap {
	const c = (item as HistoryItem & { cap?: Cap }).cap;
	return c ?? (item.kind === "tool" ? "tool" : "none");
}

/** Production draft fields of an item (one physical unit, before caps). */
export function draftOf(item: HistoryItem, unitId?: string, unitPath?: string): UnitDraft {
	const u = item.unit;
	if (u) {
		const d: UnitDraft = { id: unitId ?? item.id, source: u.source, path: unitPath ?? u.path, kind: u.kind ?? item.kind, title: item.title, text: item.text, embed: u.embed ?? false };
		if (u.anchor !== undefined) d.anchor = u.anchor;
		if (u.project) d.project = u.project;
		if (u.memoryKind) d.memoryKind = u.memoryKind as UnitDraft["memoryKind"];
		if (u.state) d.state = u.state as UnitDraft["state"];
		if (u.scope) d.scope = u.scope;
		if (u.ts) d.ts = u.ts;
		if (u.links) d.links = u.links;
		return d.source === "session" ? asSessionUnit(d, item) : d;
	}
	const m = item.memory;
	if (item.kind === "memory" || item.kind === "note") {
		const scopedTo = m?.scope.startsWith("project:") ? m.scope.slice("project:".length) : "";
		const project = item.kind === "memory" ? scopedTo || item.project || undefined : item.project || undefined;
		const d: UnitDraft = { id: unitId ?? item.id, source: "library", path: unitPath ?? `${item.id}.md`, kind: item.kind, title: item.title, text: item.text, embed: true, ts: item.mentionedAt };
		if (project) d.project = project;
		if (m) {
			d.memoryKind = m.kind as UnitDraft["memoryKind"];
			d.state = m.state as UnitDraft["state"];
			d.scope = m.scope;
			const links: [string, string][] = (m.supersedes ?? []).map(s => ["supersedes", s]);
			if (m.supersededBy) links.push(["superseded-by", m.supersededBy]);
			if (links.length) d.links = links;
		}
		return d;
	}
	const d: UnitDraft = {
		id: unitId ?? item.id,
		source: item.kind === "doc" ? "doc" : "session",
		path: unitPath ?? (item.kind === "doc" ? item.id : `sessions/${item.blockId}.jsonl`),
		kind: item.kind,
		title: item.title,
		text: item.text,
		embed: item.kind !== "tool",
		ts: item.mentionedAt,
	};
	if (item.project) d.project = item.project;
	return d.source === "session" ? asSessionUnit(d, item) : d;
}

/**
 * Production's session unit (`entryUnit`): `contentText` trims the message
 * text, the entry timestamp is its time (here the mention time when the item
 * names none), and owner and agent words link to the notes they name. A
 * no-op for units built by production's adapters (D2, D3).
 */
function asSessionUnit(d: UnitDraft, item: HistoryItem): UnitDraft {
	d.text = d.text.trim();
	d.ts ??= item.mentionedAt;
	if (!d.links && (d.kind === "owner" || d.kind === "agent")) {
		const links = wikiLinks(d.text).map((t): [string, string] => ["links-to", t]);
		if (links.length) d.links = links;
	}
	return d;
}

/** An embedder BrainIndex may "close" without closing the shared one (restore reopens the index). */
function keepOpen(e: Embedder | null): Embedder | null {
	return e ? { model: e.model, embed: (t, r) => e.embed(t, r), close: async () => {} } : null;
}

/** A delivered row of an item, exactly (sha256 of its JSON): same id and version may arrive again with new metadata. */
const occurrenceOf = (json: string) => new Bun.CryptoHasher("sha256").update(json).digest("hex");

interface ArmState {
	/** Unit id → occurrence of the item row it was indexed from. */
	live: [string, string][];
	/** Path key → unit ids (library and doc units). */
	paths: [string, string[]][];
	/** Session copies already indexed. */
	copies: string[];
}

export class ProductionArm implements MemoryArm {
	readonly id: string;
	readonly config: Record<string, unknown>;
	readonly #o: ProductionArmOptions;
	readonly #dbPath: string;
	readonly #store: Database;
	#index: BrainIndex;
	/** Unit id → item (current version). */
	#live = new Map<string, HistoryItem>();
	#paths = new Map<string, Set<string>>();
	#copies = new Set<string>();
	/** Occurrence of each delivered row object. */
	readonly #occ = new WeakMap<HistoryItem, string>();

	constructor(o: ProductionArmOptions) {
		this.#o = o;
		this.id = o.id;
		this.config = {
			caps: o.caps ?? null,
			overfetch: o.overfetch,
			embedder: o.embedder?.model ?? null,
			...(o.experiments ? { experiments: describeExperiments(o.experiments) } : {}),
		};
		const dir = ensurePrivateDir(o.dir);
		this.#dbPath = path.join(dir, "index.sqlite");
		this.#store = new Database(assertPrivate(path.join(dir, "items.sqlite")), { create: true, strict: true });
		this.#store.run("CREATE TABLE IF NOT EXISTS occurrences (occ TEXT PRIMARY KEY, json TEXT NOT NULL)");
		this.#index = this.#open();
	}

	#open(): BrainIndex {
		const ex = this.#o.experiments;
		// The reranker reads the unit's indexed text (caps applied) from the live items, as the bundle does.
		let experiments: BrainExperiments | undefined = ex?.rerank ? { ...ex, rerank: { ...ex.rerank, text: u => this.#unitText(u.id, u.path) } } : ex;
		// G-adj places session units by their items (order keys, parent entry).
		if (experiments?.graph && !experiments.graph.position) experiments = { ...experiments, graph: { ...experiments.graph, position: d => this.#position(d) } };
		return new (this.#o.indexClass ?? BrainIndex)({ dbPath: this.#dbPath, embedder: keepOpen(this.#o.embedder), queryEmbedMs: this.#o.queryEmbedMs ?? 600_000, ...(experiments ? { experiments } : {}) });
	}

	/**
	 * A session unit's place for G-adj: conversation = its file (default),
	 * order = its item's order keys, parent = the parent entry in the same
	 * file (a copy's parent is the parent's copy: copies keep entry ids).
	 */
	#position(d: UnitDraft): { order: number; parent?: string } | undefined {
		const it = this.#live.get(d.id);
		if (!it || d.source !== "session") return undefined;
		const order = it.order[0] * 1e7 + it.order[1];
		if (!it.parentId) return { order };
		const own = /^s:[^/]+\//.exec(d.id)?.[0];
		const parent = d.id !== it.id && own && it.parentId.startsWith("s:") ? own + it.parentId.replace(/^s:[^/]+\//, "") : it.parentId;
		return { order, parent };
	}

	#unitText(id: string, unitPath: string): string | undefined {
		const it = this.#live.get(id);
		return it ? this.#draft(it, id, unitPath).text : undefined;
	}

	get index(): BrainIndex {
		return this.#index;
	}

	/** The draft actually indexed: production fields, paired caps applied to the text. */
	#draft(item: HistoryItem, unitId?: string, unitPath?: string): UnitDraft {
		const d = draftOf(item, unitId, unitPath);
		const cap = capOf(item);
		const caps = this.#o.caps;
		if (caps && cap !== "none") d.text = d.text.slice(0, caps[cap]);
		return d;
	}

	#pathKey(d: UnitDraft): string {
		return `${d.source}\u0000${d.source === "doc" ? (d.project ?? "") : ""}\u0000${d.path}`;
	}

	async ingest(items: HistoryItem[], removed: string[] = [], asOf?: string): Promise<void> {
		const put = this.#store.query("INSERT OR IGNORE INTO occurrences (occ, json) VALUES (?, ?)");
		const sessionDrafts: UnitDraft[] = [];
		const changed = new Set<string>();
		const watermark = asOf === undefined ? Number.POSITIVE_INFINITY : Date.parse(asOf);
		for (const it of items) {
			const json = JSON.stringify(it);
			const occ = occurrenceOf(json);
			put.run(occ, json);
			this.#occ.set(it, occ);
			const copies = it.unit?.copies;
			const base = draftOf(it);
			// Production indexes no session unit without words (entryUnit returns none for an empty message).
			if (base.source === "session" && !base.text) continue;
			if (base.source === "session" && copies?.length) {
				// One production unit per physical copy, indexed once the copy is available.
				for (const c of copies) {
					if (this.#copies.has(c.id)) {
						// The same entry again with new metadata (an update event): re-index the copy from the new row.
						const prev = this.#live.get(c.id);
						if (prev && prev !== it && this.#occ.get(prev) !== occ) {
							this.#live.set(c.id, it);
							sessionDrafts.push(this.#draft(it, c.id, c.path));
						}
						continue;
					}
					if (Date.parse(c.availableAt) > watermark) continue;
					this.#copies.add(c.id);
					this.#live.set(c.id, it);
					const d = this.#draft(it, c.id, c.path);
					this.#addPath(this.#pathKey(d), c.id);
					sessionDrafts.push(d);
				}
				continue;
			}
			this.#live.set(it.id, it);
			const d = this.#draft(it);
			this.#addPath(this.#pathKey(d), it.id);
			if (d.source === "session") sessionDrafts.push(d);
			else changed.add(this.#pathKey(d));
		}
		if (sessionDrafts.length) await this.#index.upsert(sessionDrafts);
		for (const id of removed) {
			// A removed id is a unit id (item or physical copy) or an item whose copies are indexed.
			const units = [...this.#live].filter(([u, it]) => u === id || it.id === id).map(([u]) => u);
			for (const u of units) {
				this.#live.delete(u);
				this.#copies.delete(u);
				for (const [key, ids] of this.#paths) if (ids.delete(u)) changed.add(key);
			}
		}
		for (const key of [...changed].sort()) await this.#replace(key);
	}

	#addPath(key: string, id: string): void {
		const s = this.#paths.get(key);
		if (s) s.add(id);
		else this.#paths.set(key, new Set([id]));
	}

	/** Re-index one source path with its live units (production's replacePath per file). */
	async #replace(key: string): Promise<void> {
		const [source, project, p] = key.split("\u0000") as ["library" | "doc" | "session", string, string];
		const drafts: UnitDraft[] = [];
		for (const id of this.#paths.get(key) ?? []) {
			const it = this.#live.get(id);
			if (!it) continue;
			const copy = it.unit?.copies?.find(c => c.id === id);
			drafts.push(copy ? this.#draft(it, copy.id, copy.path) : this.#draft(it));
		}
		await this.#index.replacePath(source, p, drafts, source === "doc" ? project : undefined);
	}

	/**
	 * Fail closed on vector coverage: every unit that should be embedded must
	 * have a vector of the current model for its current text, counted
	 * directly in the index (missingVectors() is empty while a batch is queued
	 * or during the embedder's retry cooldown, so it cannot prove coverage).
	 */
	async settle(): Promise<SettleResult> {
		await this.#index.embedded();
		const model = this.#o.embedder?.model;
		if (!model) return { ok: true, failed: 0, pending: 0 };
		const db = new Database(this.#dbPath, { readonly: true });
		try {
			const n = (sql: string, ...args: string[]) => db.query<{ n: number }, string[]>(sql).get(...args)?.n ?? 0;
			const expected = n("SELECT count(*) AS n FROM units WHERE embed = 1");
			const present = n("SELECT count(*) AS n FROM units u JOIN vectors v ON v.rowid = u.rowid AND v.model = ? AND v.hash = u.hash WHERE u.embed = 1", model);
			const pending = expected - present;
			return { ok: pending === 0, failed: 0, pending };
		} finally {
			db.close();
		}
	}

	async candidates(q: RecallQuery, overfetchRound: number): Promise<Candidate[]> {
		const round = this.#o.overfetch ? overfetchRound : 0;
		const limit = Math.max(1, Math.floor(q.limit));
		const sq: SearchQuery = { text: q.text, project: q.project, limit: (limit + SPARE_HITS) * 2 ** round };
		if (this.#o.experiments) sq.now = q.now;
		if (q.mode === "auto") sq.auto = true;
		if (q.exclude) {
			sq.excludeSessionId = q.exclude.sessionId;
			if (q.exclude.since !== undefined) sq.excludeSessionSince = q.exclude.since;
		}
		const hits = await this.#index.search(sq);
		const out: Candidate[] = [];
		for (const hit of hits) {
			const it = this.#live.get(hit.unit.id);
			if (!it) continue;
			const d = this.#draft(it, hit.unit.id, hit.unit.path);
			// ContextService.search's checks on the re-read draft.
			if (d.project !== undefined && d.project !== q.project) continue;
			if (d.kind === "memory" && d.state !== "active") continue;
			const type: CandidateType = d.source === "library" ? (d.kind === "memory" ? "memory" : "note") : d.source;
			const c: Candidate = { ref: d.id, text: d.text, label: d.title, lineage: [{ source: it.id, version: it.version }], score: hit.score, via: [...hit.via], type };
			if (d.ts) c.when = d.ts;
			if (d.project) c.project = d.project;
			const basis = (it.unit?.basis ?? it.memory?.basis) as MemoryBasis | undefined;
			if (d.kind === "memory" && d.memoryKind && d.state && basis) c.memory = { kind: d.memoryKind, basis, state: d.state, scope: d.scope ?? "all" };
			if (d.state === "unsupported") c.stale = true;
			out.push(c);
		}
		return out;
	}

	#snapDir(tag: string): string {
		return ensurePrivateDir(path.join(path.dirname(this.#dbPath), "snapshots", tag));
	}

	async snapshot(tag: string): Promise<void> {
		await this.#index.embedded();
		const dir = this.#snapDir(tag);
		const dst = path.join(dir, "index.sqlite");
		fs.rmSync(dst, { force: true });
		const ro = new Database(this.#dbPath, { readonly: true });
		try {
			ro.run(`VACUUM INTO '${dst.replaceAll("'", "''")}'`);
		} finally {
			ro.close();
		}
		fs.chmodSync(dst, 0o600);
		const state: ArmState = {
			live: [...this.#live].map(([u, it]) => [u, this.#occ.get(it) ?? occurrenceOf(JSON.stringify(it))]),
			paths: [...this.#paths].map(([k, s]) => [k, [...s]]),
			copies: [...this.#copies],
		};
		writePrivate(path.join(dir, "state.json"), JSON.stringify(state));
	}

	async restore(tag: string): Promise<void> {
		const dir = this.#snapDir(tag);
		const state = JSON.parse(fs.readFileSync(assertPrivate(path.join(dir, "state.json")), "utf8")) as ArmState;
		this.#index.close();
		for (const sfx of ["", "-wal", "-shm"]) fs.rmSync(`${this.#dbPath}${sfx}`, { force: true });
		fs.copyFileSync(path.join(dir, "index.sqlite"), this.#dbPath);
		fs.chmodSync(this.#dbPath, 0o600);
		this.#index = this.#open();
		const get = this.#store.query<{ json: string }, [string]>("SELECT json FROM occurrences WHERE occ = ?");
		const items = new Map<string, HistoryItem>();
		this.#live = new Map(
			state.live.map(([u, occ]) => {
				let it = items.get(occ);
				if (!it) {
					const row = get.get(occ);
					if (!row) throw new Error(`restore ${tag}: occurrence ${occ} missing from the store`);
					it = JSON.parse(row.json) as HistoryItem;
					items.set(occ, it);
					this.#occ.set(it, occ);
				}
				return [u, it];
			}),
		);
		this.#paths = new Map(state.paths.map(([k, ids]) => [k, new Set(ids)]));
		this.#copies = new Set(state.copies);
	}

	async close(): Promise<void> {
		this.#index.close();
		this.#store.close();
		await this.#o.embedder?.close();
	}
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Embedder for registered A arms; research jobs replace it (e.g. with the disk-cached bge-base worker). */
let embedderFactory: (ctx: ArmContext) => Embedder | null = () => new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp" });

export function setArmEmbedder(f: (ctx: ArmContext) => Embedder | null): void {
	embedderFactory = f;
}

/** The embedder registered arms use (for arms registered in other modules, e.g. arm-rr.ts). */
export function armEmbedder(ctx: ArmContext): Embedder | null {
	return embedderFactory(ctx);
}

/** Frozen paired caps: `ctx.config.caps`, else `P/prereg/caps.json` (`{ tool, custom }`); none → the factory refuses (fail closed). */
export function frozenCaps(ctx: ArmContext): Caps {
	const given = ctx.config.caps as Partial<Caps> | undefined;
	let caps = given;
	if (!caps) {
		const file = path.join(privateRoot(), "prereg", "caps.json");
		if (!fs.existsSync(file)) throw new Error("arm A: no caps in config and no P/prereg/caps.json (caps are frozen in batch 1)");
		caps = JSON.parse(fs.readFileSync(assertPrivate(file), "utf8")) as Partial<Caps>;
	}
	if (!(Number.isInteger(caps.tool) && (caps.tool ?? 0) > 0 && Number.isInteger(caps.custom) && (caps.custom ?? 0) > 0)) throw new Error(`arm A: invalid caps ${JSON.stringify(caps)}`);
	return { tool: caps.tool as number, custom: caps.custom as number };
}

registerArm({
	id: "A.prod",
	description: "omp-bots 6216bae exactly: production index and search, no caps, no resolver",
	resolver: false,
	llmIngest: false,
	factory: async ctx => new ProductionArm({ id: "A.prod", dir: path.join(ctx.runDir, "arm"), embedder: embedderFactory(ctx), overfetch: false }),
});

registerArm({
	id: "A",
	description: "paired baseline: production index and search, frozen paired caps, resolver on",
	resolver: true,
	llmIngest: false,
	factory: async ctx => new ProductionArm({ id: "A", dir: path.join(ctx.runDir, "arm"), embedder: embedderFactory(ctx), caps: frozenCaps(ctx), overfetch: true }),
});

registerArm({
	id: "B.temp",
	description: "A + M3 temporal parts (config.temporal: TemporalExperiment, frozen on dev); time features read the unit time (session units: mention time)",
	resolver: true,
	llmIngest: false,
	factory: async ctx => {
		const temporal = ctx.config.temporal as TemporalExperiment | undefined;
		if (!temporal || !(temporal.arm || temporal.prox || temporal.recency)) throw new Error(`arm B.temp: config.temporal names no part (${JSON.stringify(temporal)})`);
		return new ProductionArm({ id: "B.temp", dir: path.join(ctx.runDir, "arm"), embedder: embedderFactory(ctx), caps: frozenCaps(ctx), overfetch: true, experiments: { temporal } });
	},
});

registerArm({
	id: "B.graph",
	description: "A + M4 graph parts (config.graph: GraphExperiment parts and seedMinCos, frozen on dev); G-adj positions from the items",
	resolver: true,
	llmIngest: false,
	factory: async ctx => {
		const graph = ctx.config.graph as GraphExperiment | undefined;
		if (!graph || !(graph.ent || graph.adj || graph.sem || graph.typed)) throw new Error(`arm B.graph: config.graph names no part (${JSON.stringify(graph)})`);
		return new ProductionArm({ id: "B.graph", dir: path.join(ctx.runDir, "arm"), embedder: embedderFactory(ctx), caps: frozenCaps(ctx), overfetch: true, experiments: { graph } });
	},
});
