import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionLine } from "../brain/adapters";
import { expandHome, loadConfig, stateRoot } from "../core/config";
import type { BotsConfig } from "../core/types";
import { redactSecrets } from "../observer/apply";
import { session } from "./registry";
import type { Chat, Level, Member, Mode, Publication, Space } from "./types";

// Policy and publications change in the same transaction. Never keep a process-local
// permission snapshot: other panes and both managers share this database.
const schema = `
CREATE TABLE IF NOT EXISTS spaces (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('curated','automatic','approval'))
) STRICT;
CREATE TABLE IF NOT EXISTS members (
 space TEXT NOT NULL REFERENCES spaces(id), agent TEXT NOT NULL,
 read INTEGER NOT NULL CHECK(read BETWEEN 0 AND 3), contribute INTEGER NOT NULL CHECK(contribute BETWEEN 0 AND 3),
 mode TEXT CHECK(mode IN ('curated','automatic','approval')), PRIMARY KEY(space,agent)
) STRICT;
CREATE TABLE IF NOT EXISTS items (
 id TEXT PRIMARY KEY, space TEXT NOT NULL REFERENCES spaces(id), agent TEXT NOT NULL, sessionId TEXT NOT NULL,
 kind TEXT NOT NULL, level INTEGER NOT NULL CHECK(level BETWEEN 1 AND 3), text TEXT NOT NULL, source TEXT NOT NULL,
 at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','published','rejected','retracted')), revision TEXT NOT NULL,
 UNIQUE(space,agent,sessionId,kind,source)
) STRICT;
CREATE INDEX IF NOT EXISTS by_space ON items(space,status,at);
CREATE TABLE IF NOT EXISTS finding_history (
 id TEXT PRIMARY KEY, space TEXT NOT NULL, agent TEXT NOT NULL, sessionId TEXT NOT NULL,
 source TEXT NOT NULL, revision TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS by_finding ON finding_history(space,agent,sessionId,source);
CREATE TABLE IF NOT EXISTS finding_retries (
 space TEXT NOT NULL, agent TEXT NOT NULL, sessionId TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL,
 PRIMARY KEY(space,agent,sessionId,source)
) STRICT;
CREATE TABLE IF NOT EXISTS discovery (
 agent TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('bot','project')), target TEXT NOT NULL,
 PRIMARY KEY(agent,kind,target)
) STRICT;`;

function store<T>(write: boolean, fn: (db: Database) => T): T {
	const root = stateRoot();
	const file = path.join(root, "spaces.sqlite");
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	fs.closeSync(fs.openSync(file, "a", 0o600));
	const db = new Database(file, { strict: true });
	try {
		db.run("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");
		if ((db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0) < 3) {
			db.transaction(() => db.run(`${schema} PRAGMA user_version=3`)).immediate();
		}
		const tx = db.transaction(() => fn(db));
		return write ? tx.immediate() : tx();
	} finally {
		db.close();
	}
}

export type DiscoveryKind = "bot" | "project";

export function discovery(agent: string) {
	return store(false, db => db.query<{ kind: DiscoveryKind; target: string }, [string]>(
		"SELECT kind,target FROM discovery WHERE agent=? ORDER BY kind,target",
	).all(agent));
}

// Set one exception, not the whole list: independent edits from two managers commute.
export function setDiscovery(agent: string, kind: DiscoveryKind, target: string, enabled: boolean) {
	store(true, db => db.run(enabled
		? "INSERT OR IGNORE INTO discovery VALUES (?,?,?)"
		: "DELETE FROM discovery WHERE agent=? AND kind=? AND target=?", [agent, kind, target]));
}

export function spaces(): Space[] {
	return store(false, db => {
		const rows = db.query<Omit<Space, "members">, []>("SELECT * FROM spaces ORDER BY name,id").all();
		const members = db.query<{ agent: string; read: Level; contribute: Level; mode: Mode | null }, [string]>(
			"SELECT agent,read,contribute,mode FROM members WHERE space=? ORDER BY agent",
		);
		return rows.map(row => ({ ...row, members: Object.fromEntries(members.all(row.id).map(({ agent, read, contribute, mode }) =>
			[agent, mode ? { read, contribute, mode } : { read, contribute }])) }));
	});
}

export function createSpace(id: string, name: string, mode: Mode = "curated"): void {
	if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || id === "private" || id === "constructor") throw new Error("Invalid or reserved space ID");
	if (!name.trim() || name.length > 120 || /[\p{Cc}]/u.test(name)) throw new Error("Expected a short space name");
	store(true, db => db.run("INSERT INTO spaces VALUES (?,?,?)", [id, name.trim(), mode]));
}

