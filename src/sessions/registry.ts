import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSessionHeader, sessionFiles } from "../brain/adapters";
import { expandHome, homeDir, loadConfig, stateRoot } from "../core/config";
import type { Chat } from "./types";

const databases = new Map<string, Database>();
const safeProject = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function directory(agent: string): string {
	if (!/^[a-z][a-z0-9-]*$/.test(agent)) throw new Error("Invalid bot ID");
	return path.join(stateRoot(), agent);
}

function prefix(agent: string, project: string): string {
	if (project && !safeProject.test(project)) throw new Error("Invalid project ID");
	return path.join(directory(agent), project || "_general");
}

export function selectedProject(agent: string): string {
	const config = loadConfig()?.agents[agent];
	const file = path.join(directory(agent), "current-project");
	const last = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
	if (last && config && Object.hasOwn(config.projects, last)) return last;
	return config?.defaultProject ?? Object.keys(config?.projects ?? {}).sort()[0] ?? "";
}

export function idFromFile(file: string): string | undefined {
	return fs.existsSync(file) ? readSessionHeader(file)?.sessionId : undefined;
}

interface Row extends Chat { birth?: string; selected?: number }
const lookup = (db: Database, id: string) => db.query<Row, [string]>("SELECT * FROM chats WHERE id=?").get(id);
const current = (db: Database, project: string) => db.query<Row, [string]>(
	"SELECT * FROM chats WHERE project=? AND selected IS NOT NULL ORDER BY selected DESC LIMIT 1",
).get(project);

function insert(db: Database, agent: string, project: string, id: string, title: string, scope: string, file?: string, at = new Date().toISOString()) {
	prefix(agent, project);
	if (!id) throw new Error("Missing session ID");
	db.query(`INSERT INTO chats(agent,project,id,title,scope,file,startedAt,activityAt) VALUES(?,?,?,?,?,?,?,?)`)
		.run(agent, project, id, title.trim() || "New conversation", scope, file ?? null, at, at);
}

function markSelected(db: Database, id: string) {
	db.query("UPDATE chats SET selected=(SELECT coalesce(max(selected),0)+1 FROM chats) WHERE id=? AND archived=0").run(id);
}

interface PointerEntry { sessionId?: string; sessionFile?: string | null; startedAt?: string | null; endedAt?: string }
interface Pointer extends PointerEntry { history?: PointerEntry[] }

// Older launchers and extensions still write project pointers. Import their next
// atomic rename too, without ever replacing a scope, title or archive decision.
function importPointers(db: Database, agent: string) {
	for (const name of fs.readdirSync(directory(agent))) {
		if (!name.endsWith(".json")) continue;
		const key = name.slice(0, -5);
		if (key !== "_general" && !safeProject.test(key)) continue;
		const project = key === "_general" ? "" : key;
		const file = path.join(directory(agent), name);
		const stamp = fingerprint(file);
		if (db.query("SELECT 1 FROM pointers WHERE project=? AND stamp=?").get(project, stamp)) continue;
		const p = JSON.parse(fs.readFileSync(file, "utf8")) as Pointer;
		if (!p?.sessionId && !Array.isArray(p?.history)) continue;
		for (const item of [...(p.history ?? []), p]) {
			if (!item.sessionId) continue;
			const id = item.sessionId;
			if (!lookup(db, id)) {
				insert(db, agent, project, id, "", "", item.sessionFile ?? undefined, item.startedAt ?? undefined);
				if (item.endedAt) db.query("UPDATE chats SET endedAt=?,activityAt=? WHERE id=?").run(item.endedAt, item.endedAt, id);
				markSelected(db, id);
			} else if (item === p) {
				if (p.sessionFile) db.query("UPDATE chats SET file=? WHERE id=?").run(p.sessionFile, id);
				markSelected(db, id);
			}
		}
		db.query("INSERT OR REPLACE INTO pointers VALUES(?,?)").run(project, stamp);
	}
}

function fingerprint(file: string) {
	const s = fs.statSync(file, { bigint: true });
	return `${s.ino}:${s.mtimeNs}`;
}

