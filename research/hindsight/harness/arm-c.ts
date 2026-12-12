/**
 * Arm C (design v2 §2 H-C, §9.4; Delta 4 L4): Hindsight 1.3.2 as the memory
 * backend behind our context engine. The arm talks to a running hindsight-api
 * (`hindsight-unit.sh`) over HTTP; one Hindsight bank holds one arm's state.
 *
 * Ingest (retain). Items are grouped into Hindsight documents:
 * - a session block (exchange) is one document (`document_id` = "s:<blockId>"),
 *   retained with Hindsight's default extraction (`concise`, gpt-6-luna);
 * - a library note or project doc file is one document ("l:<project>|<path>"),
 *   retained verbatim through the bank's retain strategy `library` =
 *   `retain_extraction_mode: chunks` (no model call; deviation D-007: the
 *   ≈ 700 short library/doc versions would cost ≈ 4k tokens of extraction
 *   prompt each). A new version replaces the document (`update_mode` replace).
 * Content = the items in order, each after an entry header
 * `[entry k · OWNER · <ISO time>]`, with the paired caps applied (the same
 * text arm A indexes). Timestamp = the document's latest availability; tags
 * `project:<id>` or `scope:all` for unprojected library notes; observation
 * scope `combined` (server default), so consolidation never merges across
 * projects. A document whose content hash is unchanged is not retained again,
 * so a replay over an already ingested bank (step L5) re-sends nothing.
 *
 * Lineage. After each retain the arm reads the document's chunks and maps each
 * chunk to the items whose entry text overlaps it (by offset in the content);
 * a fact's lineage = its chunk's items at their versions, an observation's =
 * the union over its source facts. The mapping is kept with the bank under
 * P/hindsight/banks/<bank>/state.json, so a later process resolves lineage
 * without re-ingesting.
 *
 * Recall: POST /memories/recall with the query text, `query_timestamp` = now,
 * tags `project:<q>` + `scope:all` matched `any_strict`, budget mid (manual)
 * or low (auto), `max_tokens` = ceil(bytes/3) doubled per overfetch round
 * (§3.4 item 4), optional `types` (C.-obs toggle: world + experience only).
 *
 * Snapshots: Hindsight's state is not rolled back by this arm. `snapshot()`
 * records the document state; `restore()` succeeds only when the bank still
 * holds exactly that state and fails closed otherwise (a rollback needs a new
 * bank or a pg0 data-dir copy taken with the API stopped).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { registerArm } from "./arm";
import { capOf, frozenCaps, type Caps } from "./arm-a";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import type { ArmContext, Candidate, CandidateType, HistoryItem, MemoryArm, RecallQuery, SettleResult } from "./types";

export interface HindsightArmOptions {
	id: string;
	/** hindsight-api base URL (e.g. http://127.0.0.1:18888). */
	url: string;
	bank: string;
	caps: Caps;
	/** Bank setting `enable_observations` (consolidation); fixed when the bank is created. */
	observations: boolean;
	/** Recall fact types; undefined = Hindsight's default (all). */
	types?: string[];
	/** Max wait for settle (ms). */
	settleTimeoutMs?: number;
	log?: (msg: string) => void;
}

interface DocEntry {
	id: string;
	version: string;
	/** Item text as retained (caps applied). */
	start: number;
	end: number;
}

interface DocState {
	hash: string;
	kind: "session" | "library";
	entries: DocEntry[];
	/** chunk id → indexes into entries. */
	chunks: Record<string, number[]>;
}

interface BankState {
	bank: string;
	observations: boolean;
	docs: Record<string, DocState>;
}

interface RecallResult {
	id: string;
	text: string;
	type: string;
	document_id: string | null;
	chunk_id: string | null;
	occurred_start: string | null;
	mentioned_at: string | null;
	source_fact_ids: string[] | null;
	scores?: { final?: number };
}

const LIBRARY_STRATEGY = "library";
const RETAIN_BATCH = 50;

/** Item text after the paired caps: the text arm A indexes (`ProductionArm`'s cap rule). */
function cap(item: HistoryItem, caps: Caps): string {
	const c = capOf(item);
	return c === "none" ? item.text : item.text.slice(0, caps[c]);
}

