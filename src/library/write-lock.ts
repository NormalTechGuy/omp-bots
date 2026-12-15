import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

// Nested writes (e.g. a candidate inside an observation) share the outer lease.
const held = new Map<string, symbol>();

/** Serialize synchronous read/modify/write operations, never a model call. SQLite's
 * file lock is released by the OS on process death. The notes remain plain files:
 * the transaction provides exclusion, not rollback of filesystem writes. */
export function withLibraryWrite<T>(root: string, fn: (lease: symbol) => T): T {
	const dir = path.resolve(root, ".omp-bots");
	const current = held.get(dir);
	if (current) return fn(current);
	fs.mkdirSync(dir, { recursive: true });
	const db = new Database(path.join(dir, "writer.sqlite"));
	try {
		db.run("PRAGMA busy_timeout = 5000");
		db.run("BEGIN IMMEDIATE");
		const lease = Symbol();
		held.set(dir, lease);
		return fn(lease);
	} finally {
		held.delete(dir);
		db.close();
	}
}