// Only the first upgrade adopts unregistered journals. A file appearing later
// can be a private fork that hasn't reached the extension's switch hook yet.
function migrateJournals(db: Database, agent: string) {
	const config = loadConfig()?.agents[agent];
	if (!config) return;
	const dir = path.join(homeDir(), ".omp", "profiles", config.profile ?? agent, "agent", "sessions");
	const projects = Object.entries(config.projects).map(([id, p]) => ({ id, root: path.resolve(expandHome(p.path)) }))
		.sort((a, b) => b.root.length - a.root.length);
	for (const file of sessionFiles([dir])) {
		const h = readSessionHeader(file);
		if (!h?.sessionId) continue;
		if (lookup(db, h.sessionId)) {
			db.query("UPDATE chats SET file=coalesce(file,?) WHERE id=?").run(file, h.sessionId);
			continue;
		}
		const project = projects.find(p => p.root === h.cwd || h.cwd.startsWith(p.root + path.sep))?.id ?? "";
		insert(db, agent, project, h.sessionId, "", "", file, h.timestamp ?? fs.statSync(file).mtime.toISOString());
	}
}

function registry(agent: string) {
	const dir = directory(agent);
	const cached = databases.get(dir);
	if (cached) return cached;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const db = new Database(path.join(dir, "chats.sqlite"), { create: true });
	try {
		db.exec("PRAGMA busy_timeout=10000");
		db.transaction(() => {
			db.exec(`CREATE TABLE IF NOT EXISTS chats(
				id TEXT PRIMARY KEY, agent TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL,
				title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, activityAt TEXT NOT NULL,
				observedAt TEXT, summary TEXT, file TEXT, topic TEXT, startedAt TEXT, endedAt TEXT,
				selected INTEGER, ownerPid INTEGER, birth TEXT, pane TEXT);
				CREATE INDEX IF NOT EXISTS selection ON chats(project, selected);
				CREATE TABLE IF NOT EXISTS contacts(pid INTEGER PRIMARY KEY, id TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS pointers(project TEXT PRIMARY KEY, stamp TEXT NOT NULL)`);
			importPointers(db, agent);
			if (!db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version) {
				migrateJournals(db, agent);
				db.exec("PRAGMA user_version=1");
			}
		}).immediate();
	} catch (e) {
		db.close();
		throw e;
	}
	databases.set(dir, db);
	return db;
}

// The launcher's shell execs omp without a fork. The reservation thus survives
// startup without a lock hand-off gap, and moves in the same transaction as a
// native switch. A PID's kernel birth tick distinguishes reuse after a crash.
function birth(pid: number): string | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
	} catch { return undefined; }
}

function alive(row: { ownerPid?: number; birth?: string | null }): boolean {
	if (!row.ownerPid) return false;
	try { process.kill(row.ownerPid, 0); }
	catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
	const actual = birth(row.ownerPid);
	return !actual || !row.birth || actual === row.birth;
}

export function legacyLocked(agent: string, project: string): boolean {
	const lock = `${prefix(agent, project)}.lock`;
	return fs.existsSync(lock) && Bun.spawnSync(["flock", "-n", "-x", lock, "true"], { stderr: "ignore" }).exitCode !== 0;
}

function chat(row: Row, isCurrent: boolean, legacy = false): Chat {
	const { birth: _birth, selected: _selected, ownerPid, pane, ...fields } = row;
	for (const k of Object.keys(fields) as (keyof typeof fields)[]) if (fields[k] === null) delete fields[k];
	const running = alive(row);
	return { ...fields, archived: !!row.archived, current: isCurrent, running: running || legacy,
		...(running && { ownerPid, ...(pane && { pane }) }) };
}

export function sessions(agent: string): Chat[] {
	const db = registry(agent);
	db.transaction(() => importPointers(db, agent)).immediate();
	const rows = db.query<Row & { current: boolean }, []>(`SELECT *,
		selected=(SELECT max(selected) FROM chats s WHERE s.project=c.project) AS current FROM chats c ORDER BY rowid`).all();
	return rows.map(row => chat(row, !!row.current, !!row.current && legacyLocked(agent, row.project)));
}

export function peers(chat: Chat): Chat[] {
	if (chat.scope === "private") return [];
	const rows = registry(chat.agent).query<Row, [string, string]>(`SELECT agent,id,project,scope,title,archived,
		activityAt,observedAt,summary,topic,ownerPid,birth FROM chats WHERE scope=? AND archived=0 AND id<>? ORDER BY activityAt DESC`)
		.all(chat.scope, chat.id);
	for (const row of rows) {
		row.running = alive(row);
		row.archived = false;
		delete row.ownerPid;
		delete row.birth;
	}
	return rows;
}

export function scopeFor(agent: string, id: string): Pick<Chat, "scope" | "project"> | undefined {
	return registry(agent).query<Pick<Chat, "scope" | "project">, [string]>("SELECT scope,project FROM chats WHERE id=?").get(id) ?? undefined;
}

