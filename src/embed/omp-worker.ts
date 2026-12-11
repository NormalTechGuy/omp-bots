/**
 * Embeddings from omp's own local embedding worker: `omp
 * __omp_worker_mnemopi_embed` runs fastembed/onnxruntime in a child process
 * and speaks LF-delimited JSON on stdin/stdout. The worker is started on the
 * first request, stopped when idle, and never restarted for a while after
 * it failed, so callers simply get `null` and fall back to keyword search.
 */

import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import type { Embedder } from "../core/types";

/** Hidden omp subcommand that boots the embedding worker. */
export const WORKER_ARG = "__omp_worker_mnemopi_embed";
/** BGE v1.5 instruction for queries (documents are embedded as they are). */
export const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
/** Characters of each text sent to the model (BGE reads ~512 tokens). */
const MAX_TEXT_CHARS = 2000;
const BATCH = 32;
/**
 * Document batch size while a conversation is active (a query in the last
 * ACTIVE_MS): the worker embeds one batch at a time, so a query waits for at
 * most one batch in flight (measured with fast-bge-base-en-v1.5 on a busy
 * CPU host: 8 texts ~3.2 s, 32 texts ~10 s).
 */
const SMALL_BATCH = 8;
const ACTIVE_MS = 10 * 60_000;
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_INIT_TIMEOUT_MS = 180_000;
/** Longest wait for one batch before the worker counts as wedged (omp's daemon uses the same bound). */
const DEFAULT_EMBED_TIMEOUT_MS = 120_000;
/** No worker is started for this long after one failed to start, timed out or died. */
const RETRY_AFTER_MS = 10 * 60_000;

/** Starts the worker with piped stdin and stdout; injectable so tests can run a fake worker. */
export type SpawnFn = (command: string, args: string[]) => ChildProcess;

type Reply =
	| { type: "ready" }
	| { type: "vectors"; vectors: unknown }
	| { type: "error"; error: string }
	| { type: "timeout" }
	| { type: "gone" };

interface Worker {
	proc: ChildProcess;
	pending: Map<string, (reply: Reply) => void>;
	ready: Promise<boolean>;
	stopping: boolean;
}

/** One embed call waiting for the worker; its texts go out in batches. */
interface Job {
	worker: Worker;
	role: "query" | "document";
	/** Prefixed and truncated texts. */
	texts: string[];
	vectors: Float32Array[];
	resolve: (vectors: Float32Array[] | null) => void;
}

export interface OmpWorkerEmbedderOptions {
	/** fastembed model id, e.g. "fast-bge-base-en-v1.5". */
	model: string;
	/** omp executable (default "omp" on PATH). */
	ompBin?: string;
	/** Stop the worker after this long without requests (default 10 min). */
	idleMs?: number;
	/** Longest wait for the model to load (default 180 s). */
	initTimeoutMs?: number;
	/** Longest wait for one batch of vectors (default 120 s). */
	embedTimeoutMs?: number;
	spawn?: SpawnFn;
	/** Clock for the retry back-off (default Date.now). */
	now?: () => number;
}

function defaultSpawn(command: string, args: string[]): ChildProcess {
	return nodeSpawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
}

/** Vectors as Float32Arrays when `raw` is `count` equal-length non-empty numeric rows, else undefined. */
function toVectors(raw: unknown, count: number): Float32Array[] | undefined {
	if (!Array.isArray(raw) || raw.length !== count) return undefined;
	const out: Float32Array[] = [];
	for (const row of raw) {
		if (!Array.isArray(row) || row.length === 0 || row.length !== (out[0]?.length ?? row.length)) return undefined;
		if (!row.every(x => typeof x === "number" && Number.isFinite(x))) return undefined;
		out.push(Float32Array.from(row));
	}
	return out;
}

/**
 * `Embedder` over omp's local embedding worker. Texts are truncated to 2000
 * characters; query texts get the BGE v1.5 instruction prefix. Requests go
 * to the worker one batch at a time, queries ahead of queued document
 * batches; documents go in batches of 32, or 8 while a conversation is
 * active (a query in the last 10 minutes), so a query waits for at most one
 * small batch. `embed` returns null when the worker cannot start, times
 * out, dies or reports an error; after a failed start, a timeout or a crash
 * no new worker is started for 10 minutes. The worker is stopped after
 * `idleMs` without requests and by `close()`.
 */
export class OmpWorkerEmbedder implements Embedder {
	readonly model: string;
	readonly #bin: string;
	readonly #idleMs: number;
	readonly #initTimeoutMs: number;
	readonly #embedTimeoutMs: number;
	readonly #spawn: SpawnFn;
	readonly #now: () => number;
	#worker: Worker | undefined;
	#retryAt = 0;
	#active = 0;
	#nextId = 0;
	readonly #jobs: Job[] = [];
	#pumping = false;
	#lastQueryAt = Number.NEGATIVE_INFINITY;
	#idleTimer: Timer | undefined;
	#closed = false;

	constructor(opts: OmpWorkerEmbedderOptions) {
		this.model = opts.model;
		this.#bin = opts.ompBin ?? "omp";
		this.#idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
		this.#initTimeoutMs = opts.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
		this.#embedTimeoutMs = opts.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
		this.#spawn = opts.spawn ?? defaultSpawn;
		this.#now = opts.now ?? Date.now;
	}

