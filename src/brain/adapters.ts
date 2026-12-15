/**
 * Turn sources into index units: library notes, omp session journals
 * (JSONL) and project documents. Adapters are pure readers: the same input
 * always yields the same units (ids, titles, texts), which is what lets the
 * context service re-read a unit later and compare its hash.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	type LibraryReader,
	MEMORY_KINDS,
	MEMORY_STATES,
	type SessionEntryLike,
	type UnitDraft,
} from "../core/types";
import { parseFrontMatter, wikiLinks, wikiTarget } from "../library/frontmatter";

/** Library notes with a body longer than this (characters) are split at `## ` headings. */
const SPLIT_CHARS = 3000;

export interface Section {
	/** Deduplicated heading text; undefined for the head section. */
	anchor?: string;
	/** Section text, heading line included, trimmed. */
	text: string;
}

/**
 * Split Markdown at headings of level 1..maxLevel, ignoring `#` lines inside
 * fenced code blocks. The first section is the head (anchor undefined): the
 * text before the first heading, or, when that is blank, the first heading's
 * section. Repeated headings get " (2)", " (3)"… so anchors are unique.
 * Sections with blank text are dropped; the head is always returned (possibly
 * with empty text when the whole input is blank).
 */
export function splitMarkdown(text: string, maxLevel: number): Section[] {
	const parts: { heading?: string; lines: string[] }[] = [];
	let current: { heading?: string; lines: string[] } = { lines: [] };
	parts.push(current);
	let fence: string | undefined;
	for (const line of text.split("\n")) {
		const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (f) {
			const ch = line.trimStart().charAt(0);
			if (fence === undefined) fence = ch;
			else if (fence === ch) fence = undefined;
		}
		const h = f || fence !== undefined ? null : /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
		const heading = h?.[2]?.trim();
		if (h && heading && (h[1] ?? "").length <= maxLevel) {
			current = { heading, lines: [line] };
			parts.push(current);
		} else {
			current.lines.push(line);
		}
	}
	const texts = parts.map(p => ({ heading: p.heading, text: p.lines.join("\n").trim() }));
	if (texts[0]?.text === "" && texts.length > 1) texts.shift();
	const out: Section[] = [];
	const used = new Map<string, number>();
	texts.forEach((s, i) => {
		if (i === 0) {
			out.push({ text: s.text });
			return;
		}
		if (s.text === "" || s.heading === undefined) return;
		const n = (used.get(s.heading) ?? 0) + 1;
		used.set(s.heading, n);
		out.push({ anchor: n === 1 ? s.heading : `${s.heading} (${n})`, text: s.text });
	});
	return out;
}

// ---------------------------------------------------------------------------
// Library notes
// ---------------------------------------------------------------------------

