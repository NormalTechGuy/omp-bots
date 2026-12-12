/**
 * A disk cache in front of an embedder: identical (model, role, text) always
 * returns the identical vector, so two indexes built with it (C11: production
 * on frozen files vs the harness on items) share byte-identical vectors and
 * every text is embedded once across runs. The cache lives under P.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Embedder } from "../../../src/core/types";
import * as path from "node:path";
import { assertPrivate, ensurePrivateDir } from "../tools/paths";

export class CachedEmbedder implements Embedder {
	readonly model: string;
	readonly #inner: Embedder;
	readonly #db: Database;
	hits = 0;
	misses = 0;

	constructor(inner: Embedder, dbPath: string) {
		this.model = inner.model;
		this.#inner = inner;
		const real = assertPrivate(dbPath);
		ensurePrivateDir(path.dirname(real));
		this.#db = new Database(real);
		this.#db.run("CREATE TABLE IF NOT EXISTS vec (key TEXT PRIMARY KEY, v BLOB NOT NULL)");
	}

	async embed(texts: string[], role: "query" | "document"): Promise<Float32Array[] | null> {
		const keys = texts.map(t => createHash("sha256").update(`${this.model}\0${role}\0${t}`).digest("hex"));
		const get = this.#db.query<{ v: Uint8Array }, [string]>("SELECT v FROM vec WHERE key = ?");
		const out: (Float32Array | undefined)[] = keys.map(k => {
			const row = get.get(k);
			return row ? new Float32Array(new Uint8Array(row.v).buffer) : undefined;
		});
		const missing = out.flatMap((v, i) => (v ? [] : [i]));
		this.hits += texts.length - missing.length;
		if (missing.length) {
			const got = await this.#inner.embed(
				missing.map(i => texts[i] as string),
				role,
			);
			if (!got || got.length !== missing.length) return null;
			this.misses += missing.length;
			const put = this.#db.query("INSERT OR REPLACE INTO vec (key, v) VALUES (?, ?)");
			this.#db.transaction(() => {
				missing.forEach((i, j) => {
					const v = got[j] as Float32Array;
					out[i] = v;
					put.run(keys[i] as string, new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
				});
			})();
		}
		return out as Float32Array[];
	}

	async close(): Promise<void> {
		this.#db.close();
		await this.#inner.close();
	}
}
