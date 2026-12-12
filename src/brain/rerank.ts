/**
 * Research mechanisms M1 and M2 (Hindsight research, design v2 §2): a
 * cross-encoder (hs-rerank-1) reorders the head of manual search and gates
 * automatic recall. Nothing here runs unless `BrainExperiments.rerank` is set.
 *
 *   M1  the top N fused units (after supersession substitution) are scored;
 *       the head is ordered by probability with score 1 + p, the unscored
 *       tail keeps its RRF score (< 1); link expansion runs afterwards as in
 *       production.
 *   M2  automatic recall's candidates (fused top 40 with cosine ≥ 0.45 or
 *       idf keyword share ≥ 0.5) are scored; kept at p ≥ τ (`replace`) or
 *       p ≥ τ and today's floor (`and`); ordered by p × origin weight.
 *
 * Scores: the ONNX graph outputs one logit per pair; the sigmoid is applied
 * exactly once, here (`sigmoid` in OnnxReranker). A reranker that fails or
 * misses the timeout (default 2 s) leaves the search on the production path.
 *
 * Runtimes (Delta 1): `OnnxReranker` in process (onnxruntime-node + the
 * model's tokenizer.json), `WorkerReranker` in a child process that exits when
 * idle (src/brain/rerank-worker.ts, or any command speaking the same JSON
 * lines), and `FallbackReranker` (first that answers, e.g. a GPU worker then CPU).
 */

import type { Subprocess } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RerankEvent, RerankExperiment, Reranker } from "../core/types";
import { excerpt } from "./service";

/** Characters of a unit's text in a reranked pair (design v2 §2 M1). */
export const PAIR_EXCERPT_CHARS = 1500;
export const DEFAULT_RERANK_TIMEOUT_MS = 2000;
/** M2 defaults (design v2 §2). */
export const AUTO_CANDIDATES = 40;
export const AUTO_MIN_COSINE = 0.45;
export const AUTO_MIN_SHARE = 0.5;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** `[Date: March 5, 2023 (2023-03-05)] ` for an ISO time (UTC), "" when absent or invalid. */
export function datePrefix(ts: string | null | undefined): string {
	const t = ts ? Date.parse(ts) : Number.NaN;
	if (!Number.isFinite(t)) return "";
	const d = new Date(t);
	const iso = d.toISOString().slice(0, 10);
	return `[Date: ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} (${iso})] `;
}

/** The document side of a pair: `title + "\n" + excerpt(text, terms, 1500)`, optionally date-prefixed. */
export function pairDoc(title: string, text: string, terms: readonly string[], ts?: string | null, withDate = false): string {
	const doc = `${title}\n${excerpt(text, terms, PAIR_EXCERPT_CHARS)}`;
	return withDate ? datePrefix(ts) + doc : doc;
}

/**
 * Scores from the experiment's reranker, or undefined (production path) when
 * it rejects, answers with the wrong count or non-finite values, or misses
 * the timeout. Every call reports one RerankEvent.
 */
