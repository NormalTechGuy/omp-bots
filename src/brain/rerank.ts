/**
 * Reranked search (`brain.rerank`): a cross-encoder (hs-rerank-1, Hindsight
 * AI, MIT) reads the query with each of the top fused results of a manual
 * search and reorders them by its relevance probability (BrainIndex
 * #rerankHead). The model runs in a worker process (src/brain/rerank-worker.ts)
 * started on the first search; it exits when idle, so between conversations
 * no model memory stays in omp or anywhere else. A reranker that fails or
 * misses its timeout leaves the results in their usual order.
 *
 * Scores: the ONNX graph outputs one logit per pair; the sigmoid is applied
 * exactly once, in OnnxReranker (the model's sentence-transformers config
 * sets activation Identity, so its logits are not probabilities yet).
 */

import type { Subprocess } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RerankEvent, Reranker } from "../core/types";

/** Characters of a unit's text in a reranked pair (around the query terms). */
export const PAIR_EXCERPT_CHARS = 1500;
export const MODEL_FILES = ["onnx/model.onnx", "tokenizer.json", "config.json"] as const;
/** Marker scripts/fetch-reranker.sh writes once every pinned file matched its hash. */
export const VERIFIED_MARK = ".verified";

/**
 * Why the model in `modelDir` cannot be used (empty when it can): missing
 * files, and for the installer-managed directory (`managed`) a missing
 * verification mark (a failed or interrupted download). A directory the
 * owner chose is used as it is.
 */
export function modelProblems(modelDir: string, managed: boolean): string[] {
	const out: string[] = MODEL_FILES.filter(f => !fs.existsSync(path.join(modelDir, f))).map(f => `${f} is missing`);
	if (managed && out.length === 0 && !fs.existsSync(path.join(modelDir, VERIFIED_MARK))) out.push("the download was not verified (rerun install.sh --reranker)");
	return out;
}

/**
 * Scores from `reranker` for the documents `prepare` gives, or undefined
 * (results keep their order) when preparing them fails, the reranker
 * rejects, answers with the wrong count or non-finite values, or misses the
 * timeout: `coldTimeoutMs` when the call has to start the model, else
 * `timeoutMs`. The reranker is told the timeout, so its own work ends with
 * it (a worker is stopped). Every call reports one RerankEvent.
 */
