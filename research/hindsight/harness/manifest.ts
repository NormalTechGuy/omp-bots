/**
 * Run manifest (design v2 §9.1, §1.10): one private directory per run
 * (arm × dataset × split × variant) under `P/runs/<runId>/` with
 *   manifest.json   what ran: code commit and code hash, arm config hash,
 *                   data hashes, authority setup, command, resources,
 *                   timings, counts, outcome;
 *   queries.jsonl   exactly one `QueryRecord` per completed query;
 *   snapshots.json  replay snapshots (replay.ts), bound to `binding`.
 *
 * Resume (Delta 2 item 8): reopening a run id is allowed only when the arm,
 * dataset, split, variant, arm config, timeline, queries, authority setup and
 * code hash all equal the stored manifest; otherwise the writer refuses.
 * queries.jsonl is then validated (a torn last line is cut off, a duplicate
 * query id refuses) and its completed query ids are skipped by the runner,
 * so no query is recorded twice. Every number reported later cites a run id
 * from here.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendPrivate, assertPrivate, ensurePrivateDir, privatePath, repoRoot, writePrivate } from "../tools/paths";
import type { QueryRecord } from "./types";

export interface RunIdentity {
	armId: string;
	datasetId: string;
	split: string;
	variant: string;
}

export interface CodeState {
	commit: string;
	dirty: boolean;
	branch: string;
	/** sha256 over HEAD, the uncommitted diff and untracked files under src/ and research/hindsight/. */
	codeHash: string;
}

export interface RunManifest extends RunIdentity {
	runId: string;
	runDir: string;
	armConfig: Record<string, unknown>;
	armConfigSha256: string;
	resolver: boolean;
	/** "overlay+conflict", "not applicable: <reason>", or "none (no resolver)". */
	authority: string;
	code: CodeState;
	data: { timelineSha256: string; queriesSha256: string; items: number; removals: number; queries: number };
	/** sha256 of everything that determines arm state and results; snapshots are bound to it. */
	binding: string;
	command: string[];
	host: { bun: string; nproc: number; memTotalBytes: number; platform: string; pid: number };
	startedAt: string;
	/** Times this run id was reopened and continued. */
	resumes: { at: string; completedQueries: number; tornLineCut: boolean }[];
	finishedAt?: string;
	status: "running" | "ok" | "failed";
	error?: string;
	counts: { queries: number; errors: number; events: number; deduplicated: number; restores: number };
	timings: { ingestMs: number; settleMs: number; queryMs: number };
}

/** sha256 of canonical JSON (object keys sorted, recursively). */
export function sha256Json(v: unknown): string {
	return new Bun.CryptoHasher("sha256").update(canonicalJson(v)).digest("hex");
}

export function canonicalJson(v: unknown): string {
	return JSON.stringify(v, (_k, x: unknown) =>
		x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
	);
}

