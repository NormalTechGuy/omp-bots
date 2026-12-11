/**
 * Import memories from an omp mnemopi database into an agent's library as
 * candidate memory notes, for the owner to confirm or drop.
 *
 *   bun scripts/import-mnemopi.ts --db <mnemopi.db> --library <root> --agent-folder <Folder> [--project <id>] [--dry-run]
 *
 * Reads `working_memory` and `memoria_facts` (when present) read-only. Skips
 * empty texts, duplicates (whitespace and case ignored), texts already stored
 * as a memory statement and rows imported before. With --dry-run nothing is
 * written.
 */

import { Database } from "bun:sqlite";
import { expandHome } from "../src/core/config";
import type { MemoryKind } from "../src/core/types";
import { Library } from "../src/library/notes";
import { MemoryStore } from "../src/memory/store";

export interface ImportOptions {
	db: string;
	library: string;
	agentFolder: string;
	/** Scope rows without their own project scope as `project:<id>` instead of `all`. */
	project?: string;
	dryRun?: boolean;
	now?: () => Date;
}

export interface ImportItem {
	statement: string;
	kind: MemoryKind;
	scope: string;
	source: string;
	/** Library-relative path of the written note (not set in a dry run). */
	path?: string;
}

export interface ImportSummary {
	/** Rows read from the database. */
	read: number;
	/** Notes written, or that would be written in a dry run. */
	items: ImportItem[];
	skippedEmpty: number;
	skippedDuplicate: number;
	/** Already a memory statement in the library, or a row imported before. */
	skippedExisting: number;
	tables: string[];
}

interface SourceRow {
	table: string;
	id: string;
	text: string;
	scope: string | null;
}

/** Leading labels the PM used in mnemopi, and the memory kind each means. */
const LABELS: [RegExp, MemoryKind][] = [
	[/^APPROVED DECISION\b/, "decision"],
	[/^PARKED IDEA\b/, "episode"],
	[/^PREFERENCE\b/, "preference"],
	[/^LESSON\b/, "lesson"],
	[/^DECISION\b/, "decision"],
	[/^CONSTRAINT\b/, "decision"],
	[/^REJECTED\b/, "rejected"],
];

/** Kind from a leading upper-case label (`PREFERENCE: ...`), and the text without it; else `context`. */
export function guessKind(text: string): { kind: MemoryKind; statement: string } {
	const t = text.trim();
	for (const [re, kind] of LABELS) {
		const m = re.exec(t);
		if (m) return { kind, statement: t.slice(m[0].length).replace(/^[\s:.\-–—]+/, "").trim() };
	}
	return { kind: "context", statement: t };
}