export async function scoreOrFallback(rr: RerankExperiment, mode: RerankEvent["mode"], query: string, docs: string[]): Promise<number[] | undefined> {
	const t0 = performance.now();
	const done = (e: Omit<RerankEvent, "mode" | "scored" | "ms">): void => rr.onEvent?.({ mode, scored: docs.length, ms: performance.now() - t0, ...e });
	if (docs.length === 0) {
		done({});
		return [];
	}
	const { promise: timeout, resolve } = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => resolve("timeout"), rr.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS);
	try {
		const got = await Promise.race([rr.reranker.score(query, docs), timeout]);
		if (got === "timeout") {
			done({ fallback: "timeout" });
			return undefined;
		}
		if (got.length !== docs.length || got.some(p => !Number.isFinite(p))) {
			done({ fallback: "error", error: `reranker returned ${got.length} scores for ${docs.length} documents` });
			return undefined;
		}
		done({});
		return got;
	} catch (err) {
		done({ fallback: "error", error: err instanceof Error ? err.message : String(err) });
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** One M2 gate candidate: a unit, whether it passed today's absolute floor, and how it was reached. */
export interface GateEntry<R extends { rowid: number }, V> {
	row: R;
	floor: boolean;
	via: Set<V>;
}

/**
 * M2's pool: one entry per unit, in first-reached order. A unit reached on
 * several paths (a current unit and a superseded one standing in for it, or
 * two superseded memories with one successor) passes the floor when any path
 * does, and keeps every path's `via`.
 */
export function mergeGateEntries<R extends { rowid: number }, V>(entries: readonly GateEntry<R, V>[]): GateEntry<R, V>[] {
	const byRow = new Map<number, GateEntry<R, V>>();
	for (const e of entries) {
		const first = byRow.get(e.row.rowid);
		if (!first) byRow.set(e.row.rowid, { row: e.row, floor: e.floor, via: new Set(e.via) });
		else {
			first.floor ||= e.floor;
			for (const v of e.via) first.via.add(v);
		}
	}
	return [...byRow.values()];
}

export function sigmoid(x: number): number {
	return 1 / (1 + Math.exp(-x));
}

// ---------------------------------------------------------------------------
// In-process ONNX runtime
// ---------------------------------------------------------------------------

export interface OnnxRerankerOptions {
	/** Model directory: `onnx/model.onnx` (or `onnxFile`) and `tokenizer.json`. */
	modelDir: string;
	onnxFile?: string;
	/** Name reported as `Reranker.model` (default: the directory's name). */
	name?: string;
	/** Intra-op threads (default 4). */
	threads?: number;
	/** onnxruntime CPU memory arena (default false). */
	arena?: boolean;
	/** Pairs per inference call (default 16). */
	batch?: number;
	/** Pair truncation in tokens (default 8,192, hs-rerank-1's context; MiniLM-L6 512). */
	maxTokens?: number;
	/** onnxruntime execution providers (default ["cpu"]). */
	providers?: string[];
}

// Minimal shapes of the two native modules (loaded lazily so a missing optional dependency is "unavailable").
interface OrtTensor {
	data: Float32Array;
	dims: readonly number[];
}
interface OrtSession {
	inputNames: readonly string[];
	outputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>;
	release(): Promise<void>;
}
interface OrtModule {
	InferenceSession: { create(file: string, opts: Record<string, unknown>): Promise<OrtSession> };
	Tensor: new (type: "int64", data: BigInt64Array, dims: number[]) => unknown;
}
interface Encoding {
	getIds(): number[];
	getTypeIds(): number[];
}
interface Tokenizer {
	encode(a: string, b?: string | null): Promise<Encoding>;
	setTruncation(maxLength: number): void;
}

/** hs-rerank-1 (or any single-logit cross-encoder exported to ONNX) in this process. */
export class OnnxReranker implements Reranker {
	readonly model: string;
	readonly #o: OnnxRerankerOptions;
	#loading: Promise<{ ort: OrtModule; session: OrtSession; tok: Tokenizer; pad: number }> | undefined;

	constructor(o: OnnxRerankerOptions) {
		this.#o = o;
		this.model = o.name ?? path.basename(o.modelDir);
	}

	/** Load the model now (otherwise on the first `score`). */
	load(): Promise<void> {
		return this.#load().then(() => {});
	}

	#load(): Promise<{ ort: OrtModule; session: OrtSession; tok: Tokenizer; pad: number }> {
		this.#loading ??= (async () => {
			// Dynamic on purpose: optional native dependencies, loaded only when an experiment enables
			// the reranker; a missing module makes the reranker unavailable (production path) instead
			// of breaking the extension's import.
			const ort = (await import("onnxruntime-node")) as unknown as OrtModule;
			const { Tokenizer } = (await import("@anush008/tokenizers")) as unknown as { Tokenizer: { fromFile(f: string): Tokenizer } };
			const session = await ort.InferenceSession.create(path.join(this.#o.modelDir, this.#o.onnxFile ?? "onnx/model.onnx"), {
				executionProviders: this.#o.providers ?? ["cpu"],
				intraOpNumThreads: this.#o.threads ?? 4,
				interOpNumThreads: 1,
				enableCpuMemArena: this.#o.arena ?? false,
				graphOptimizationLevel: "all",
			});
			const tok = Tokenizer.fromFile(path.join(this.#o.modelDir, "tokenizer.json"));
			tok.setTruncation(this.#o.maxTokens ?? 8192);
			let pad = 0;
			try {
				const cfg = JSON.parse(fs.readFileSync(path.join(this.#o.modelDir, "config.json"), "utf8")) as { pad_token_id?: number };
				if (typeof cfg.pad_token_id === "number") pad = cfg.pad_token_id;
			} catch {
				// no config.json: pad 0 (masked out either way)
			}
			return { ort, session, tok, pad };
		})();
		this.#loading.catch(() => {
			this.#loading = undefined;
		});
		return this.#loading;
	}

	async score(query: string, docs: string[]): Promise<number[]> {
		const { ort, session, tok, pad } = await this.#load();
		const bs = Math.max(1, this.#o.batch ?? 16);
		const types = session.inputNames.includes("token_type_ids");
		const encs = await Promise.all(docs.map(d => tok.encode(query, d)));
		const all = encs.map(e => e.getIds());
		// Batches of similar length (less padding); scores go back to input order.
		const order = all.map((_, i) => i).sort((a, b) => (all[a] as number[]).length - (all[b] as number[]).length || a - b);
		const out = new Array<number>(docs.length);
		for (let i = 0; i < order.length; i += bs) {
			const idx = order.slice(i, i + bs);
			const rows = idx.map(j => all[j] as number[]);
			const L = Math.max(...rows.map(r => r.length));
			const ids = new BigInt64Array(rows.length * L).fill(BigInt(pad));
			const mask = new BigInt64Array(rows.length * L);
			const tt = types ? new BigInt64Array(rows.length * L) : undefined;
			rows.forEach((row, r) => {
				const typeIds = tt ? (encs[idx[r] as number] as Encoding).getTypeIds() : undefined;
				row.forEach((v, c) => {
					ids[r * L + c] = BigInt(v);
					mask[r * L + c] = 1n;
					if (tt && typeIds) tt[r * L + c] = BigInt(typeIds[c] ?? 0);
				});
			});
			const feeds: Record<string, unknown> = {
				input_ids: new ort.Tensor("int64", ids, [rows.length, L]),
				attention_mask: new ort.Tensor("int64", mask, [rows.length, L]),
			};
			if (tt) feeds.token_type_ids = new ort.Tensor("int64", tt, [rows.length, L]);
			const res = await session.run(feeds);
			const logits = res[session.outputNames[0] as string];
			if (!logits) throw new Error("reranker produced no output");
			// One logit per pair; the only sigmoid applied to these scores.
			const per = logits.data.length / rows.length;
			idx.forEach((j, r) => (out[j] = sigmoid(logits.data[r * per] as number)));
		}
		return out;
	}

	async close(): Promise<void> {
		const l = this.#loading;
		this.#loading = undefined;
		if (l) await (await l).session.release();
	}
}

// ---------------------------------------------------------------------------
// Worker process (exits when idle) and fallback chain
// ---------------------------------------------------------------------------

export interface WorkerRerankerOptions {
	/** Command line of the worker; it reads JSON lines `{id, query, docs}` and writes `{id, scores}` / `{id, error}` after `{ready:true}`. */
	cmd: string[];
	name: string;
	env?: Record<string, string>;
	/** Longest wait for `{ready:true}` (default 60 s). */
	startMs?: number;
}

interface WorkerProc {
	child: Subprocess<"pipe", "pipe", "inherit">;
	ready: Promise<void>;
	pending: Map<number, Pending>;
}

interface Pending {
	resolve(scores: number[]): void;
	reject(err: Error): void;
}

/**
 * A reranker in a child process, started on the first call. The worker
 * exits by itself after its idle time (its own setting); the next call starts
 * a new one, so between messages no model memory stays in either process.
 */
export class WorkerReranker implements Reranker {
	readonly model: string;
	readonly #o: WorkerRerankerOptions & { startMs: number };
	#proc: WorkerProc | undefined;
	#next = 0;
	/** Process starts so far (cold starts). */
	starts = 0;

	constructor(o: WorkerRerankerOptions) {
		this.#o = { ...o, startMs: o.startMs ?? 60_000 };
		this.model = o.name;
	}

	get pid(): number | undefined {
		return this.#proc?.child.pid;
	}

	#start(): WorkerProc {
		const child = Bun.spawn(this.#o.cmd, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, ...this.#o.env } });
		this.starts++;
		const pending = new Map<number, Pending>();
		const { promise: ready, resolve: onReady, reject: onFail } = Promise.withResolvers<void>();
		const proc = { child, ready, pending };
		const fail = (err: Error): void => {
			if (this.#proc === proc) this.#proc = undefined;
			onFail(err);
			for (const p of pending.values()) p.reject(err);
			pending.clear();
		};
		const timer = setTimeout(() => {
			fail(new Error(`reranker worker not ready after ${this.#o.startMs} ms`));
			child.kill();
		}, this.#o.startMs);
		ready.then(() => clearTimeout(timer), () => clearTimeout(timer));
		ready.catch(() => {});
		void (async () => {
			let buf = "";
			const dec = new TextDecoder();
			for await (const chunk of child.stdout) {
				buf += dec.decode(chunk, { stream: true });
				for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line) as { ready?: boolean; id?: number; scores?: number[]; error?: string };
					if (msg.ready) onReady();
					else if (msg.id !== undefined) {
						const p = pending.get(msg.id);
						pending.delete(msg.id);
						if (msg.scores) p?.resolve(msg.scores);
						else p?.reject(new Error(msg.error ?? "reranker worker error"));
					}
				}
			}
			fail(new Error(`reranker worker exited (${await child.exited})`));
		})();
		this.#proc = proc;
		return proc;
	}

	/** Resolves when the current worker process exits (undefined when none runs). */
	get exited(): Promise<number> | undefined {
		return this.#proc?.child.exited;
	}

	async score(query: string, docs: string[]): Promise<number[]> {
		// A worker that has exited (idle) but whose output has not been drained yet counts as gone.
		const running = this.#proc && this.#proc.child.exitCode === null && this.#proc.child.signalCode === null ? this.#proc : undefined;
		const proc = running ?? this.#start();
		await proc.ready;
		const id = this.#next++;
		const { promise, resolve, reject } = Promise.withResolvers<number[]>();
		proc.pending.set(id, { resolve, reject });
		proc.child.stdin.write(`${JSON.stringify({ id, query, docs })}\n`);
		proc.child.stdin.flush();
		return promise;
	}

	/** Start the worker now (e.g. when the owner starts a turn) and wait until it is ready. */
	async warm(): Promise<void> {
		await (this.#proc ?? this.#start()).ready;
	}

	async close(): Promise<void> {
		const p = this.#proc;
		this.#proc = undefined;
		if (!p) return;
		p.child.stdin.end();
		p.child.kill();
		await p.child.exited;
	}
}

/** The first reranker that answers (e.g. a GPU worker, then the CPU path). */
export class FallbackReranker implements Reranker {
	readonly model: string;
	readonly #chain: readonly Reranker[];
	readonly #retryMs: number;
	/** Per member: time of its last failure; a failed member is skipped for `retryMs` (a dead GPU worker is not restarted per query). */
	readonly #failedAt: number[];
	/** Index of the reranker that answered the last call. */
	last = -1;

	constructor(chain: readonly Reranker[], opts: { retryMs?: number } = {}) {
		if (chain.length === 0) throw new Error("FallbackReranker needs at least one reranker");
		this.#chain = chain;
		this.#retryMs = opts.retryMs ?? 10 * 60_000;
		this.#failedAt = chain.map(() => Number.NEGATIVE_INFINITY);
		this.model = chain.map(r => r.model).join(" > ");
	}

	async score(query: string, docs: string[]): Promise<number[]> {
		let lastErr: unknown;
		const now = Date.now();
		for (let i = 0; i < this.#chain.length; i++) {
			// The last member is always tried: skipping it would only turn a slow answer into none.
			if (i < this.#chain.length - 1 && now - (this.#failedAt[i] as number) < this.#retryMs) continue;
			try {
				const s = await (this.#chain[i] as Reranker).score(query, docs);
				this.last = i;
				return s;
			} catch (err) {
				this.#failedAt[i] = Date.now();
				lastErr = err;
			}
		}
		throw lastErr;
	}
}