/** Code identity of the checkout: commit, dirty flag and a hash that changes with any code edit under src/ or research/hindsight/. */
export function codeState(): CodeState {
	const root = repoRoot();
	const run = (args: string[]) => spawnSync("git", ["-C", root, ...args], { maxBuffer: 1 << 30 }).stdout ?? Buffer.alloc(0);
	const commit = run(["rev-parse", "HEAD"]).toString().trim();
	const h = new Bun.CryptoHasher("sha256").update(`${commit}\n`);
	h.update(run(["diff", "HEAD", "--binary", "--", "src", "research/hindsight"]));
	const untracked = run(["ls-files", "--others", "--exclude-standard", "-z", "--", "src", "research/hindsight"]).toString().split("\0").filter(Boolean).sort();
	for (const f of untracked) {
		h.update(`\0${f}\0`);
		try {
			h.update(fs.readFileSync(path.join(root, f)));
		} catch {
			h.update("<unreadable>");
		}
	}
	return {
		commit,
		dirty: run(["status", "--porcelain", "--untracked-files=no"]).toString().trim() !== "",
		branch: run(["rev-parse", "--abbrev-ref", "HEAD"]).toString().trim(),
		codeHash: h.digest("hex"),
	};
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_");

export interface RunInit {
	armConfig: Record<string, unknown>;
	resolver: boolean;
	authority: string;
	data: RunManifest["data"];
	runsDir?: string;
	/** Reopen (resume) this run id; a new id is generated when absent. */
	runId?: string;
	/** Code state override (tests). */
	code?: CodeState;
}

export class RunWriter {
	readonly manifest: RunManifest;
	/** Query ids already recorded (on resume: those found in queries.jsonl). */
	readonly completed: Set<string>;
	readonly #file: string;
	readonly #queries: string;

	constructor(id: RunIdentity, init: RunInit) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
		const runId = init.runId ?? `${slug(id.armId)}.${slug(id.datasetId)}.${slug(id.split)}.${slug(id.variant)}.${stamp}.${crypto.randomUUID().slice(0, 8)}`;
		const runsDir = init.runsDir ?? privatePath("runs");
		const runDir = ensurePrivateDir(path.join(runsDir, runId));
		this.#file = path.join(runDir, "manifest.json");
		this.#queries = path.join(runDir, "queries.jsonl");
		const code = init.code ?? codeState();
		const armConfigSha256 = sha256Json(init.armConfig);
		const binding = sha256Json({ ...id, armConfigSha256, resolver: init.resolver, authority: init.authority, timeline: init.data.timelineSha256, queries: init.data.queriesSha256, code: code.codeHash });
		const fresh: RunManifest = {
			...id,
			runId,
			runDir,
			armConfig: init.armConfig,
			armConfigSha256,
			resolver: init.resolver,
			authority: init.authority,
			code,
			data: init.data,
			binding,
			command: process.argv,
			host: { bun: Bun.version, nproc: os.cpus().length, memTotalBytes: os.totalmem(), platform: `${os.platform()} ${os.release()}`, pid: process.pid },
			startedAt: new Date().toISOString(),
			resumes: [],
			status: "running",
			counts: { queries: 0, errors: 0, events: 0, deduplicated: 0, restores: 0 },
			timings: { ingestMs: 0, settleMs: 0, queryMs: 0 },
		};
		if (!fs.existsSync(this.#file)) {
			if (fs.existsSync(this.#queries) || fs.existsSync(path.join(runDir, "snapshots.json"))) throw new Error(`run dir ${runDir} has results or snapshots but no manifest; refusing`);
			this.manifest = fresh;
			this.completed = new Set();
			this.save();
			return;
		}
		const old = JSON.parse(fs.readFileSync(this.#file, "utf8")) as RunManifest;
		if (old.binding !== binding) {
			const why: string[] = (["armId", "datasetId", "split", "variant", "armConfigSha256", "resolver", "authority"] as const).filter(k => old[k] !== fresh[k]);
			if (old.data?.timelineSha256 !== fresh.data.timelineSha256) why.push("timeline");
			if (old.data?.queriesSha256 !== fresh.data.queriesSha256) why.push("queries");
			if (old.code?.codeHash !== code.codeHash) why.push("code");
			throw new Error(`run ${runId} exists with other inputs (${why.join(", ") || "binding"}); refusing to resume`);
		}
		const { records, tornLineCut } = loadQueryFile(this.#queries, true);
		this.completed = new Set(records.map(r => r.queryId));
		this.manifest = {
			...old,
			status: "running",
			command: process.argv,
			resumes: [...(old.resumes ?? []), { at: new Date().toISOString(), completedQueries: records.length, tornLineCut }],
			counts: { ...old.counts, queries: records.length, errors: records.filter(r => r.error).length },
		};
		delete this.manifest.finishedAt;
		delete this.manifest.error;
		this.save();
	}

	save(): void {
		writePrivate(this.#file, `${JSON.stringify(this.manifest, null, 1)}\n`);
	}

	record(q: QueryRecord): void {
		if (this.completed.has(q.queryId)) throw new Error(`query ${q.queryId} is already recorded in ${this.manifest.runId}`);
		appendPrivate(this.#queries, `${JSON.stringify(q)}\n`);
		this.completed.add(q.queryId);
		this.manifest.counts.queries++;
		if (q.error) this.manifest.counts.errors++;
	}

	finish(status: "ok" | "failed", error?: string): void {
		this.manifest.status = status;
		this.manifest.finishedAt = new Date().toISOString();
		if (error) this.manifest.error = error;
		this.save();
	}
}

/**
 * Records of a queries.jsonl; a torn last line (a crash during append) is
 * ignored, and cut from the file with `repair`; a malformed inner line or a
 * duplicate query id throws.
 */
function loadQueryFile(file: string, repair = false): { records: QueryRecord[]; tornLineCut: boolean } {
	if (!fs.existsSync(file)) return { records: [], tornLineCut: false };
	const raw = fs.readFileSync(assertPrivate(file), "utf8");
	let tornLineCut = false;
	let body = raw;
	if (raw.length && !raw.endsWith("\n")) {
		body = raw.slice(0, raw.lastIndexOf("\n") + 1);
		if (repair) writePrivate(file, body);
		tornLineCut = true;
	}
	const records: QueryRecord[] = [];
	const seen = new Set<string>();
	for (const [n, line] of body.split("\n").entries()) {
		if (!line) continue;
		let r: QueryRecord;
		try {
			r = JSON.parse(line) as QueryRecord;
		} catch {
			throw new Error(`${file}:${n + 1}: malformed record`);
		}
		if (seen.has(r.queryId)) throw new Error(`${file}: query ${r.queryId} recorded twice`);
		seen.add(r.queryId);
		records.push(r);
	}
	return { records, tornLineCut };
}

/** Query records of a run (validated: one per query id). */
export function readQueries(runDir: string): QueryRecord[] {
	return loadQueryFile(path.join(runDir, "queries.jsonl")).records;
}