/** Kind of a library note by where it lives (paths are library-relative). */
function noteKind(rel: string, agentFolder: string): string {
	const prefix = `${agentFolder}/`;
	if (rel.startsWith(`${prefix}Memory/`)) return "memory";
	if (rel.startsWith(`${prefix}Sessions/`)) return "session-note";
	if (rel.startsWith(`${prefix}Projects/`) && /^[^/]+\/Log\//.test(rel.slice(prefix.length + "Projects/".length))) return "log";
	if (path.posix.basename(rel, ".md") === "Open threads") return "threads";
	return "note";
}

function projectFromPath(rel: string, agentFolder: string): string | undefined {
	const prefix = `${agentFolder}/Projects/`;
	if (!rel.startsWith(prefix)) return undefined;
	const p = rel.slice(prefix.length).split("/");
	return p.length > 1 ? p[0] : undefined;
}

function timeText(v: unknown): string | undefined {
	if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function strings(v: unknown): string[] {
	if (typeof v === "string") return [v];
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

const FM_LINKS: [field: string, rel: string][] = [
	["supersedes", "supersedes"],
	["superseded_by", "superseded-by"],
	["about", "about"],
	["sources", "source"],
];

function addLink(out: [string, string][], seen: Set<string>, rel: string, target: string): void {
	const t = wikiTarget(target);
	const key = `${rel}\u0000${t}`;
	if (!t || seen.has(key)) return;
	seen.add(key);
	out.push([rel, t]);
}

function linksOf(text: string, fm: Record<string, unknown> | null): [string, string][] {
	const out: [string, string][] = [];
	const seen = new Set<string>();
	if (fm) for (const [field, rel] of FM_LINKS) for (const t of strings(fm[field])) addLink(out, seen, rel, t);
	for (const t of wikiLinks(text)) addLink(out, seen, "links-to", t);
	return out;
}

/** A library note as `LibraryReader.read` returns it. */
export interface LibraryNote {
	fm: Record<string, unknown> | null;
	body: string;
	hash: string;
	error?: string;
	mtimeMs: number;
}

/** Units of one library note read through the library (missing note: []). See `noteUnits`. */
export function libraryUnits(lib: LibraryReader, rel: string, agentFolder: string): UnitDraft[] {
	const note = lib.read(rel);
	return note ? noteUnits(note, rel, agentFolder) : [];
}

/**
 * Units of one library note. Memory notes (under `<agentFolder>/Memory/`)
 * are one unit carrying kind/state/scope from the front matter; a memory
 * whose front matter is broken or whose state is unknown reads as
 * "conflicted". Other notes longer than SPLIT_CHARS are split at `## `
 * headings. Project: `<agentFolder>/Projects/<p>/…`, else front matter
 * scope `project:<p>`, else a front matter `project: <p>` (session notes).
 */
export function noteUnits(note: LibraryNote, rel: string, agentFolder: string): UnitDraft[] {
	const fm = note.error ? null : note.fm;
	const title = path.posix.basename(rel).replace(/\.md$/i, "");
	const kind = noteKind(rel, agentFolder);
	const scope = typeof fm?.scope === "string" ? fm.scope : undefined;
	const scopedTo = scope?.startsWith("project:") ? scope.slice("project:".length) : "";
	const fmProject = typeof fm?.project === "string" ? fm.project.trim() : "";
	const project = projectFromPath(rel, agentFolder) ?? (scopedTo || fmProject || undefined);
	const ts =
		timeText(fm?.updated) ??
		timeText(fm?.created) ??
		timeText(fm?.date) ??
		/^\d{4}-\d{2}-\d{2}/.exec(title)?.[0] ??
		new Date(note.mtimeMs).toISOString();
	const sessionId = kind === "session-note" && typeof fm?.session === "string" ? fm.session : undefined;
	const base = { source: "library" as const, path: rel, kind, ts, embed: true, ...(project ? { project } : {}), ...(sessionId ? { sessionId } : {}) };
	if (kind === "memory") {
		const text = note.body.trim();
		const memoryKind = MEMORY_KINDS.find(k => k === fm?.kind);
		const state = MEMORY_STATES.find(s => s === fm?.state) ?? "conflicted";
		return [
			{
				...base,
				id: `l:${rel}`,
				title,
				text,
				state,
				...(memoryKind ? { memoryKind } : {}),
				...(scope ? { scope } : {}),
				links: linksOf(text, fm),
			},
		];
	}
	const sections = note.body.length > SPLIT_CHARS ? splitMarkdown(note.body, 2) : [{ text: note.body.trim() }];
	return sections.map((s, i): UnitDraft => {
		const unit: UnitDraft = {
			...base,
			id: s.anchor === undefined ? `l:${rel}` : `l:${rel}#${s.anchor}`,
			title: s.anchor === undefined ? title : `${title}#${s.anchor}`,
			text: s.text,
			links: linksOf(s.text, i === 0 ? fm : null),
		};
		if (s.anchor !== undefined) unit.anchor = s.anchor;
		return unit;
	});
}

// ---------------------------------------------------------------------------
// Session journals
// ---------------------------------------------------------------------------

/** Where a session entry came from, for building its unit. */
export interface EntryContext {
	sessionId: string;
	/** Session file path (the unit's path). */
	file: string;
	project?: string;
	/** Byte offset of the entry's JSONL line. */
	offset: number;
}

/** Custom messages and compactions written by omp-bots itself are not indexed (they repeat library text). */
const OWN_PREFIX = "omp-bots/";
/** Results of the brain's own retrieval tools repeat indexed text and are not indexed again. */
const RETRIEVAL_TOOLS: Record<string, true> = { brain_search: true, brain_recall: true };

function contentText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content) {
		if (b && typeof b === "object" && "type" in b && b.type === "text" && "text" in b && typeof b.text === "string" && b.text.trim()) {
			parts.push(b.text.trim());
		}
	}
	return parts.join("\n\n");
}

/**
 * The unit of one session entry, or undefined when the entry carries no
 * indexable words: owner messages (not synthetic, not agent-attributed),
 * assistant text, tool results (except brain_search/brain_recall), custom
 * messages (except omp-bots' own) and compaction summaries (except
 * omp-bots' own folds).
 */
export function entryUnit(entry: SessionEntryLike, ctx: EntryContext): UnitDraft | undefined {
	let kind: string;
	let title: string;
	let text: string;
	let embed: boolean;
	if (entry.type === "message" && entry.message) {
		const m = entry.message;
		if (m.role === "user") {
			if (m.synthetic === true || m.attribution === "agent") return undefined;
			[kind, title, text, embed] = ["owner", "Owner", contentText(m.content), true];
		} else if (m.role === "assistant") {
			[kind, title, text, embed] = ["agent", "Agent", contentText(m.content), true];
		} else if (m.role === "toolResult") {
			const tool = typeof m.toolName === "string" && m.toolName ? m.toolName : "tool";
			if (RETRIEVAL_TOOLS[tool] === true) return undefined;
			[kind, title, text, embed] = ["tool", `${tool} output`, contentText(m.content), false];
		} else {
			return undefined;
		}
	} else if (entry.type === "custom_message") {
		const ct = typeof entry.customType === "string" && entry.customType ? entry.customType : "custom";
		if (ct.startsWith(OWN_PREFIX)) return undefined;
		[kind, title, text, embed] = ["tool", ct, contentText(entry.content), false];
	} else if (entry.type === "compaction" && typeof entry.summary === "string") {
		const details = entry.details;
		if (details && typeof details === "object" && "omp_bots" in details) return undefined;
		[kind, title, text, embed] = ["summary", "Compaction summary", entry.summary.trim(), true];
	} else {
		return undefined;
	}
	if (!text) return undefined;
	const unit: UnitDraft = {
		id: `s:${ctx.sessionId}/${entry.id}`,
		sessionId: ctx.sessionId,
		source: "session",
		path: ctx.file,
		kind,
		title,
		text,
		embed,
		offset: ctx.offset,
	};
	if (ctx.project) unit.project = ctx.project;
	if (entry.timestamp) unit.ts = entry.timestamp;
	if (kind === "owner" || kind === "agent") {
		const links = wikiLinks(text).map((t): [string, string] => ["links-to", t]);
		if (links.length) unit.links = links;
	}
	return unit;
}

export interface SessionRead {
	units: UnitDraft[];
	/** Byte offset just past the last complete line read (resume point). */
	endOffset: number;
	sessionId: string;
	cwd: string;
}

/** The header ("session" entry) is among the first few lines (omp writes a padded title line first). */
const HEADER_LINES = 8;
/** The header is looked for in at most this many bytes. */
const HEADER_MAX_BYTES = 1024 * 1024;
const CHUNK = 64 * 1024;

/** Main journals only. A directory named for an adjacent journal contains its subagents. */
export function sessionFiles(dirs: readonly string[]): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			if (isMissing(err)) return;
			throw err;
		}
		const names = new Set(entries.map(e => e.name));
		for (const e of entries) {
			if (e.isDirectory()) {
				if (!names.has(`${e.name}.jsonl`)) walk(path.join(dir, e.name));
			} else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(path.join(dir, e.name));
		}
	};
	for (const dir of dirs) walk(dir);
	return out.sort();
}