export function session(agent: string, id: string): Chat | undefined {
	const db = registry(agent);
	const row = lookup(db, id);
	return row ? chat(row, !!row.selected && current(db, row.project)?.id === id) : undefined;
}

export function selectedChat(agent: string, project: string): Chat | undefined {
	const row = current(registry(agent), project);
	return row ? chat(row, true) : undefined;
}

export class AlreadyOpen extends Error {}

// The old extension scans *all* profile journals. No private/space journal
// can be started safely while even a different project still runs old code.
function guardScoped(agent: string, scope: string) {
	if (!scope) return;
	for (const name of fs.readdirSync(directory(agent))) {
		if (!name.endsWith(".lock")) continue;
		const key = name.slice(0, -5);
		if (key !== "_general" && !safeProject.test(key)) continue;
		if (legacyLocked(agent, key === "_general" ? "" : key)) {
			throw new AlreadyOpen(`Close the legacy ${agent}/${key} process before opening private or space chats; it reads this bot's entire history`);
		}
	}
}

function available(agent: string, project: string, row?: Row | null) {
	if (row?.scope) guardScoped(agent, row.scope);
	else if (legacyLocked(agent, project)) throw new AlreadyOpen(`A legacy process holds ${agent}/${project || "_general"}; close it before launching here`);
	if (row && row.ownerPid !== process.pid && alive(row)) throw new AlreadyOpen(`Session ${row.id} is already open (PID ${row.ownerPid})`);
}

export function assertAvailable(agent: string, id: string): void {
	const row = lookup(registry(agent), id);
	if (row) available(agent, row.project, row);
}

// Keep the old pointer as a compatibility mirror. Only explicit selections and
// file changes on the selected row write it; observer and turn updates never do.
function mirror(db: Database, agent: string, project: string) {
	if (legacyLocked(agent, project)) return;
	const file = `${prefix(agent, project)}.json`;
	const prev: Pointer = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
	const row = current(db, project);
	if (prev.sessionId === row?.id && (prev.sessionFile ?? null) === (row?.file ?? null)) return;
	const history = prev.history ?? [];
	if (prev.sessionId && prev.sessionId !== row?.id) {
		const endedAt = new Date().toISOString();
		history.push({ sessionId: prev.sessionId, sessionFile: prev.sessionFile, startedAt: prev.startedAt, endedAt });
		db.query("UPDATE chats SET endedAt=? WHERE id=?").run(endedAt, prev.sessionId);
	}
	const next = { ...prev, sessionId: row?.id ?? null, sessionFile: row?.file ?? null, startedAt: row?.startedAt ?? null, history };
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(next) + "\n", { mode: 0o600 });
	fs.renameSync(tmp, file);
	db.query("INSERT OR REPLACE INTO pointers VALUES(?,?)").run(project, fingerprint(file));
}

function choose(db: Database, agent: string, row: Row) {
	if (row.archived) throw new Error("Restore the archived chat before opening it");
	markSelected(db, row.id);
	mirror(db, agent, row.project);
}

export function selectChat(agent: string, id: string): void {
	const db = registry(agent);
	db.transaction(() => {
		const row = lookup(db, id);
		if (!row) throw new Error("Unknown chat");
		choose(db, agent, row);
	}).immediate();
}

function create(db: Database, agent: string, project: string, title: string, scope: string): Row {
	guardScoped(agent, scope);
	const id = randomUUID();
	insert(db, agent, project, id, title, scope);
	const row = lookup(db, id)!;
	choose(db, agent, row);
	return row;
}

export function createChat(agent: string, project: string, title: string, scope: string): Chat {
	const db = registry(agent);
	return db.transaction(() => chat(create(db, agent, project, title, scope), true)).immediate();
}

/** Resolve a manager's Open action without racing a second first-time Open. */
export function resumeChat(agent: string, project: string): Chat {
	const db = registry(agent);
	return db.transaction(() => {
		importPointers(db, agent);
		const row = current(db, project);
		if (row) return chat(row, true, legacyLocked(agent, project));
		available(agent, project);
		return chat(create(db, agent, project, "", ""), true);
	}).immediate();
}