function header(k: number, it: HistoryItem): string {
	// Lifecycle fields (basis, state) are not part of the text: the resolver reads them from the timeline at `now`,
	// and a state-only change (e.g. candidate → active) must not re-retain and re-consolidate an unchanged note.
	if (it.kind === "memory" && it.memory) return `[entry ${k} · memory note · ${it.memory.kind}, scope ${it.memory.scope}]\n# ${it.title}`;
	if (it.kind === "doc" || it.kind === "note") return `[entry ${k} · ${it.kind} · ${it.title}]`;
	const who = it.kind === "owner" ? "OWNER" : it.kind === "agent" ? "PM" : it.kind === "tool" ? `TOOL ${it.title}` : it.kind.toUpperCase();
	return `[entry ${k} · ${who} · ${it.mentionedAt}]`;
}

/** Document key: a session block, or a library/doc file. */
export function docKey(it: HistoryItem): string {
	if (it.unit?.source === "session" || !it.unit) return `s:${it.blockId}`;
	return `l:${it.project}|${it.unit.source}|${it.unit.path}`;
}

/** Document content and the [start, end) span of every item's text in it. */
export function docContent(items: readonly HistoryItem[], caps: Caps): { content: string; entries: DocEntry[] } {
	let content = "";
	const entries: DocEntry[] = [];
	items.forEach((it, k) => {
		const head = `${content ? "\n\n" : ""}${header(k + 1, it)}\n`;
		const start = content.length + head.length;
		const text = cap(it, caps);
		content += head + text;
		entries.push({ id: it.id, version: it.version, start, end: start + text.length });
	});
	return { content, entries };
}

export class HindsightArm implements MemoryArm {
	readonly id: string;
	readonly config: Record<string, unknown>;
	readonly #o: HindsightArmOptions;
	readonly #stateFile: string;
	#state: BankState;
	/** Live items per document (this process's replay view). */
	readonly #live = new Map<string, Map<string, HistoryItem>>();
	readonly #byId = new Map<string, string>();
	readonly stats = { retained: 0, skippedUnchanged: 0, deleted: 0, chunkUnmapped: 0, lineageFallback: 0, recallMs: [] as number[] };