export function setMode(space: string, mode: Mode): void {
	store(true, db => {
		if (!db.run("UPDATE spaces SET mode=? WHERE id=?", [mode, space]).changes) throw new Error("Unknown space");
	});
}

export function setMember(space: string, agent: string, member: Member | null): void {
	if (!/^[a-z][a-z0-9-]*$/.test(agent)) throw new Error("Invalid agent ID");
	store(true, db => {
		if (member) {
			db.run(`INSERT INTO members VALUES (?,?,?,?,?) ON CONFLICT(space,agent) DO UPDATE SET
				read=excluded.read, contribute=excluded.contribute, mode=excluded.mode`,
				[space, agent, member.read, member.contribute, member.mode ?? null]);
		} else db.run("DELETE FROM members WHERE space=? AND agent=?", [space, agent]);
		// Restoring a ceiling must not resurrect a withdrawn item or its old approval link.
		db.run(`UPDATE items SET status='retracted' WHERE space=? AND agent=? AND level>?
			AND status IN ('pending','published')`, [space, agent, member?.contribute ?? 0]);
	});
}

/** Owner inspection only. Agent-facing queries always use visible instead. */
export function publications(space: string): Publication[] {
	return store(false, db => db.query<Publication, [string]>("SELECT * FROM items WHERE space=? ORDER BY at DESC,rowid DESC").all(space));
}

/** Superseded text is only available to the owner's manager, never to search or recall. */
export function findingHistory(item: Publication) {
	return store(false, db => db.query<Pick<Publication, "at" | "text" | "status">, [string, string, string, string]>(
		`SELECT at,text,status FROM finding_history WHERE space=? AND agent=? AND sessionId=? AND source=? ORDER BY rowid DESC`,
	).all(item.space, item.agent, item.sessionId, item.source));
}

function bound(chat: Chat): Chat | undefined {
	if (!chat.scope || chat.scope === "private") return;
	const actual = session(chat.agent, chat.id);
	return actual?.scope === chat.scope ? actual : undefined;
}

function enabled(config: BotsConfig | undefined, agent: string): config is BotsConfig {
	return !!config && Object.hasOwn(config.agents, agent) && !config.agents[agent]?.archived;
}

export function visible(chat: Chat, peersOnly = false): Publication[] {
	if (!bound(chat)) return [];
	const config = loadConfig();
	if (!enabled(config, chat.agent)) return [];
	return store(false, db => {
		const rows = db.query<Publication, [string, string, number]>(`SELECT i.* FROM items i
			JOIN spaces s ON s.id=i.space
			JOIN members writer ON writer.space=i.space AND writer.agent=i.agent AND writer.contribute>=i.level
			JOIN members reader ON reader.space=i.space AND reader.agent=? AND reader.read>=i.level
			WHERE i.space=? AND (?=0 OR i.agent<>reader.agent) AND i.status='published'
			ORDER BY i.at DESC,i.rowid DESC`).all(chat.agent, chat.scope, Number(peersOnly));
		const sources = new Map<string, Chat | undefined>();
		return rows.filter(item => {
			const key = `${item.agent}/${item.sessionId}`;
			if (!sources.has(key)) sources.set(key, enabled(config, item.agent) ? session(item.agent, item.sessionId) : undefined);
			const source = sources.get(key);
			return source?.scope === chat.scope && !source.archived && (item.kind !== "activity" || item.text === activityText(source.topic));
		});
	});
}

function activityText(topic?: string) {
	return topic ? `Active: ${topic}` : "Active";
}