function normalized(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function columnsOf(db: Database, table: string): Set<string> {
	const rows = db.query(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
	return new Set(rows.map((r) => r.name));
}

function readRows(db: Database): { rows: SourceRow[]; tables: string[] } {
	const present = new Set(
		(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
	);
	const rows: SourceRow[] = [];
	const tables: string[] = [];
	if (present.has("working_memory")) {
		tables.push("working_memory");
		const cols = columnsOf(db, "working_memory");
		const time = cols.has("created_at") ? "created_at" : cols.has("timestamp") ? "timestamp" : "NULL";
		const scope = cols.has("scope") ? "scope" : "NULL";
		const live = cols.has("superseded_by") ? "WHERE superseded_by IS NULL" : "";
		const sql = `SELECT id, content, ${scope} AS scope FROM working_memory ${live} ORDER BY ${time}, id`;
		for (const r of db.query(sql).all() as { id: unknown; content: unknown; scope: unknown }[]) {
			rows.push({
				table: "working_memory",
				id: String(r.id),
				text: typeof r.content === "string" ? r.content : "",
				scope: typeof r.scope === "string" ? r.scope : null,
			});
		}
	}
	if (present.has("memoria_facts")) {
		tables.push("memoria_facts");
		const sql = "SELECT id, key, value FROM memoria_facts ORDER BY timestamp, id";
		for (const r of db.query(sql).all() as { id: unknown; key: unknown; value: unknown }[]) {
			const key = typeof r.key === "string" ? r.key.trim() : "";
			const value = typeof r.value === "string" ? r.value.trim() : "";
			const text = key === "" || value === "" || value.toLowerCase().includes(key.toLowerCase()) ? value : `${key}: ${value}`;
			rows.push({ table: "memoria_facts", id: String(r.id), text, scope: null });
		}
	}
	return { rows, tables };
}

/**
 * Import mnemopi rows as candidate memories (basis `observed`), with source
 * `mnemopi:<table>/<id>`. Scope: the row's own `project:<id>` scope, else
 * `project:<opts.project>` when given, else `all`. Writes nothing when
 * `dryRun` is set.
 */
export function importMnemopi(opts: ImportOptions): ImportSummary {
	const db = new Database(opts.db, { readonly: true });
	let source: { rows: SourceRow[]; tables: string[] };
	try {
		source = readRows(db);
	} finally {
		db.close();
	}
	const lib = new Library({ root: opts.library });
	const store = new MemoryStore(lib, { agentFolder: opts.agentFolder, now: opts.now });
	const existing = store.list();
	const seen = new Set(existing.map((m) => normalized(m.statement)));
	const importedSources = new Set(existing.flatMap((m) => m.fm.sources ?? []).filter((s) => s.startsWith("mnemopi:")));

	const summary: ImportSummary = { read: source.rows.length, items: [], skippedEmpty: 0, skippedDuplicate: 0, skippedExisting: 0, tables: source.tables };
	const planned: ImportItem[] = [];
	const batchSeen = new Set<string>();
	for (const row of source.rows) {
		const ref = `mnemopi:${row.table}/${row.id}`;
		const { kind, statement } = guessKind(row.text);
		const key = normalized(statement);
		if (key === "") {
			summary.skippedEmpty++;
			continue;
		}
		if (seen.has(key) || importedSources.has(ref)) {
			summary.skippedExisting++;
			continue;
		}
		if (batchSeen.has(key)) {
			summary.skippedDuplicate++;
			continue;
		}
		batchSeen.add(key);
		const scope = row.scope?.startsWith("project:") ? row.scope : opts.project ? `project:${opts.project}` : "all";
		planned.push({ statement, kind, scope, source: ref });
	}
	if (opts.dryRun) {
		summary.items = planned;
		return summary;
	}
	lib.batch(() => {
		for (const item of planned) {
			const note = store.remember({ statement: item.statement, kind: item.kind, scope: item.scope, basis: "observed", sources: [item.source] });
			summary.items.push({ ...item, path: note.path });
		}
	});
	return summary;
}

function parseArgs(argv: string[]): ImportOptions {
	const usage = "usage: bun scripts/import-mnemopi.ts --db <mnemopi.db> --library <root> --agent-folder <Folder> [--project <id>] [--dry-run]";
	const values: Record<string, string> = {};
	let dryRun = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		const name = arg.replace(/^--/, "");
		const value = argv[i + 1];
		if (!["db", "library", "agent-folder", "project"].includes(name) || arg === name || value === undefined) {
			throw new Error(`unexpected argument ${JSON.stringify(arg)}\n${usage}`);
		}
		values[name] = value;
		i++;
	}
	const { db, library } = values;
	const agentFolder = values["agent-folder"];
	if (!db || !library || !agentFolder) throw new Error(usage);
	const opts: ImportOptions = { db: expandHome(db), library: expandHome(library), agentFolder, dryRun };
	if (values.project) opts.project = values.project;
	return opts;
}

function printSummary(s: ImportSummary, dryRun: boolean): void {
	const byKind = new Map<string, number>();
	for (const item of s.items) byKind.set(item.kind, (byKind.get(item.kind) ?? 0) + 1);
	const kinds = [...byKind].map(([k, n]) => `${k} ${n}`).join(", ") || "none";
	console.log(`tables: ${s.tables.join(", ") || "none found"}`);
	console.log(`rows read: ${s.read}`);
	console.log(`${dryRun ? "would import" : "imported"}: ${s.items.length} (${kinds})`);
	console.log(`skipped: ${s.skippedEmpty} empty, ${s.skippedDuplicate} duplicate, ${s.skippedExisting} already in the library`);
	if (dryRun) {
		for (const item of s.items) {
			const text = item.statement.replace(/\s+/g, " ");
			console.log(`  [${item.kind} · ${item.scope}] ${text.length > 100 ? `${text.slice(0, 99)}…` : text}  (${item.source})`);
		}
	} else if (s.items.length > 0) {
		console.log("New notes are candidates: confirm or drop them in the library (Memory.base, 'Waiting for your OK').");
	}
}

if (import.meta.main) {
	try {
		const opts = parseArgs(process.argv.slice(2));
		printSummary(importMnemopi(opts), opts.dryRun === true);
	} catch (err) {
		console.error((err as Error).message);
		process.exit(1);
	}
}