interface SessionHeader {
	sessionId: string;
	cwd: string;
	parentSession?: string;
	timestamp?: string;
}

/** Keep header and contents on one descriptor, even if omp atomically replaces the file. */
export function withJournal<T>(file: string, read: (fd: number, header: SessionHeader) => T): T | undefined {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch (err) {
		if (isMissing(err)) return undefined;
		throw err;
	}
	try {
		let pending = Buffer.alloc(0);
		let lines = 0;
		const buf = Buffer.allocUnsafe(4096);
		for (let pos = 0; pos < HEADER_MAX_BYTES; ) {
			const n = fs.readSync(fd, buf, 0, buf.length, pos);
			if (n === 0) return undefined;
			pos += n;
			pending = pending.length ? Buffer.concat([pending, buf.subarray(0, n)]) : buf.subarray(0, n);
			let nl = pending.indexOf(10);
			while (nl >= 0) {
				const e = parseSessionLine(pending.toString("utf8", 0, nl));
				if (e?.type === "session") {
					if (typeof e.id !== "string" || !e.id || e.id.includes("/")) return undefined;
					return read(fd, {
						sessionId: e.id,
						cwd: typeof e.cwd === "string" ? e.cwd : "",
						...(typeof e.parentSession === "string" ? { parentSession: e.parentSession } : {}),
						...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
					});
				}
				if (++lines >= HEADER_LINES) return undefined;
				pending = pending.subarray(nl + 1);
				nl = pending.indexOf(10);
			}
			if (pending.length && pending.buffer === buf.buffer) pending = Buffer.from(pending);
		}
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}

export function readSessionHeader(file: string): SessionHeader | undefined {
	return withJournal(file, (_, header) => header);
}

/**
 * Parse one session line into an entry, or undefined for malformed lines.
 * Entries are read structurally: every field the adapters use is checked
 * where it is used.
 */
export function parseSessionLine(line: string): SessionEntryLike | undefined {
	let e: unknown;
	try {
		e = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!e || typeof e !== "object" || !("type" in e) || typeof e.type !== "string") return undefined;
	const entry: SessionEntryLike = e as SessionEntryLike; // checked: an object with a string type
	return entry;
}

/**
 * Read the JSONL line that starts at `offset` (without its newline), or
 * undefined when the offset is at or past the end of the file or the line is
 * not complete yet.
 */
export function readLineAt(file: string | number, offset: number): string | undefined {
	const fd = typeof file === "number" ? file : fs.openSync(file, "r");
	try {
		const size = fs.fstatSync(fd).size;
		const parts: Buffer[] = [];
		const buf = Buffer.alloc(CHUNK);
		for (let pos = offset; pos < size; ) {
			const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
			if (n === 0) return undefined;
			const nl = buf.subarray(0, n).indexOf(10);
			if (nl >= 0) {
				parts.push(Buffer.from(buf.subarray(0, nl)));
				return Buffer.concat(parts).toString("utf8");
			}
			parts.push(Buffer.from(buf.subarray(0, n)));
			pos += n;
		}
		return undefined;
	} finally {
		if (typeof file !== "number") fs.closeSync(fd);
	}
}

/**
 * Units of an omp session journal, from `fromOffset` (default 0, must be a
 * line start) to the last complete line; a partly written last line is left
 * for the next read. The header gives the session id and cwd (always read
 * from the file start); a file without a header yet yields no units and
 * `endOffset = fromOffset`. Malformed lines are skipped.
 */
export function sessionUnits(file: string, opts: { projectOf: (cwd: string) => string | undefined; fromOffset?: number }): SessionRead {
	const start = opts.fromOffset ?? 0;
	return withJournal(file, (fd, header) => journalUnits(file, fd, header, opts.projectOf(header.cwd), start))
		?? { units: [], endOffset: start, sessionId: "", cwd: "" };
}

/** Read only after authorization of the header on this descriptor. */
export function journalUnits(file: string, fd: number, header: SessionHeader, project: string | undefined, start = 0): SessionRead {
	const size = fs.fstatSync(fd).size;
	let buf = Buffer.allocUnsafe(Math.max(0, size - start));
	let read = 0;
	while (read < buf.length) {
		const n = fs.readSync(fd, buf, read, buf.length - read, start + read);
		if (n === 0) break;
		read += n;
	}
	buf = buf.subarray(0, read);
	const units: UnitDraft[] = [];
	let pos = 0;
	let nl = buf.indexOf(10, pos);
	while (nl >= 0) {
		const entry = parseSessionLine(buf.toString("utf8", pos, nl));
		if (entry && typeof entry.id === "string") {
			const unit = entryUnit(entry, { sessionId: header.sessionId, file, project, offset: start + pos });
			if (unit) units.push(unit);
		}
		pos = nl + 1;
		nl = buf.indexOf(10, pos);
	}
	return { units, endOffset: start + pos, sessionId: header.sessionId, cwd: header.cwd };
}

// ---------------------------------------------------------------------------
// Project documents
// ---------------------------------------------------------------------------

/** True for "no such file" errors (the file or a parent directory is gone). */
export function isMissing(err: unknown): boolean {
	return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

/**
 * Units of one document of a project. Markdown files (`.md`, `.markdown`)
 * are split at headings of level 1–3 and their front matter is not
 * indexed; other files are one unit. Ids `d:<project>/<rel>[#<anchor>]`;
 * path = rel (repo-relative). Missing file: [].
 */
export function docUnits(projectId: string, projectPath: string, rel: string): UnitDraft[] {
	const abs = path.join(projectPath, rel);
	let raw: string;
	let mtimeMs: number;
	try {
		const st = fs.statSync(abs);
		if (!st.isFile()) return [];
		raw = fs.readFileSync(abs, "utf8");
		mtimeMs = st.mtimeMs;
	} catch (err) {
		if (isMissing(err)) return [];
		throw err;
	}
	const markdown = /\.(md|markdown)$/i.test(rel);
	const parsed = markdown ? parseFrontMatter(raw) : undefined;
	const body = parsed && !parsed.error ? parsed.body : raw;
	const ts = new Date(mtimeMs).toISOString();
	return splitMarkdown(body, markdown ? 3 : 0).map((s): UnitDraft => {
		const unit: UnitDraft = {
			id: s.anchor === undefined ? `d:${projectId}/${rel}` : `d:${projectId}/${rel}#${s.anchor}`,
			source: "doc",
			path: rel,
			kind: "doc",
			project: projectId,
			title: s.anchor === undefined ? rel : `${rel}#${s.anchor}`,
			ts,
			text: s.text,
			embed: true,
		};
		if (s.anchor !== undefined) unit.anchor = s.anchor;
		const links = wikiLinks(s.text).map((t): [string, string] => ["links-to", t]);
		if (links.length) unit.links = links;
		return unit;
	});
}
