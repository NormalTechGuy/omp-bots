/**
 * Writes one note-taker answer into the library: the daily log section, the
 * session note, the open threads note, the active work note and candidate
 * memories. Owner edits win: a log or session note the owner changed is only
 * ever appended to.
 */

import type { MemoryNote } from "../core/types";
import { type Library, slugTitle } from "../library/notes";
import type { MemoryStore } from "../memory/store";
import type { ActiveItem, Decision, ObserverOutput, Priority, Thread, ThreadStatus } from "./prompt";
import { clock } from "./serialize";

/** The library operations the note-taker uses. */
export type ObserverLibrary = Pick<Library, "root" | "read" | "write" | "append" | "ownerEdited" | "list" | "batch">;

/** The memory operations the note-taker uses. */
export type ObserverMemory = Pick<MemoryStore, "list" | "remember">;

export interface ApplyContext {
	lib: ObserverLibrary;
	memory: ObserverMemory;
	/** Library-relative agent folder, e.g. "PM". */
	agentFolder: string;
	project?: string;
	sessionId: string;
	/** When the session started (names the session note). */
	sessionDate: Date;
	now: Date;
	/** Time span of the observed conversation (ms), for the log heading; defaults to `now`. */
	spanFrom?: number;
	spanTo?: number;
	/** Entry ids present in the observed span. When given, memories citing other ids are dropped. */
	spanIds?: readonly string[];
	/** Validated, speech-sourced digest, never the raw model's proposed fields. */
	awareness?: string;
}

