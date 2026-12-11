import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guessKind, importMnemopi } from "../../scripts/import-mnemopi";
import { Library } from "../../src/library/notes";
import { MemoryStore } from "../../src/memory/store";

let dir: string;
let dbPath: string;
let root: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-import-"));
	dbPath = path.join(dir, "mnemopi.db");
	root = path.join(dir, "library");
	fs.mkdirSync(root);
	const db = new Database(dbPath);
	db.run("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, scope TEXT, created_at TEXT, memory_type TEXT)");
	db.run("CREATE TABLE memoria_facts (id INTEGER PRIMARY KEY, key TEXT, value TEXT, fact_type TEXT, timestamp TEXT)");
	const wm = db.prepare("INSERT INTO working_memory (id, content, scope, created_at, memory_type) VALUES (?, ?, ?, ?, ?)");
	wm.run("w1", "PREFERENCE: Owner wants short replies.", "global", "2026-12-01", "fact");
	wm.run("w2", "DECISION - Reviews go to another model family.", "project:acme-api", "2026-12-02", "fact");
	wm.run("w3", "owner wants   SHORT replies.", "global", "2026-12-03", "fact");
	wm.run("w4", "   ", "global", "2026-12-04", "fact");
	wm.run("w5", "PARKED IDEA: a phone widget.", "global", "2026-12-05", "fact");
	const mf = db.prepare("INSERT INTO memoria_facts (id, key, value, fact_type, timestamp) VALUES (?, ?, ?, ?, ?)");
	mf.run(1, "deploy target", "staging runs on the small host", "fact", "2026-12-06");
	mf.run(2, "LESSON", "Check the pipeline before merging.", "fact", "2026-12-07");
	mf.run(3, "", "Reviews go to another model family.", "fact", "2026-12-08");
	db.close();
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date("2026-12-11T12:00:00Z");

test("dry run plans the import and writes nothing", () => {
	const summary = importMnemopi({ db: dbPath, library: root, agentFolder: "PM", dryRun: true, now });
	expect(summary.read).toBe(8);
	expect(summary.skippedEmpty).toBe(1);
	expect(summary.skippedDuplicate).toBe(2);
	expect(summary.items.map((i) => [i.kind, i.statement, i.scope, i.source])).toEqual([
		["preference", "Owner wants short replies.", "all", "mnemopi:working_memory/w1"],
		["decision", "Reviews go to another model family.", "project:acme-api", "mnemopi:working_memory/w2"],
		["episode", "a phone widget.", "all", "mnemopi:working_memory/w5"],
		["context", "deploy target: staging runs on the small host", "all", "mnemopi:memoria_facts/1"],
		["lesson", "Check the pipeline before merging.", "all", "mnemopi:memoria_facts/2"],
	]);
	expect(fs.readdirSync(root)).toEqual([]);
});

test("writes candidate notes, applies --project, and skips what is already there on a re-run", () => {
	const lib = new Library({ root });
	const store = new MemoryStore(lib, { agentFolder: "PM" });
	store.remember({ statement: "Deploy target:  staging runs on the small host", kind: "context", scope: "all", basis: "owner-explicit" });

	const first = importMnemopi({ db: dbPath, library: root, agentFolder: "PM", project: "beta-web", now });
	expect(first.items).toHaveLength(4);
	expect(first.skippedExisting).toBe(1);
	const imported = store.list({ states: ["candidate"] });
	expect(imported).toHaveLength(4);
	for (const note of imported) {
		expect(note.fm.basis).toBe("observed");
		expect(note.ownerEdited).toBe(false);
		expect(note.fm.sources?.[0]).toMatch(/^mnemopi:/);
	}
	const scopes = Object.fromEntries(imported.map((n) => [n.fm.sources?.[0], n.fm.scope]));
	expect(scopes["mnemopi:working_memory/w1"]).toBe("project:beta-web");
	expect(scopes["mnemopi:working_memory/w2"]).toBe("project:acme-api");

	const again = importMnemopi({ db: dbPath, library: root, agentFolder: "PM", now });
	expect(again.items).toEqual([]);
	expect(store.list({ states: ["candidate"] })).toHaveLength(4);
});

test("guessKind reads only upper-case labels", () => {
	expect(guessKind("APPROVED DECISION: ship it")).toEqual({ kind: "decision", statement: "ship it" });
	expect(guessKind("CONSTRAINT: no cloud")).toEqual({ kind: "decision", statement: "no cloud" });
	expect(guessKind("REJECTED: a second stack")).toEqual({ kind: "rejected", statement: "a second stack" });
	expect(guessKind("Rejected the plan quietly")).toEqual({ kind: "context", statement: "Rejected the plan quietly" });
});
