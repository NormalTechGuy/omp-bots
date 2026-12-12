/**
 * Run manifest (design v2 §9.1, §1.10): one private directory per run
 * (arm × dataset × split × variant) under `P/runs/<runId>/` with
 *   manifest.json   what ran: code commit, arm config hash, data hashes,
 *                   command, resources, timings, counts, outcome;
 *   queries.jsonl   one `QueryRecord` per query (exact bundle, rendered keys);
 *   snapshots.json  replay snapshots (replay.ts).
 * Every number reported later cites a run id from here.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendPrivate, ensurePrivateDir, privatePath, repoRoot, writePrivate } from "../tools/paths";
import type { QueryRecord } from "./types";

export interface RunIdentity {
	armId: string;
	datasetId: string;
	split: string;
	variant: string;
}

export interface RunManifest extends RunIdentity {
	runId: string;
	runDir: string;
	armConfig: Record<string, unknown>;
	armConfigSha256: string;
	resolver: boolean;
	code: { commit: string; dirty: boolean; branch: string };
	data: { timelineSha256: string; queriesSha256: string; items: number; removals: number; queries: number };
	command: string[];
	host: { bun: string; nproc: number; memTotalBytes: number; platform: string; pid: number };
	startedAt: string;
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

function gitState(): RunManifest["code"] {
	const root = repoRoot();
	const run = (args: string[]) => spawnSync("git", ["-C", root, ...args]).stdout?.toString().trim() ?? "";
	return { commit: run(["rev-parse", "HEAD"]), dirty: run(["status", "--porcelain", "--untracked-files=no"]) !== "", branch: run(["rev-parse", "--abbrev-ref", "HEAD"]) };
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_");

export class RunWriter {
	readonly manifest: RunManifest;
	readonly #file: string;
	readonly #queries: string;

	constructor(id: RunIdentity, init: { armConfig: Record<string, unknown>; resolver: boolean; data: RunManifest["data"]; runsDir?: string; runId?: string }) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
		const runId = init.runId ?? `${slug(id.armId)}.${slug(id.datasetId)}.${slug(id.split)}.${slug(id.variant)}.${stamp}.${crypto.randomUUID().slice(0, 8)}`;
		const runsDir = init.runsDir ?? privatePath("runs");
		const runDir = ensurePrivateDir(path.join(runsDir, runId));
		this.#file = path.join(runDir, "manifest.json");
		this.#queries = path.join(runDir, "queries.jsonl");
		this.manifest = {
			...id,
			runId,
			runDir,
			armConfig: init.armConfig,
			armConfigSha256: sha256Json(init.armConfig),
			resolver: init.resolver,
			code: gitState(),
			data: init.data,
			command: process.argv,
			host: { bun: Bun.version, nproc: os.cpus().length, memTotalBytes: os.totalmem(), platform: `${os.platform()} ${os.release()}`, pid: process.pid },
			startedAt: new Date().toISOString(),
			status: "running",
			counts: { queries: 0, errors: 0, events: 0, deduplicated: 0, restores: 0 },
			timings: { ingestMs: 0, settleMs: 0, queryMs: 0 },
		};
		this.save();
	}

	save(): void {
		writePrivate(this.#file, `${JSON.stringify(this.manifest, null, 1)}\n`);
	}

	record(q: QueryRecord): void {
		appendPrivate(this.#queries, `${JSON.stringify(q)}\n`);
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

/** Query records of a finished run. */
export function readQueries(runDir: string): QueryRecord[] {
	const file = path.join(runDir, "queries.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as QueryRecord);
}