const PRIORITY_MARK: Record<Priority, string> = { high: "🔴", medium: "🟡", low: "🟢" };
const THREAD_GROUPS: [Exclude<ThreadStatus, "done">, string][] = [
	["open", "Open"],
	["waiting-on-owner", "Waiting on owner"],
	["blocked", "Blocked"],
];
const SESSION_SECTIONS = ["Decisions", "Memories"] as const;
const SECRET = /\b(?:glpat-[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|sk-[\w-]{20,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16})\b|\bBearer\s+[\w.~+/-]{16,}=*/g;

/** Replace credential-shaped strings (GitLab, GitHub, OpenAI-style, Slack, AWS keys, bearer tokens) with "[redacted]". */
export function redactSecrets(text: string): string {
	return text.replace(SECRET, "[redacted]");
}

/** Local calendar date "YYYY-MM-DD". */
export function localDate(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Library-relative path of the open threads note. */
export function threadsPath(agentFolder: string, project?: string, sessionId?: string): string {
	return workPath(agentFolder, project, "Open threads", sessionId);
}

/** Library-relative path of the active work note. */
export function activeWorkPath(agentFolder: string, project?: string, sessionId?: string): string {
	return workPath(agentFolder, project, "Active work", sessionId);
}

function workPath(folder: string, project: string | undefined, title: string, sessionId?: string): string {
	const base = project ? `${folder}/Projects/${project}` : folder;
	return sessionId === undefined ? `${base}/${title}.md` : `${base}/Session work/${title} (${encodeURIComponent(sessionId)}).md`;
}

/** Library-relative path of the daily log for `date` ("YYYY-MM-DD"). */
export function logPath(agentFolder: string, date: string, project?: string): string {
	return project ? `${agentFolder}/Projects/${project}/Log/${date}.md` : `${agentFolder}/Log/${date}.md`;
}

/**
 * The session note of `sessionId` (matched by front matter `session`), if one
 * exists. Notes named after the session's id prefix are checked first; a note
 * the owner renamed is still found.
 */
export function findSessionNote(lib: Pick<ObserverLibrary, "list" | "read">, agentFolder: string, sessionId: string): string | undefined {
	const suffix = ` (${sessionId.slice(0, 8)}).md`;
	const notes = lib.list(`${agentFolder}/Sessions`, { ext: ".md" });
	for (const preferred of [true, false]) {
		for (const rel of notes) {
			if (rel.endsWith(suffix) === preferred && lib.read(rel)?.fm?.session === sessionId) return rel;
		}
	}
	return undefined;
}

/** Text to put before a new section so it starts after one blank line. */
function separator(body: string): string {
	if (body === "" || body.endsWith("\n\n")) return "";
	return body.endsWith("\n") ? "\n" : "\n\n";
}

function noteTitle(rel: string): string {
	return (rel.split("/").pop() ?? rel).replace(/\.md$/, "");
}

function tokens(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(t => t.length > 1),
	);
}

/**
 * Same statement: at least 80% of the larger word set shared, or (for statements of
 * five words or more) at least 90% of the smaller one contained in the other, which
 * catches a shorter restatement of an existing memory.
 */
function sameStatement(a: string, b: string): boolean {
	const ta = tokens(a);
	const tb = tokens(b);
	let shared = 0;
	for (const t of ta) if (tb.has(t)) shared++;
	if (shared / Math.max(ta.size, tb.size, 1) >= 0.8) return true;
	const smaller = Math.min(ta.size, tb.size);
	return smaller >= 5 && shared / smaller >= 0.9;
}

function decisionLine(d: Decision): string {
	const why = d.why ? ` Why: ${d.why}` : "";
	const quote = d.quote ? ` Owner: "${d.quote}"` : "";
	return redactSecrets(`- ${d.text}${why}${quote}`);
}

function writeMemories(result: ObserverOutput, ctx: ApplyContext): MemoryNote[] {
	const known = ctx.spanIds ? new Set(ctx.spanIds) : undefined;
	const existing = ctx.memory.list({ states: ["active", "candidate"], project: ctx.project }).map(m => m.statement);
	const written: MemoryNote[] = [];
	for (const m of result.memories) {
		if (known && !known.has(m.entryId)) continue;
		const statement = redactSecrets(m.statement);
		if (existing.some(e => sameStatement(e, statement))) continue;
		const note = ctx.memory.remember({
			statement,
			kind: m.kind,
			scope: m.scope === "project" && ctx.project ? `project:${ctx.project}` : "all",
			basis: "observed",
			why: m.why && redactSecrets(m.why),
			quote: m.quote && redactSecrets(m.quote),
			sources: [`session:${ctx.sessionId}/${m.entryId}`],
		});
		existing.push(statement);
		written.push(note);
	}
	return written;
}

/** Bullet lines under each managed `## <section>` of a session note body this module wrote. */
function sessionBullets(body: string): Record<(typeof SESSION_SECTIONS)[number], string[]> {
	const out: Record<(typeof SESSION_SECTIONS)[number], string[]> = { Decisions: [], Memories: [] };
	let current: (typeof SESSION_SECTIONS)[number] | undefined;
	for (const line of body.split("\n")) {
		const heading = /^## (.+)$/.exec(line)?.[1];
		if (heading !== undefined) current = SESSION_SECTIONS.find(s => s === heading.trim());
		else if (current && line.startsWith("- ")) out[current].push(line);
	}
	return out;
}

function sessionBody(title: string, summary: string, decisions: string[], memories: string[]): string {
	const parts = [`# ${title}`, "", summary || "(no summary yet)"];
	if (decisions.length) parts.push("", "## Decisions", "", ...decisions);
	if (memories.length) parts.push("", "## Memories", "", ...memories);
	return `${parts.join("\n")}\n`;
}

function writeSessionNote(result: ObserverOutput, ctx: ApplyContext, memories: MemoryNote[]): string {
	const { lib } = ctx;
	const title = slugTitle(redactSecrets(result.sessionTitle) || "Session");
	const summary = redactSecrets(result.sessionSummary);
	const decisions = result.decisions.map(decisionLine);
	const memoryLinks = memories.map(m => `- [[${noteTitle(m.path)}]]`);
	const existing = findSessionNote(lib, ctx.agentFolder, ctx.sessionId);
	const base = `${ctx.agentFolder}/Sessions/${localDate(ctx.sessionDate)} ${title}`;
	let rel = existing ?? `${base} (${ctx.sessionId.slice(0, 8)}).md`;
	if (!existing && lib.read(rel)) rel = `${base} (${encodeURIComponent(ctx.sessionId)}).md`;
	const note = existing ? lib.read(existing) : undefined;
	if (note && lib.ownerEdited(rel)) {
		const update = [`## Update ${localDate(ctx.now)} ${clock(ctx.now.getTime())}`, "", summary || "(no summary)"];
		if (ctx.awareness) update.push("", "### Awareness", "", ctx.awareness);
		if (decisions.length) update.push("", "### Decisions", "", ...decisions);
		if (memoryLinks.length) update.push("", "### Memories", "", ...memoryLinks);
		lib.append(rel, `${separator(note.body)}${update.join("\n")}\n`);
		return rel;
	}
	const previous = note ? sessionBullets(note.body) : { Decisions: [], Memories: [] };
	const merge = (old: string[], added: string[]) => [...old, ...added.filter(l => !old.includes(l))];
	const fm: Record<string, unknown> = {
		kind: "session-note",
		session: ctx.sessionId,
		project: ctx.project,
		started: typeof note?.fm?.started === "string" ? note.fm.started : ctx.sessionDate.toISOString(),
		updated: ctx.now.toISOString(),
	};
	const body = sessionBody(title, summary, merge(previous.Decisions, decisions), merge(previous.Memories, memoryLinks));
	lib.write(rel, fm, ctx.awareness ? `${body}\n## Awareness\n\n${ctx.awareness}\n` : body);
	return rel;
}

function writeLog(result: ObserverOutput, ctx: ApplyContext, sessionRel: string): string | undefined {
	const doneThreads = result.threads.filter(t => t.status === "done");
	if (
		!result.observations.length &&
		!result.commitments.length &&
		!result.waitingOnOwner.length &&
		!result.decisions.length &&
		!doneThreads.length
	) {
		return undefined;
	}
	const from = ctx.spanFrom ?? ctx.now.getTime();
	const to = ctx.spanTo ?? ctx.now.getTime();
	const link = `[[${noteTitle(sessionRel)}]]`;
	const lines = [`## ${clock(from)}–${clock(to)}`, ""];
	for (const o of result.observations) lines.push(`- ${PRIORITY_MARK[o.priority]} ${o.time ? `${o.time} ` : ""}${o.text} (${link})`);
	const section = (heading: string, bullets: string[]) => {
		if (bullets.length) lines.push("", `### ${heading}`, "", ...bullets);
	};
	section("Commitments", result.commitments.map(c => `- ${c.text}${c.due ? ` (due ${c.due})` : ""}`));
	section("Waiting on owner", result.waitingOnOwner.map(w => `- ${w.text}`));
	section("Decisions", result.decisions.map(decisionLine));
	section("Closed threads", doneThreads.map(t => `- ${t.title}${t.detail ? `: ${t.detail}` : ""}`));
	const date = localDate(new Date(to));
	const rel = logPath(ctx.agentFolder, date, ctx.project);
	const current = ctx.lib.read(rel)?.body ?? "";
	ctx.lib.append(rel, redactSecrets(`${separator(current)}${lines.join("\n")}\n`), { kind: "log", date, project: ctx.project });
	return rel;
}

function renderThread(t: Thread): string {
	return `- **${t.title}**${t.detail ? `: ${t.detail}` : ""}${t.next ? ` Next: ${t.next}` : ""}`;
}

/** The model replaces only its own list. Rebuild the compatibility view under
 * the same lock, so even two answers based on empty notes retain both lists. */
function writeWork(ctx: ApplyContext, getPath: typeof threadsPath, kind: string, text: string): string[] {
	const { agentFolder, project, lib, sessionId } = ctx;
	const shared = getPath(agentFolder, project);
	const rel = getPath(agentFolder, project, sessionId);
	const fm = { kind, project, updated: ctx.now.toISOString() };
	const body = redactSecrets(text);
	lib.write(rel, { ...fm, session: sessionId }, body);
	const dir = rel.slice(0, rel.lastIndexOf("/"));
	const title = shared.slice(shared.lastIndexOf("/") + 1, -3);
	const sections: string[] = [];
	for (const file of lib.list(dir, { ext: ".md" })) {
		if (!file.startsWith(`${dir}/${title} (`)) continue;
		const note = lib.read(file);
		if (note?.fm?.kind !== kind || typeof note.fm.session !== "string") continue;
		sections.push(`## Session ${note.fm.session}\n\n${note.body.replace(/^# .*\n/, "").trim()}`);
	}
	const overview = sections.length > 1 ? `# ${title}\n\n${sections.join("\n\n")}\n` : body;
	lib.write(shared, { ...fm, rollup: true }, overview);
	return [rel, shared];
}

/**
 * Rewrite the open threads note from the answer's complete list, grouped by
 * status; done threads are left out (the log records them). An empty list
 * never wipes an existing note: closing a thread means returning it as done.
 */
function writeThreads(result: ObserverOutput, ctx: ApplyContext): string[] {
	if (result.threads.length === 0) return [];
	const lines = ["# Open threads"];
	for (const [status, heading] of THREAD_GROUPS) {
		const group = result.threads.filter(t => t.status === status);
		if (group.length) lines.push("", `## ${heading}`, "", ...group.map(renderThread));
	}
	if (lines.length === 1) lines.push("", "Nothing open.");
	return writeWork(ctx, threadsPath, "threads", `${lines.join("\n")}\n`);
}

function renderActive(a: ActiveItem): string {
	const fields: [string, string | undefined][] = [
		["Worker", a.worker],
		["Checkout", a.checkout],
		["Last SHA", a.sha],
		["Evidence", a.evidence.length ? a.evidence.join("; ") : undefined],
		["Next gate", a.next],
	];
	return [`- **${a.item}**`, ...fields.filter(([, v]) => v).map(([k, v]) => `  - ${k}: ${v}`)].join("\n");
}

/**
 * Rewrite the active work note from the answer's complete list; done items
 * are left out. As with threads, an empty list never wipes the note: an item
 * ends by being returned as done.
 */
function writeActiveWork(result: ObserverOutput, ctx: ApplyContext): string[] {
	if (result.activeWork.length === 0) return [];
	const active = result.activeWork.filter(a => a.status === "active");
	const body = active.length ? active.map(renderActive).join("\n") : "Nothing in flight.";
	return writeWork(ctx, activeWorkPath, "active-work", `# Active work\n\n${body}\n`);
}

/**
 * Write one note-taker answer into the library. Returns the library-relative
 * paths written (memories, session note, log, threads, active work), without
 * duplicates. Memory proposals already present (same normalized statement or
 * >= 80% token overlap with an active or candidate memory) are skipped; new
 * ones are recorded as observed candidates with the session entry as source.
 */
export function applyObservation(result: ObserverOutput, ctx: ApplyContext): string[] {
	return ctx.lib.batch(() => {
		const memories = writeMemories(result, ctx);
		const sessionRel = writeSessionNote(result, ctx, memories);
		const written = [...memories.map(m => m.path), sessionRel];
		const log = writeLog(result, ctx, sessionRel);
		if (log) written.push(log);
		written.push(...writeThreads(result, ctx), ...writeActiveWork(result, ctx));
		return written;
	});
}