	constructor(o: HindsightArmOptions) {
		this.#o = o;
		this.id = o.id;
		this.config = { bank: o.bank, observations: o.observations, types: o.types ?? null, caps: o.caps, libraryMode: "chunks", observationScopes: "combined" };
		this.#stateFile = path.join(ensurePrivateDir(path.join(privateRoot(), "hindsight", "banks", o.bank)), "state.json");
		this.#state = fs.existsSync(this.#stateFile) ? (JSON.parse(fs.readFileSync(assertPrivate(this.#stateFile), "utf8")) as BankState) : { bank: o.bank, observations: o.observations, docs: {} };
		if (this.#state.observations !== o.observations) throw new Error(`bank ${o.bank} was created with observations=${this.#state.observations}`);
	}

	async #api<T>(method: string, route: string, body?: unknown): Promise<T> {
		const res = await fetch(`${this.#o.url}/v1/default/banks/${encodeURIComponent(this.#o.bank)}${route}`, {
			method,
			headers: { "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
			timeout: false,
		});
		const text = await res.text();
		if (!res.ok) throw new Error(`hindsight ${method} ${route}: HTTP ${res.status} ${text.slice(0, 400)}`);
		return (text ? JSON.parse(text) : {}) as T;
	}

	/** Create the bank (idempotent) with the arm's fixed settings. */
	async init(): Promise<void> {
		await this.#api("PUT", "", { name: this.#o.bank, enable_observations: this.#o.observations });
		await this.#api("PATCH", "/config", { updates: { enable_observations: this.#o.observations, retain_strategies: { [LIBRARY_STRATEGY]: { retain_extraction_mode: "chunks" } } } });
		this.#save();
	}

	#save(): void {
		writePrivate(this.#stateFile, JSON.stringify(this.#state));
	}

	async ingest(items: HistoryItem[], removed: string[] = []): Promise<void> {
		const touched = new Set<string>();
		for (const it of items) {
			const key = docKey(it);
			let docItems = this.#live.get(key);
			if (!docItems) this.#live.set(key, (docItems = new Map()));
			docItems.set(it.id, it);
			this.#byId.set(it.id, key);
			touched.add(key);
		}
		for (const id of removed) {
			const key = this.#byId.get(id);
			if (!key) continue;
			this.#live.get(key)?.delete(id);
			touched.add(key);
		}
		const library: { key: string; body: Record<string, unknown>; entries: DocEntry[]; hash: string }[] = [];
		for (const key of touched) {
			const live = [...(this.#live.get(key)?.values() ?? [])].sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
			if (live.length === 0) {
				if (this.#state.docs[key]) {
					await this.#api("DELETE", `/documents/${encodeURIComponent(key)}`);
					delete this.#state.docs[key];
					this.stats.deleted++;
					this.#save();
				}
				continue;
			}
			const { content, entries } = docContent(live, this.#o.caps);
			const hash = createHash("sha256").update(content).digest("hex");
			const known = this.#state.docs[key];
			if (known?.hash === hash) {
				// Same text: only item versions (metadata) changed; lineage follows the new versions, nothing is sent.
				known.entries = entries;
				this.stats.skippedUnchanged++;
				this.#save();
				continue;
			}
			const project = live[0]?.project ?? "";
			const isSession = key.startsWith("s:");
			const body: Record<string, unknown> = {
				content,
				timestamp: new Date(Math.max(...live.map(i => Date.parse(i.availableAt)))).toISOString(),
				context: isSession ? `Conversation between the owner and the project-manager agent (PM) of project ${project}, with tool output and worker reports abridged.` : `${live[0]?.kind === "doc" ? "Project documentation" : "PM library note"} (${project || "all projects"}).`,
				document_id: key,
				tags: project ? [`project:${project}`] : ["scope:all"],
				metadata: { doc: key },
			};
			if (isSession) {
				const t0 = performance.now();
				await this.#api("POST", "/memories", { items: [body], async: false });
				this.#o.log?.(`retained ${key}: ${content.length} chars in ${Math.round(performance.now() - t0)} ms`);
				await this.#record(key, "session", hash, entries, content);
			} else library.push({ key, body: { ...body, strategy: LIBRARY_STRATEGY }, entries, hash });
		}
		for (let i = 0; i < library.length; i += RETAIN_BATCH) {
			const batch = library.slice(i, i + RETAIN_BATCH);
			await this.#api("POST", "/memories", { items: batch.map(b => b.body), async: false });
			for (const b of batch) await this.#record(b.key, "library", b.hash, b.entries, String(b.body.content));
		}
	}

	/** Map the document's chunks to its entries (by offset in the content) and persist. */
	async #record(key: string, kind: DocState["kind"], hash: string, entries: DocEntry[], content: string): Promise<void> {
		const r = await this.#api<{ items: { chunk_id: string; chunk_index: number; chunk_text: string }[] }>("GET", `/documents/${encodeURIComponent(key)}/chunks?limit=1000`);
		const chunks: Record<string, number[]> = {};
		let cursor = 0;
		for (const c of [...r.items].sort((a, b) => a.chunk_index - b.chunk_index)) {
			const probe = c.chunk_text.trim().slice(0, 160);
			let at = content.indexOf(probe, cursor);
			if (at < 0) at = content.indexOf(probe);
			let hits: number[];
			if (at >= 0) {
				const end = at + c.chunk_text.trim().length;
				hits = entries.flatMap((e, i) => (e.start < end && e.end > at ? [i] : []));
				cursor = at;
			} else {
				// Fall back to the entry headers inside the chunk.
				hits = [...c.chunk_text.matchAll(/\[entry (\d+) · /g)].map(m => Number(m[1]) - 1).filter(i => i >= 0 && i < entries.length);
				if (hits.length === 0) {
					hits = entries.map((_, i) => i);
					this.stats.chunkUnmapped++;
				}
			}
			chunks[c.chunk_id] = hits;
		}
		this.#state.docs[key] = { hash, kind, entries, chunks };
		this.stats.retained++;
		this.#save();
	}

	async settle(): Promise<SettleResult> {
		const deadline = Date.now() + (this.#o.settleTimeoutMs ?? 4 * 3600_000);
		for (;;) {
			const s = await this.#api<{ pending_operations: number; failed_operations: number; pending_consolidation: number; failed_consolidation: number }>("GET", "/stats");
			const failed = s.failed_operations + s.failed_consolidation;
			const pending = s.pending_operations + (this.#o.observations ? s.pending_consolidation : 0);
			if (failed > 0 || pending === 0) return { ok: failed === 0, failed, pending };
			if (Date.now() > deadline) return { ok: false, failed, pending };
			this.#o.log?.(`settle: ${s.pending_operations} operations, ${s.pending_consolidation} facts awaiting consolidation`);
			await Bun.sleep(15_000);
		}
	}

	/** Lineage of one fact (its chunk's entries) at the versions retained. */
	#factLineage(docId: string | null, chunkId: string | null): { source: string; version: string }[] {
		const doc = docId ? this.#state.docs[docId] : undefined;
		if (!doc) return [];
		let idx = chunkId ? doc.chunks[chunkId] : undefined;
		if (!idx) {
			idx = doc.entries.map((_, i) => i);
			this.stats.lineageFallback++;
		}
		return idx.map(i => doc.entries[i]).filter((e): e is DocEntry => e !== undefined).map(e => ({ source: e.id, version: e.version }));
	}

	async candidates(q: RecallQuery, overfetchRound: number): Promise<Candidate[]> {
		const t0 = performance.now();
		const body: Record<string, unknown> = {
			query: q.text,
			budget: q.mode === "manual" ? "mid" : "low",
			max_tokens: Math.ceil(q.budgetBytes / 3) * 2 ** overfetchRound,
			query_timestamp: q.now,
			tags: [`project:${q.project}`, "scope:all"],
			tags_match: "any_strict",
			include: { entities: null, source_facts: {} },
		};
		if (this.#o.types) body.types = this.#o.types;
		const r = await this.#api<{ results: RecallResult[]; source_facts?: Record<string, RecallResult> | null }>("POST", "/memories/recall", body);
		const out: Candidate[] = [];
		for (const x of r.results) {
			let lineage: { source: string; version: string }[];
			let type: CandidateType;
			if (x.type === "observation") {
				type = "observation";
				const seen = new Set<string>();
				lineage = [];
				for (const fid of x.source_fact_ids ?? []) {
					let f = r.source_facts?.[fid];
					if (!f) f = await this.#api<RecallResult>("GET", `/memories/${fid}`);
					for (const l of this.#factLineage(f.document_id, f.chunk_id)) {
						if (seen.has(l.source)) continue;
						seen.add(l.source);
						lineage.push(l);
					}
				}
			} else {
				lineage = this.#factLineage(x.document_id, x.chunk_id);
				type = x.document_id && this.#state.docs[x.document_id]?.kind === "library" ? "note" : "fact";
			}
			const c: Candidate = {
				ref: `hs:${x.type}:${x.id}`,
				text: x.text,
				label: x.type === "observation" ? "Hindsight observation" : `Hindsight ${x.type} fact`,
				lineage,
				score: x.scores?.final ?? 0,
				via: ["hindsight"],
				type,
				project: q.project,
			};
			const when = x.occurred_start ?? x.mentioned_at;
			if (when) c.when = when;
			out.push(c);
		}
		this.stats.recallMs.push(performance.now() - t0);
		return out;
	}

	async snapshot(tag: string): Promise<void> {
		const dir = ensurePrivateDir(path.join(privateRoot(), "hindsight", "banks", this.#o.bank, "snapshots"));
		writePrivate(path.join(dir, `${tag}.json`), JSON.stringify(Object.fromEntries(Object.entries(this.#state.docs).map(([k, d]) => [k, d.hash]))));
	}

	async restore(tag: string): Promise<void> {
		const file = path.join(privateRoot(), "hindsight", "banks", this.#o.bank, "snapshots", `${tag}.json`);
		const snap = JSON.parse(fs.readFileSync(assertPrivate(file), "utf8")) as Record<string, string>;
		const now = Object.fromEntries(Object.entries(this.#state.docs).map(([k, d]) => [k, d.hash]));
		const same = Object.keys(snap).length === Object.keys(now).length && Object.entries(snap).every(([k, h]) => now[k] === h);
		if (!same) throw new Error(`arm C: bank ${this.#o.bank} does not hold snapshot ${tag}; Hindsight banks are not rolled back (use a new bank)`);
		// The replay re-delivers from the snapshot; live items are rebuilt from it.
		this.#live.clear();
		this.#byId.clear();
	}

	async close(): Promise<void> {
		this.#save();
	}
}

function armFactory(id: string) {
	return async (ctx: ArmContext): Promise<MemoryArm> => {
		const url = (ctx.config.url as string | undefined) ?? process.env.HSR_HINDSIGHT_URL;
		const bank = ctx.config.bank as string | undefined;
		if (!url || !bank) throw new Error(`arm ${id}: config.bank and HSR_HINDSIGHT_URL (or config.url) are required`);
		const types = ctx.config.types as string[] | undefined;
		const arm = new HindsightArm({ id, url, bank, caps: frozenCaps(ctx), observations: ctx.config.observations !== false, ...(types ? { types } : {}), log: m => console.error(`[${id}] ${m}`) });
		await arm.init();
		return arm;
	};
}

registerArm({ id: "C", description: "Hindsight 1.3.2 recall + resolver (common authority setup)", resolver: true, llmIngest: true, factory: armFactory("C") });
registerArm({ id: "C.native", description: "Hindsight 1.3.2 recall without the resolver (diagnostic)", resolver: false, llmIngest: true, factory: armFactory("C.native") });