export async function scoreOrFallback(
	rr: { reranker: Reranker; timeoutMs: number; coldTimeoutMs: number; onEvent?: (e: RerankEvent) => void },
	query: string,
	prepare: () => Promise<string[]>,
): Promise<number[] | undefined> {
	const t0 = performance.now();
	const cold = rr.reranker.warm === false;
	let scored = 0;
	const done = (e: Pick<RerankEvent, "fallback" | "error">): void => rr.onEvent?.({ scored, ms: Math.round(performance.now() - t0), cold, ...e });
	let docs: string[];
	try {
		docs = await prepare();
	} catch (err) {
		done({ fallback: "error", error: `documents: ${err instanceof Error ? err.message : String(err)}` });
		return undefined;
	}
	scored = docs.length;
	const timeoutMs = cold ? rr.coldTimeoutMs : rr.timeoutMs;
	let timer: Timer | undefined;
	try {
		// The reranker is called first (inside the try: a synchronous throw falls back too), so its own
		// deadline (same length, set synchronously) fires before this backstop and has stopped its work.
		const scoring = rr.reranker.score(query, docs, timeoutMs);
		const { promise: timeout, resolve } = Promise.withResolvers<"timeout">();
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
		const got = await Promise.race([scoring, timeout]);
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
		const message = err instanceof Error ? err.message : String(err);
		done(err instanceof RerankTimeout ? { fallback: "timeout" } : { fallback: "error", error: message });
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** A worker call that missed its deadline (the worker was stopped). */
export class RerankTimeout extends Error {}

// ---------------------------------------------------------------------------
// ONNX runtime (runs inside the worker process)
// ---------------------------------------------------------------------------

export interface OnnxRerankerOptions {
	/** Model directory: `onnx/model.onnx`, `tokenizer.json`, `config.json`. */
	modelDir: string;
	/** Intra-op threads (default 4). */
	threads?: number;
	/** onnxruntime CPU memory arena (default true). */
	arena?: boolean;
	/** Pairs per inference call (default 4). */
	batch?: number;
	/** Pair truncation in tokens (default 512; hs-rerank-1 reads up to 8,192). */
	maxTokens?: number;
}

// Minimal shapes of the two native modules (loaded lazily: optional dependencies).
interface OrtTensor {
	data: Float32Array;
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
interface Loaded {
	ort: OrtModule;
	session: OrtSession;
	tok: Tokenizer;
	pad: number;
}

/** A single-logit cross-encoder exported to ONNX (hs-rerank-1), on the CPU of this process. */
export class OnnxReranker implements Reranker {
	readonly model: string;
	readonly #o: OnnxRerankerOptions;
	#loading: Promise<Loaded> | undefined;

	constructor(o: OnnxRerankerOptions) {
		this.#o = o;
		this.model = path.basename(o.modelDir);
	}

	/** Load the model now (otherwise on the first `score`). */
	async load(): Promise<void> {
		await this.#load();
	}

	#load(): Promise<Loaded> {
		this.#loading ??= (async () => {
			// Dynamic on purpose: optional native dependencies (installed only with install.sh --reranker);
			// a missing module fails this worker's start, and search keeps its usual order.
			const ort = (await import("onnxruntime-node")) as unknown as OrtModule;
			const { Tokenizer } = (await import("@anush008/tokenizers")) as unknown as { Tokenizer: { fromFile(f: string): Tokenizer } };
			const session = await ort.InferenceSession.create(path.join(this.#o.modelDir, "onnx", "model.onnx"), {
				executionProviders: ["cpu"],
				intraOpNumThreads: this.#o.threads ?? 4,
				interOpNumThreads: 1,
				enableCpuMemArena: this.#o.arena ?? true,
				graphOptimizationLevel: "all",
			});
			const tok = Tokenizer.fromFile(path.join(this.#o.modelDir, "tokenizer.json"));
			tok.setTruncation(this.#o.maxTokens ?? 512);
			const cfg = JSON.parse(fs.readFileSync(path.join(this.#o.modelDir, "config.json"), "utf8")) as { pad_token_id?: unknown };
			return { ort, session, tok, pad: typeof cfg.pad_token_id === "number" ? cfg.pad_token_id : 0 };
		})();
		this.#loading.catch(() => {
			this.#loading = undefined;
		});
		return this.#loading;
	}

	async score(query: string, docs: string[]): Promise<number[]> {
		const { ort, session, tok, pad } = await this.#load();
		const bs = Math.max(1, this.#o.batch ?? 4);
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
			idx.forEach((j, r) => (out[j] = 1 / (1 + Math.exp(-(logits.data[r * per] as number)))));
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
// Worker process client
// ---------------------------------------------------------------------------

export interface WorkerRerankerOptions {
	/** Command line of the worker: reads JSON lines `{id, query, docs, deadline?}`, writes `{ready:true}` once, then `{id, scores}` / `{id, error}`. */
	cmd: string[];
	model: string;
	env?: Record<string, string>;
	/** Longest wait for `{ready:true}` when a call gives no timeout of its own (default 60 s). */
	startMs?: number;
	/** No worker is started for this long after one failed, crashed or missed a deadline (default 10 min). */
	retryMs?: number;
	/** Clock for the retry back-off (default Date.now). */
	now?: () => number;
}

interface WorkerProc {
	child: Subprocess<"pipe", "pipe", "ignore">;
	ready: Promise<void>;
	isReady: boolean;
	pending: Map<number, { resolve(scores: number[]): void; reject(err: Error): void }>;
	/** Stop using this worker: reject its waiters; `unhealthy` starts the back-off. Idempotent. */
	fail(err: Error, unhealthy: boolean): void;
}

const DEFAULT_START_MS = 60_000;
const DEFAULT_RETRY_MS = 10 * 60_000;

/**
 * A reranker in a child process, started on the first call. The worker
 * exits by itself after its idle time (its own `--idle-ms`) or when this
 * process goes away (stdin closes); the next call starts a new one.
 *
 * No work outlives its caller's deadline: a call given `timeoutMs` that has
 * no answer by then (worker still loading, or stalled) kills the worker and
 * rejects every call waiting on it with RerankTimeout. A worker that cannot
 * be spawned, does not start, crashes or misses a deadline makes calls
 * reject at once for `retryMs`, so a broken setup costs one failure per
 * back-off, not one per search.
 */
export class WorkerReranker implements Reranker {
	readonly model: string;
	readonly #o: WorkerRerankerOptions;
	readonly #now: () => number;
	#proc: WorkerProc | undefined;
	#next = 0;
	#failedAt = Number.NEGATIVE_INFINITY;
	#lastError = "";
	/** Worker processes started so far. */
	starts = 0;

	constructor(o: WorkerRerankerOptions) {
		this.#o = o;
		this.model = o.model;
		this.#now = o.now ?? Date.now;
	}

	get warm(): boolean {
		return this.#live()?.isReady === true;
	}

	/** Process id of the running worker. */
	get pid(): number | undefined {
		return this.#live()?.child.pid;
	}

	/** Resolves when the current worker exits (undefined when none runs). */
	get exited(): Promise<number> | undefined {
		return this.#proc?.child.exited;
	}

	/** The running worker; one that exited but whose output is not drained yet counts as gone. */
	#live(): WorkerProc | undefined {
		const p = this.#proc;
		return p && p.child.exitCode === null && p.child.signalCode === null ? p : undefined;
	}

	#unhealthy(err: Error): void {
		this.#failedAt = this.#now();
		this.#lastError = err.message;
	}

	#start(): WorkerProc {
		let child: Subprocess<"pipe", "pipe", "ignore">;
		try {
			child = Bun.spawn(this.#o.cmd, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...this.#o.env } });
		} catch (err) {
			const e = new Error(`reranker worker could not be started: ${err instanceof Error ? err.message : String(err)}`);
			this.#unhealthy(e);
			throw e;
		}
		child.unref();
		this.starts++;
		const { promise: ready, resolve: onReady, reject: onFail } = Promise.withResolvers<void>();
		ready.catch(() => {});
		let failed = false;
		const proc: WorkerProc = {
			child,
			ready,
			isReady: false,
			pending: new Map(),
			fail: (err, unhealthy) => {
				if (failed) return;
				failed = true;
				if (this.#proc === proc) this.#proc = undefined;
				if (unhealthy) this.#unhealthy(err);
				onFail(err);
				for (const p of proc.pending.values()) p.reject(err);
				proc.pending.clear();
			},
		};
		const timer = setTimeout(() => {
			proc.fail(new Error(`reranker worker not ready after ${this.#o.startMs ?? DEFAULT_START_MS} ms`), true);
			terminate(child);
		}, this.#o.startMs ?? DEFAULT_START_MS);
		void (async () => {
			let buf = "";
			const dec = new TextDecoder();
			try {
				for await (const chunk of child.stdout) {
					buf += dec.decode(chunk, { stream: true });
					for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) continue;
						const msg = JSON.parse(line) as { ready?: boolean; id?: number; scores?: number[]; error?: string };
						if (msg.ready) {
							clearTimeout(timer);
							proc.isReady = true;
							onReady();
						} else if (msg.id !== undefined) {
							const p = proc.pending.get(msg.id);
							proc.pending.delete(msg.id);
							if (msg.scores) p?.resolve(msg.scores);
							else p?.reject(new Error(msg.error ?? "reranker worker error"));
						}
					}
				}
			} catch {
				// unreadable output: handled as an exit below
			}
			clearTimeout(timer);
			const code = await child.exited;
			// An idle exit (0, after ready, nothing pending) is normal; anything else is a failure.
			proc.fail(new Error(`reranker worker exited (${code})`), !proc.isReady || code !== 0 || proc.pending.size > 0);
		})();
		this.#proc = proc;
		return proc;
	}

	/**
	 * Scores for `docs`. With `timeoutMs`, a call still unanswered after that
	 * long (including the worker's start) stops the worker (see the class).
	 */
	async score(query: string, docs: string[], timeoutMs?: number): Promise<number[]> {
		if (docs.length === 0) return [];
		let proc = this.#live();
		if (!proc) {
			const retryMs = this.#o.retryMs ?? DEFAULT_RETRY_MS;
			const since = this.#now() - this.#failedAt;
			if (since < retryMs) throw new Error(`reranker unavailable for ${Math.ceil((retryMs - since) / 1000)} s more: ${this.#lastError}`);
			proc = this.#start();
		}
		const p = proc;
		const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
		const timer =
			timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						p.fail(new RerankTimeout(`reranker gave no answer within ${timeoutMs} ms; its worker was stopped`), true);
						terminate(p.child);
					}, timeoutMs);
		try {
			await p.ready;
			const id = this.#next++;
			const { promise, resolve, reject } = Promise.withResolvers<number[]>();
			p.pending.set(id, { resolve, reject });
			p.child.stdin.write(`${JSON.stringify({ id, query, docs, ...(deadline === undefined ? {} : { deadline }) })}\n`);
			p.child.stdin.flush();
			return await promise;
		} finally {
			clearTimeout(timer);
		}
	}

	async close(): Promise<void> {
		const p = this.#proc;
		this.#proc = undefined;
		if (!p) return;
		p.fail(new Error("reranker closed"), false);
		p.child.stdin.end();
		terminate(p.child);
		await p.child.exited;
	}
}

/** How long a worker gets to exit after SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 500;

/** Stop a worker: SIGTERM, then SIGKILL if it is still there after TERM_GRACE_MS (it may ignore SIGTERM). */
function terminate(child: Subprocess<"pipe", "pipe", "ignore">): void {
	child.kill();
	setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}, TERM_GRACE_MS).unref();
}