	async embed(texts: string[], role: "query" | "document"): Promise<Float32Array[] | null> {
		if (texts.length === 0) return [];
		if (this.#closed) return null;
		this.#active++;
		clearTimeout(this.#idleTimer);
		try {
			const worker = await this.#ready();
			if (!worker) return null;
			if (role === "query") this.#lastQueryAt = this.#now();
			const prefix = role === "query" ? QUERY_PREFIX : "";
			const { promise, resolve } = Promise.withResolvers<Float32Array[] | null>();
			this.#jobs.push({ worker, role, texts: texts.map(t => prefix + t.slice(0, MAX_TEXT_CHARS)), vectors: [], resolve });
			void this.#pump();
			return await promise;
		} finally {
			this.#active--;
			this.#armIdle();
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#idleTimer);
		if (this.#worker) this.#stop(this.#worker);
	}

	/** The running worker once its model is loaded; starts one if allowed. Null on failure or during back-off. */
	async #ready(): Promise<Worker | null> {
		const existing = this.#worker;
		if (existing) return (await existing.ready) ? existing : null;
		if (this.#now() < this.#retryAt) return null;
		let proc: ChildProcess;
		try {
			proc = this.#spawn(this.#bin, [WORKER_ARG]);
		} catch {
			this.#retryAt = this.#now() + RETRY_AFTER_MS;
			return null;
		}
		const { stdin, stdout } = proc;
		if (!stdin || !stdout) {
			proc.kill("SIGKILL");
			this.#retryAt = this.#now() + RETRY_AFTER_MS;
			return null;
		}
		const { promise: ready, resolve: setReady } = Promise.withResolvers<boolean>();
		const worker: Worker = { proc, pending: new Map(), ready, stopping: false };
		this.#worker = worker;
		// Writes after the worker died fail with EPIPE; the exit handler settles everything.
		stdin.on("error", () => {});
		let buffered = "";
		stdout.setEncoding("utf8");
		stdout.on("data", (chunk: string) => {
			buffered += chunk;
			for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
				this.#onLine(worker, buffered.slice(0, nl));
				buffered = buffered.slice(nl + 1);
			}
		});
		proc.on("error", () => this.#onExit(worker));
		proc.on("exit", () => this.#onExit(worker));
		const reply = await this.#request(worker, { type: "init", model: this.model }, this.#initTimeoutMs);
		if (reply.type !== "ready") this.#fail(worker);
		setReady(reply.type === "ready");
		return reply.type === "ready" ? worker : null;
	}

	/** Send queued batches one at a time, queries first, until no job is left. */
	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			for (;;) {
				const job = this.#jobs.find(j => j.role === "query") ?? this.#jobs[0];
				if (!job) return;
				const size = job.role === "document" && this.#now() - this.#lastQueryAt < ACTIVE_MS ? SMALL_BATCH : BATCH;
				const batch = job.texts.slice(job.vectors.length, job.vectors.length + size);
				const reply = await this.#request(job.worker, { type: "embed", model: this.model, texts: batch }, this.#embedTimeoutMs);
				if (reply.type === "timeout") this.#fail(job.worker);
				const vectors = reply.type === "vectors" ? toVectors(reply.vectors, batch.length) : undefined;
				if (vectors) job.vectors.push(...vectors);
				if (!vectors || job.vectors.length === job.texts.length) {
					this.#jobs.splice(this.#jobs.indexOf(job), 1);
					job.resolve(vectors ? job.vectors : null);
				}
			}
		} finally {
			this.#pumping = false;
		}
	}

	#request(worker: Worker, body: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
		if (worker.stopping) return Promise.resolve({ type: "gone" });
		const id = String(++this.#nextId);
		const { promise, resolve } = Promise.withResolvers<Reply>();
		const timer = setTimeout(() => {
			worker.pending.delete(id);
			resolve({ type: "timeout" });
		}, timeoutMs);
		worker.pending.set(id, reply => {
			clearTimeout(timer);
			worker.pending.delete(id);
			resolve(reply);
		});
		worker.proc.stdin?.write(`${JSON.stringify({ ...body, id })}\n`);
		return promise;
	}

	#onLine(worker: Worker, line: string): void {
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		if (!msg || typeof msg !== "object" || !("id" in msg) || typeof msg.id !== "string" || !("type" in msg)) return;
		const settle = worker.pending.get(msg.id);
		if (!settle) return;
		if (msg.type === "ready") settle({ type: "ready" });
		else if (msg.type === "vectors") settle({ type: "vectors", vectors: "vectors" in msg ? msg.vectors : undefined });
		else if (msg.type === "error") settle({ type: "error", error: "error" in msg ? String(msg.error) : "unknown error" });
	}

	/** The worker is unusable: stop it and do not start another for a while. */
	#fail(worker: Worker): void {
		this.#retryAt = this.#now() + RETRY_AFTER_MS;
		this.#stop(worker);
	}

	#stop(worker: Worker): void {
		worker.stopping = true;
		this.#settleAll(worker);
		worker.proc.stdin?.end();
		worker.proc.kill("SIGKILL");
	}

	#onExit(worker: Worker): void {
		if (!worker.stopping) this.#retryAt = this.#now() + RETRY_AFTER_MS;
		worker.stopping = true;
		this.#settleAll(worker);
	}

	#settleAll(worker: Worker): void {
		if (this.#worker === worker) this.#worker = undefined;
		for (const settle of [...worker.pending.values()]) settle({ type: "gone" });
	}

	#armIdle(): void {
		clearTimeout(this.#idleTimer);
		if (this.#active > 0 || !this.#worker || this.#closed) return;
		const worker = this.#worker;
		this.#idleTimer = setTimeout(() => {
			if (this.#active === 0 && this.#worker === worker) this.#stop(worker);
		}, this.#idleMs);
		this.#idleTimer.unref();
	}
}