const editable = ["title", "archived", "summary", "observedAt", "activityAt", "file", "topic"] as const;
export function updateChat(agent: string, id: string, patch: Partial<Pick<Chat, typeof editable[number]>>): void {
	const db = registry(agent);
	db.transaction(() => {
		const row = lookup(db, id);
		if (!row) throw new Error("Unknown chat");
		for (const k of editable) {
			if (!Object.hasOwn(patch, k)) continue;
			const value = patch[k];
			db.query(`UPDATE chats SET ${k}=? WHERE id=?`).run(typeof value === "boolean" ? Number(value) : value ?? null, id);
		}
		if (patch.archived) db.query("UPDATE chats SET selected=NULL WHERE id=?").run(id);
		if (patch.archived || patch.file) mirror(db, agent, row.project);
	}).immediate();
}

function claim(db: Database, id: string, pid: number) {
	db.run("DELETE FROM contacts WHERE pid=? OR id=?", [pid, id]);
	db.query("UPDATE chats SET ownerPid=NULL,birth=NULL,pane=NULL WHERE ownerPid=? AND id<>?").run(pid, id);
	db.query("UPDATE chats SET ownerPid=?,birth=?,pane=? WHERE id=?").run(pid, birth(pid) ?? null, process.env.OMP_BOTS_PANE ?? null, id);
}

function registerJournal(db: Database, agent: string, project: string, id: string, file?: string, inheritScope?: string) {
	const parent = file && readSessionHeader(file)?.parentSession;
	const source = parent && (lookup(db, parent) ?? db.query<Row, [string]>("SELECT * FROM chats WHERE file=?").get(parent));
	const scope = source ? source.scope : parent ? (inheritScope || "private") : inheritScope ?? "";
	guardScoped(agent, scope);
	insert(db, agent, project, id, "", scope, file);
	return lookup(db, id)!;
}

/** Atomically resolve a bare launch, including two simultaneous first opens. */
export function reserveChat(agent: string, project: string, id: string, fresh: boolean, pid: number, file?: string): string {
	const db = registry(agent);
	return db.transaction(() => {
		let row = id ? lookup(db, id) : fresh ? null : current(db, project);
		if (id && !row) {
			if (!file || idFromFile(file) !== id) throw new Error(`Unknown session ${id}`);
			row = registerJournal(db, agent, project, id, path.resolve(file));
		}
		if (row && row.project !== project) throw new Error(`Session ${id} belongs to project ${row.project}`);
		available(agent, project, row);
		if (!row) row = create(db, agent, project, "", "");
		else choose(db, agent, row);
		claim(db, row.id, pid);
		return row.id;
	}).immediate();
}

export function attachChat(agent: string, project: string, id: string, file: string | undefined, inheritScope?: string, interactive = false): Chat {
	const db = registry(agent);
	return db.transaction(() => {
		let row = lookup(db, id);
		available(agent, row?.project ?? project, row);
		const reserved = row?.ownerPid === process.pid && alive(row);
		if (!row) {
			row = registerJournal(db, agent, project, id, file, inheritScope);
		} else if (file && file !== row.file) {
			db.query("UPDATE chats SET file=? WHERE id=?").run(file, id);
		}
		claim(db, id, process.pid);
		if (interactive) db.run("INSERT INTO contacts VALUES (?,?)", [process.pid, id]);
		if (!reserved && !row.archived) markSelected(db, id);
		mirror(db, agent, row.project);
		return chat(lookup(db, id)!, current(db, row.project)?.id === id);
	}).immediate();
}

export function releaseChat(agent: string, id: string): void {
	const db = registry(agent);
	db.transaction(() => {
		db.run("DELETE FROM contacts WHERE pid=? AND id=?", [process.pid, id]);
		db.query("UPDATE chats SET ownerPid=NULL,birth=NULL,pane=NULL WHERE id=? AND ownerPid=?").run(id, process.pid);
	}).immediate();
}

type Contact = Pick<Chat, "id" | "scope" | "project"> & { ownerPid: number; birth: string | null };

/** Only attached TUI/RPC sessions, never launcher reservations or print jobs.
 * Reading another bot must not initialize its registry or import its history. */
export function contacts(agent: string): Contact[] {
	const file = path.join(directory(agent), "chats.sqlite");
	if (!fs.existsSync(file)) return [];
	const db = new Database(file, { readonly: true });
	try {
		if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='contacts'").get()) return [];
		return db.query<Contact, []>(`SELECT c.id,scope,project,ownerPid,birth FROM contacts a
			JOIN chats c ON a.id=c.id AND a.pid=c.ownerPid
			WHERE archived=0 AND scope<>'private' ORDER BY c.id`).all()
			.filter(row => row.ownerPid !== process.pid && alive(row));
	} finally {
		db.close();
	}
}
