/**
 * D1 vector cache (design v2 §4.1 "Embeddings", §3.4 item 5).
 *
 * Vectors for every D1 embedder input are computed once by
 * `lme.embed-cache.py` (encoder chosen by the parity check, lme.parity.py)
 * and stored in P/d1-lme/vectors/cache.sqlite keyed by
 * sha256(exact model input): production's embedder input after omp-worker's
 * own query prefix and 2,000-character cut. `CachedEmbedder` serves them to
 * production's BrainIndex through the `Embedder` interface, so A/B arms run
 * the unchanged search code without the omp worker.
 *
 *   bun research/hindsight/datasets/lme.embed-cache.ts inputs
 *     writes P/d1-lme/vectors/inputs.jsonl: every distinct model input of the
 *     D1 session units (trim(text), production's contentText) and queries.
 *
 * A miss returns null (production then searches without vectors) and is
 * counted; D1 runs must call `assertComplete()` after each query.
 */

import { Database, type Statement } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import type { Embedder } from "../../../src/core/types";
import { QUERY_PREFIX } from "../../../src/embed/omp-worker";
import { assertPrivate, writePrivate } from "../tools/paths";
import { ARM, type D1Item, type D1Query, D1, sha256 } from "./lme.common";

export const CACHE_DB = `${D1}/vectors/cache.sqlite`;
export const INPUTS = `${D1}/vectors/inputs.jsonl`;
/** omp-worker's MAX_TEXT_CHARS (src/embed/omp-worker.ts; not exported there). */
const WORKER_MAX_CHARS = 2000;

/** The exact text omp's worker hands the model for `text` in `role`. */
export function modelInput(text: string, role: "query" | "document"): string {
	return (role === "query" ? QUERY_PREFIX : "") + text.slice(0, WORKER_MAX_CHARS);
}

export class CachedEmbedder implements Embedder {
	readonly model: string;
	readonly stats = { hits: 0, misses: 0 };
	readonly missed: string[] = [];
	readonly #db: Database;
	readonly #get: Statement<{ vec: Uint8Array }, [string]>;

	constructor(dbPath = CACHE_DB) {
		this.#db = new Database(assertPrivate(dbPath), { readonly: true });
		const meta = this.#db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?");
		this.model = `${meta.get("model")?.value ?? "unknown"}@${meta.get("encoder")?.value ?? "unknown"}`;
		this.#get = this.#db.query<{ vec: Uint8Array }, [string]>("SELECT vec FROM vectors WHERE key = ?");
	}

	async embed(texts: string[], role: "query" | "document"): Promise<Float32Array[] | null> {
		const out: Float32Array[] = [];
		for (const t of texts) {
			const key = sha256(modelInput(t, role));
			const row = this.#get.get(key);
			if (!row) {
				this.stats.misses++;
				if (this.missed.length < 20) this.missed.push(`${role}:${key}`);
				continue;
			}
			this.stats.hits++;
			out.push(new Float32Array(row.vec.buffer.slice(row.vec.byteOffset, row.vec.byteOffset + row.vec.byteLength)));
		}
		return out.length === texts.length ? out : null;
	}

	/** Throws when any text was not in the cache (D1 runs must have none). */
	assertComplete(): void {
		if (this.stats.misses > 0) throw new Error(`D1 vector cache: ${this.stats.misses} misses (${this.missed.join(", ")})`);
	}

	async close(): Promise<void> {
		this.#db.close();
	}
}

if (import.meta.main) {
	if (process.argv[2] !== "inputs") throw new Error("usage: lme.embed-cache.ts inputs");
	const seen = new Set<string>();
	const lines: string[] = [];
	let docUnits = 0;
	let emptyUnits = 0;
	const add = (text: string, role: "query" | "document"): void => {
		const input = modelInput(text, role);
		const key = sha256(input);
		if (seen.has(key)) return;
		seen.add(key);
		lines.push(JSON.stringify({ key, role, input }));
	};
	for (const f of readdirSync(assertPrivate(`${ARM}/haystacks`)).sort()) {
		for (const l of readFileSync(assertPrivate(`${ARM}/haystacks/${f}`), "utf8").split("\n")) {
			if (!l) continue;
			// Production's session unit text: contentText() trims; empty turns are no unit.
			const text = (JSON.parse(l) as D1Item).text.trim();
			if (!text) {
				emptyUnits++;
				continue;
			}
			docUnits++;
			add(text, "document");
		}
	}
	const nDocs = lines.length;
	for (const l of readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8").split("\n")) {
		if (!l) continue;
		const q = JSON.parse(l) as D1Query;
		// Production's query text (first 2,000 characters, §3.4), raw and trimmed.
		add(q.text, "query");
		add(q.text.trim(), "query");
	}
	writePrivate(INPUTS, `${lines.join("\n")}\n`);
	console.log(JSON.stringify({ docUnits, emptyUnits, distinctDocInputs: nDocs, distinctQueryInputs: lines.length - nDocs }));
}