const levels = { activity: 1, finding: 2, summary: 2, excerpt: 3 } as const;
const sourceId = /^[a-zA-Z0-9._:-]{1,128}$/;
// Withhold whole candidates, never turn a redacted paraphrase into an 'original'.
const sensitive = /\b(?:password|passwd|secret|credentials?|authorization|bearer|api[ _-]?key|private[ _-]?key|access[ _-]?token|system prompt|hidden prompt|private memory|SOUL\.md|MEMORY\.md)\b|\b(?:token|key|pwd)\s*[:=]|:\/\/[^\s/]+:[^\s/]+@|<\/?(?:system|developer|tool|thinking|context|environment|internal|omp-bots)\b|\$\$SEC\d+\$\$|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/i;
// Exempt only complete numeric terms, not arbitrary assignments or numeric prefixes.
// All other checks still inspect the original, unmodified text.
const statistic = /\b(?:[a-z]|mean|median|sd|se|df|ci|rmse|mae|auc)\s*=\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?(?=$|\s|[,;:)\]]|\.(?:\s|$))/gi;
function hasAssignment(text: string) {
	return text.includes("=") && /\b[a-z_][a-z0-9_]*\s*=/i.test(text.replace(statistic, " "));
}
function eligibility(agent: string) {
	const config = loadConfig();
	if (!enabled(config, agent)) return () => false;
	const bot = config.agents[agent]!;
	const withheld = Object.values(bot.env ?? {}).filter(Boolean);
	const folder = path.join(expandHome(config.library ?? "~/Agents"), bot.folder ?? bot.name);
	for (const name of ["SOUL.md", "Memory.md"]) {
		const file = path.join(folder, name);
		if (!fs.existsSync(file)) continue;
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			const fragment = line.replace(/^[#>*\s-]+/, "").trim();
			if (fragment.length >= 8) withheld.push(fragment);
		}
	}
	return (text: string) => text.length <= 4096 && !!text.trim() && !sensitive.test(text) && !hasAssignment(text) &&
		redactSecrets(text) === text && !withheld.some(value => text.includes(value));
}

/** Validate an owner-provided label before persisting it in the registry. */
export function validateTopic(agent: string, text: string): void {
	if (!text.trim() || text.length > 160 || /\p{Cc}/u.test(text) || !eligibility(agent)(activityText(text))) {
		throw new Error("Withheld: topic is sensitive, empty, too long or contains control characters");
	}
}

/** One snapshot of complete lines from the registered journal. No tool, synthetic,
 * attachment, or hidden blocks are rendered into selectable evidence. */
function originalMessages(chat: Chat): { id: string; text: string }[] {
	if (!chat.file) return [];
	const data = fs.readFileSync(chat.file);
	const eligible = eligibility(chat.agent);
	const messages = new Map<string, string>();
	const seen = new Set<string>();
	let header = false;
	for (let pos = 0; pos < data.length;) {
		const end = data.indexOf(10, pos);
		if (end < 0) break;
		const e = parseSessionLine(data.toString("utf8", pos, end));
		pos = end + 1;
		if (!e || e.type === "title") continue;
		if (e.type === "session") {
			if (header || e.id !== chat.id) return [];
			header = true;
			continue;
		}
		if (!header) return [];
		if (typeof e.id !== "string" || !sourceId.test(e.id)) continue;
		if (seen.has(e.id)) {
			messages.delete(e.id);
			continue;
		}
		seen.add(e.id);
		const m = e.message;
		if (e.type !== "message" || !m || (m.role !== "user" && m.role !== "assistant")) continue;
		if (m.role === "user" && (m.synthetic || (m.attribution !== undefined && m.attribution !== "user"))) continue;
		if (m.role === "assistant" && m.stopReason && m.stopReason !== "stop") continue;
		const content = m.content;
		let text: string;
		if (typeof content === "string") text = content;
		else if (Array.isArray(content)) {
			const blocks = content.filter(b => b?.type !== "thinking" && b?.type !== "redactedThinking");
			const block = blocks[0];
			if (blocks.length !== 1 || block?.type !== "text" || !("text" in block) || typeof block.text !== "string") continue;
			text = block.text;
		} else continue;
		if (eligible(text)) messages.set(e.id, text);
	}
	return Array.from(messages, ([id, text]) => ({ id, text }));
}

function policy(db: Database, chat: Chat) {
	return db.query<{ contribute: Level; mode: Mode }, [string, string]>(`SELECT m.contribute, coalesce(m.mode,s.mode) AS mode
		FROM members m JOIN spaces s ON m.space=s.id WHERE m.space=? AND m.agent=?`).get(chat.scope, chat.agent);
}

export function excerpts(chat: Chat): { id: string; text: string }[] {
	const current = bound(chat);
	if (!current || current.archived || store(false, db => policy(db, current)?.contribute) !== 3) return [];
	return originalMessages(current);
}

function checkOriginal(chat: Chat, source: string, text: string): void {
	if (!originalMessages(chat).some(e => e.id === source && e.text === text)) throw new Error("Original excerpt unavailable or changed");
}

export function publish(chat: Chat, kind: Publication["kind"], text: string, source: string, edit?: { id: string; revision: string }): void {
	const current = bound(chat);
	const owner = kind === "finding" || kind === "excerpt" || (kind === "activity" && source === "topic");
	if (!current || current.archived || !sourceId.test(source) || !Object.hasOwn(levels, kind)) {
		if (owner) throw new Error("No eligible source in this space");
		return;
	}
	if (kind === "activity") {
		if (text !== (current.topic ?? "") || text.length > 160 || /\p{Cc}/u.test(text)) {
			if (owner) throw new Error("Topic changed or invalid");
			return;
		}
		source = text ? "topic" : "activity";
		text = activityText(text);
	}
	if (!eligibility(current.agent)(text)) {
		if (owner) throw new Error("Withheld: sensitive, empty or too long to share");
		return;
	}
	const level = levels[kind];
	store(true, db => {
		const member = policy(db, current);
		if (!member || member.contribute < level) {
			if (owner) throw new Error("Contribution not permitted");
			return;
		}
		if (kind === "summary" && member.mode === "automatic") return;
		if (kind === "excerpt") checkOriginal(current, source, text);
		const { scope, agent, id } = current;
		const previous = db.query<Publication, [string, string, string, string, string]>(`SELECT * FROM items WHERE
			space=? AND agent=? AND sessionId=? AND kind=? AND (kind='activity' OR source=?)`).get(scope, agent, id, kind, source);
		if (kind === "finding") {
			// Check again under the write lock: the preview can race another edit or a retraction.
			if (edit && (!previous || previous.id !== edit.id || previous.revision !== edit.revision ||
				(previous.status !== "pending" && previous.status !== "published"))) {
				throw new Error("Finding changed. Reopen shared items.");
			}
			if (previous?.text === text) return;
			if (previous && !edit) throw new Error("Source already used. Choose Edit finding to correct it.");
			// A second preview has a different source. Its retry must not revive a corrected or retracted finding.
			const retry = db.query<{ digest: string }, [string, string, string, string]>(`SELECT digest FROM finding_retries
				WHERE space=? AND agent=? AND sessionId=? AND source=?`).get(scope, agent, id, source);
			if (retry) {
				if (retry.digest !== createHash("sha256").update(text).digest("hex")) throw new Error("Source already used. Choose Edit finding to correct it.");
				return;
			}
			const duplicate = db.query(`SELECT 1 FROM items WHERE space=? AND agent=? AND sessionId=?
				AND kind='finding' AND status IN ('pending','published') AND text=? LIMIT 1`).get(scope, agent, id, text);
			if (duplicate) {
				if (edit) throw new Error("That finding already exists. Retract the redundant item instead.");
				db.run("INSERT INTO finding_retries VALUES (?,?,?,?,?)", [scope, agent, id, source, createHash("sha256").update(text).digest("hex")]);
				return;
			}
			if (previous) db.run(`INSERT INTO finding_history SELECT id,space,agent,sessionId,source,revision,at,status,text
				FROM items WHERE id=?`, [previous.id]);
		}
		const at = new Date().toISOString();
		if (previous?.text === text) {
			if (kind === "activity" && previous.at < current.activityAt &&
				(previous.status === "pending" || (previous.status === "published" && member.mode !== "approval"))) {
				db.run("UPDATE items SET at=? WHERE id=?", [current.activityAt, previous.id]);
			}
			return;
		}
		if (previous) db.run("DELETE FROM items WHERE id=?", [previous.id]);
		db.run("INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?)", [randomUUID(), scope, agent, id, kind, level, text, source, at,
			member.mode === "approval" ? "pending" : "published", randomUUID()]);
	});
}

export function decide(id: string, decision: "approve" | "reject" | "retract", revision: string): void {
	store(true, db => {
		const item = db.query<Publication, [string, string]>("SELECT * FROM items WHERE id=? AND revision=?").get(id, revision);
		if (!item || (decision === "retract" ? item.status !== "published" : item.status !== "pending")) throw new Error("Publication changed or no longer available");
		if (decision === "approve") {
			const chat = session(item.agent, item.sessionId);
			const member = chat && policy(db, chat);
			if (!chat || chat.archived || chat.scope !== item.space || !member || member.contribute < item.level ||
				(item.kind === "summary" && member.mode === "automatic")) throw new Error("Contribution no longer permitted");
			if (item.kind === "activity" && item.text !== activityText(chat.topic)) throw new Error("Topic changed");
			if (!eligibility(item.agent)(item.text)) throw new Error("Content no longer eligible");
			if (item.kind === "excerpt") checkOriginal(chat, item.source, item.text);
		}
		const status = { approve: "published", reject: "rejected", retract: "retracted" }[decision];
		db.run("UPDATE items SET status=? WHERE id=?", [status, id]);
	});
}
