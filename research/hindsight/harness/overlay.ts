/**
 * Owner overlay lookup (design v2 §3.3 step 5): a fixed lookup, identical for
 * every arm, over the current `owner` memories in the query's scope. A memory
 * matches when the cosine between the query vector and the memory's vector is
 * at least `cosine` (default 0.55) or the memory holds at least `keywordShare`
 * (default 0.8) of the query's idf-weighted terms; at most `max` (3) match,
 * best first (cosine, then share, then id). Thresholds are frozen on dev
 * (Appendix B: cosine 0.5 / 0.55 / 0.6, share 0.8) and passed in.
 *
 * Same query embedding as the arms: the arms' embedder (bge-base through
 * omp's worker, query role, production's query prefix), the memory embedded
 * as production embeds a library unit (`title\n\ntext`, first 4,000
 * characters, document role).
 *
 * Keyword share mirrors production's automatic-recall share
 * (src/brain/index.ts #autoRelevance) without depending on any arm's index:
 * a term weighs ln((N+1)/df)/ln(N+1) where N and df count the timeline's
 * sources current at `now`; terms no source has are left out. Matching
 * approximates the FTS5 tables: a query word matches a token equal to it or,
 * for words of 4+ characters, a token starting with it (production's prefix
 * query; porter stemming is not reproduced); an identifier term matches a
 * token containing it (production's trigram substring match).
 */

import type { Embedder } from "../../../src/core/types";
import { queryTerms } from "../../../src/brain/tokenize";
import type { OwnerOverlay, SourceView } from "./authority";
import type { HistoryItem, RecallQuery, Timeline } from "./types";

const OWNER_BASES: Record<string, true> = { "owner-explicit": true, "owner-confirmed": true };
/** Production's queued embedding text cut (src/brain/index.ts EMBED_MAX_CHARS). */
const EMBED_MAX_CHARS = 4000;

export interface OverlayParams {
	cosine: number;
	keywordShare: number;
	max: number;
}

export const DEFAULT_OVERLAY: OverlayParams = { cosine: 0.55, keywordShare: 0.8, max: 3 };

/** An owner memory's scope admits the query's project. */
export function ownerInScope(item: HistoryItem, project: string): boolean {
	const scope = item.memory?.scope;
	return scope === "all" || scope === `project:${project}`;
}

/** Current owner memory: an active memory note with an owner basis. */
export function isOwnerMemory(item: HistoryItem | undefined): item is HistoryItem {
	return !!item?.memory && item.memory.state === "active" && OWNER_BASES[item.memory.basis] === true;
}

/** The memory notes of a timeline, by canonical id; current owner memories at any `now`. */
export class OwnerMemories {
	readonly #ids: string[];
	constructor(timeline: Timeline, view: SourceView & { canonical?(key: string): string | undefined }) {
		const ids = new Set<string>();
		for (const it of timeline.items) if (it.memory) ids.add(view.canonical?.(it.id) ?? it.id);
		this.#ids = [...ids].sort();
	}

	/** Current owner memories in the query's scope at `q.now`, by id. */
	current(q: Pick<RecallQuery, "now" | "project">, view: SourceView): HistoryItem[] {
		const out: HistoryItem[] = [];
		for (const id of this.#ids) {
			const s = view.at(id, q.now);
			if (!s || s.removed || !isOwnerMemory(s.current) || !ownerInScope(s.current, q.project)) continue;
			out.push(s.current);
		}
		return out;
	}
}

/** Document vectors by text, computed once per text with the shared embedder (fail closed when it is unavailable). */
export class DocVectors {
	readonly #embedder: Embedder;
	readonly #cache = new Map<string, Float32Array>();
	constructor(embedder: Embedder) {
		this.#embedder = embedder;
	}

	static memoryText(item: Pick<HistoryItem, "title" | "text">): string {
		return `${item.title}\n\n${item.text}`.slice(0, EMBED_MAX_CHARS);
	}

	async documents(texts: readonly string[]): Promise<Float32Array[]> {
		const missing = [...new Set(texts.filter(t => !this.#cache.has(t)))];
		for (let i = 0; i < missing.length; i += 32) {
			const batch = missing.slice(i, i + 32);
			const got = await this.#embedder.embed(batch, "document");
			if (!got || got.length !== batch.length) throw new Error("embedder unavailable (document vectors)");
			batch.forEach((t, j) => this.#cache.set(t, normalize(got[j] as Float32Array)));
		}
		return texts.map(t => this.#cache.get(t) as Float32Array);
	}

	async query(text: string): Promise<Float32Array> {
		const got = await this.#embedder.embed([text], "query");
		if (!got?.[0]) throw new Error("embedder unavailable (query vector)");
		return normalize(got[0]);
	}
}

export function normalize(v: Float32Array): Float32Array {
	let s = 0;
	for (let i = 0; i < v.length; i++) s += (v[i] as number) ** 2;
	const inv = s > 0 ? 1 / Math.sqrt(s) : 0;
	const out = new Float32Array(v.length);
	for (let i = 0; i < v.length; i++) out[i] = (v[i] as number) * inv;
	return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
	let s = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) s += (a[i] as number) * (b[i] as number);
	return s;
}

interface Posting {
	id: string;
	version: string;
}

/** Term postings over every version of every source of a timeline (word and identifier vocabularies). */
export class TermStats {
	readonly #words = new Map<string, Posting[]>();
	readonly #tokens = new Map<string, Posting[]>();
	readonly #ids: string[];

	constructor(timeline: Timeline, canonical: (key: string) => string | undefined = k => k) {
		const ids = new Set<string>();
		const seen = new Set<string>();
		for (const it of timeline.items) {
			const id = canonical(it.id) ?? it.id;
			const vk = `${id}\u0000${it.version}`;
			if (seen.has(vk)) continue;
			seen.add(vk);
			ids.add(id);
			const p: Posting = { id, version: it.version };
			const text = `${it.title}\n${it.text}`;
			const words = new Set<string>();
			for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) words.add(m[0].toLowerCase());
			for (const w of words) push(this.#words, w, p);
			const tokens = new Set<string>();
			for (const raw of text.split(/[\s,;:()[\]{}<>"'`|]+/)) if (raw) tokens.add(raw.toLowerCase());
			for (const t of tokens) push(this.#tokens, t, p);
		}
		this.#ids = [...ids];
	}

	/**
	 * Keyword share of the query's idf-weighted terms held by each of `targets`
	 * (canonical ids), counting only versions current at `now`.
	 */
	shares(text: string, now: string, view: SourceView, targets: readonly string[]): Map<string, number> {
		const cur = new Map<string, string | null>();
		const current = (id: string): string | null => {
			let v = cur.get(id);
			if (v === undefined) {
				const s = view.at(id, now);
				v = s && !s.removed && s.current ? s.current.version : null;
				cur.set(id, v);
			}
			return v;
		};
		let n = 0;
		for (const id of this.#ids) if (current(id) !== null) n++;
		const lnN = Math.log(n + 1);
		const { words, idents } = queryTerms(text);
		const held = new Map<string, number>(targets.map(t => [t, 0]));
		let total = 0;
		const term = (vocab: Map<string, Posting[]>, match: (k: string) => boolean) => {
			const ids = new Set<string>();
			for (const [k, posts] of vocab) {
				if (!match(k)) continue;
				for (const p of posts) if (current(p.id) === p.version) ids.add(p.id);
			}
			if (ids.size === 0 || lnN <= 0) return;
			const w = Math.log((n + 1) / ids.size) / lnN;
			total += w;
			for (const t of targets) if (ids.has(t)) held.set(t, (held.get(t) ?? 0) + w);
		};
		for (const w of words) term(this.#words, k => k === w || (w.length >= 4 && k.startsWith(w)));
		for (const id of idents) {
			const lower = id.toLowerCase();
			term(this.#tokens, k => k.includes(lower));
		}
		const out = new Map<string, number>();
		for (const t of targets) out.set(t, total > 0 ? (held.get(t) ?? 0) / total : 0);
		return out;
	}
}

function push(map: Map<string, Posting[]>, key: string, p: Posting): void {
	const list = map.get(key);
	if (list) list.push(p);
	else map.set(key, [p]);
}

export interface OverlayMatch {
	id: string;
	cosine: number;
	share: number;
}

/** The overlay lookup over one timeline; `lookup` is the resolver's `OwnerOverlay`. */
export class OwnerOverlayLookup {
	readonly params: OverlayParams;
	readonly owners: OwnerMemories;
	readonly #terms: TermStats;
	readonly #vectors: DocVectors;
	/** Last lookup's scored owner memories (diagnostics). */
	last: OverlayMatch[] = [];

	constructor(timeline: Timeline, view: SourceView & { canonical(key: string): string | undefined }, vectors: DocVectors, params: Partial<OverlayParams> = {}) {
		this.params = { ...DEFAULT_OVERLAY, ...params };
		this.owners = new OwnerMemories(timeline, view);
		this.#terms = new TermStats(timeline, k => view.canonical(k));
		this.#vectors = vectors;
	}

	readonly lookup: OwnerOverlay = async (q: RecallQuery, view: SourceView): Promise<string[]> => {
		const owners = this.owners.current(q, view);
		if (owners.length === 0) {
			this.last = [];
			return [];
		}
		const ids = owners.map(o => view.at(o.id, q.now)?.id ?? o.id);
		const [qv, docs] = await Promise.all([this.#vectors.query(q.text), this.#vectors.documents(owners.map(DocVectors.memoryText))]);
		const shares = this.#terms.shares(q.text, q.now, view, ids);
		const scored: OverlayMatch[] = owners.map((_o, i) => ({ id: ids[i] as string, cosine: dot(qv, docs[i] as Float32Array), share: shares.get(ids[i] as string) ?? 0 }));
		this.last = scored;
		return scored
			.filter(s => s.cosine >= this.params.cosine || s.share >= this.params.keywordShare)
			.sort((a, b) => b.cosine - a.cosine || b.share - a.share || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.slice(0, this.params.max)
			.map(s => s.id);
	};
}
