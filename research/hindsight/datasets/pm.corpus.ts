/**
 * D2 private PM history timeline (design §4.3) from the raw freeze
 * (`pm.freeze.ts`): canonical session entries with aliases for copies, the
 * active branch and rewinds, blocks (exchanges split at compaction kept
 * points), availability and mention times, library and doc versions from the
 * frozen git histories, removals, episodes, cap measurements and the
 * automatic-recall queries. Units are built with production's own adapters
 * (`entryUnit`, `noteUnits`, `docUnits`), so A/B arms index exactly what
 * production would.
 *
 * Times: an entry's write time is the running maximum of entry timestamps in
 * file order (omp stamps some custom messages when queued and writes them
 * later; a line cannot be written before the lines above it). Copies written
 * by a fork are written at the fork's header time. Availability = write time
 * of the block's last entry; mention time = the entry's own timestamp.
 *
 *   bun research/hindsight/datasets/pm.corpus.ts      → P/d2-pm/corpus/
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { docUnits, entryUnit, noteUnits, parseSessionLine } from "../../../src/brain/adapters";
import { MEMORY_BASES, type SessionEntryLike, type UnitDraft } from "../../../src/core/types";
import { Library } from "../../../src/library/notes";
import { type HistoryItem, itemVersion, type Removal } from "../harness/types";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import { loadSources } from "./pm.freeze";
import { type Commit, firstParent, firstSeen, globKeep, materialize } from "./pm.git";

export const AGENT_FOLDER = "PM";
/** Library notes production keeps out of the index (ContextService #unindexed). */
export const UNINDEXED = new Set([`${AGENT_FOLDER}/Inbox.md`, `${AGENT_FOLDER}/SOUL.md`, "_shared/Owner.md"]);

/** Cap class of an item for the paired-arm caps (§4.3). */
export type CapClass = "tool" | "custom" | "none";

export interface D2Item extends HistoryItem {
	cap: CapClass;
}

export interface SessionLine {
	/** Byte offset of the line. */
	offset: number;
	/** Byte offset just past its newline. */
	end: number;
	entry: SessionEntryLike | undefined;
	/** Running max of timestamps in file order (floored at `floor`). */
	writeTime: string;
}

export interface SessionFile {
	role: string;
	file: string;
	sessionId: string;
	cwd: string;
	headerTime: string;
	lines: SessionLine[];
}

const iso = (ms: number) => new Date(ms).toISOString();
const maxIso = (a: string, b: string) => (Date.parse(a) >= Date.parse(b) ? a : b);
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Every complete line of a session journal with its entry and write time. */
export function readSession(role: string, file: string): SessionFile {
	const buf = fs.readFileSync(file);
	const lines: SessionLine[] = [];
	let sessionId = "";
	let cwd = "";
	let headerTime = "";
	let run = 0;
	let pos = 0;
	for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10, pos)) {
		const entry = parseSessionLine(buf.toString("utf8", pos, nl));
		if (entry?.type === "session" && !sessionId) {
			sessionId = String(entry.id);
			cwd = typeof entry.cwd === "string" ? entry.cwd : "";
			headerTime = String(entry.timestamp);
		}
		const ts = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
		if (!Number.isNaN(ts)) run = Math.max(run, ts);
		lines.push({ offset: pos, end: nl + 1, entry, writeTime: iso(run) });
		pos = nl + 1;
	}
	// Lines before the header (omp's padded title line) are written with it.
	for (const l of lines) if (Date.parse(l.writeTime) < Date.parse(headerTime) || l.writeTime === iso(0)) l.writeTime = maxIso(l.writeTime, headerTime);
	return { role, file, sessionId, cwd, headerTime, lines };
}

/** Production's project of a cwd: deepest configured project root containing it. */
export function projectOfCwd(cwd: string, roots: Record<string, string>): string | undefined {
	let best: { id: string; len: number } | undefined;
	for (const [id, root] of Object.entries(roots)) {
		const rel = path.relative(root, cwd);
		if ((rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) && (!best || root.length > best.len)) best = { id, len: root.length };
	}
	return best?.id;
}

const ISSUE_RE = /(?<![\w&/])([#!])(\d{1,5})\b/g;

/** GitLab references in text: "#N" issues, "!N" merge requests, counted. */
export function gitlabRefs(text: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const m of text.matchAll(ISSUE_RE)) {
		const key = `${m[1] === "#" ? "issue" : "mr"}:${m[2]}`;
		out.set(key, (out.get(key) ?? 0) + 1);
	}
	return out;
}

/** Most mentioned reference (ties: first mentioned), or undefined. */
export function dominantRef(texts: readonly string[]): string | undefined {
	const count = new Map<string, number>();
	const first = new Map<string, number>();
	let i = 0;
	for (const t of texts)
		for (const [k, n] of gitlabRefs(t)) {
			count.set(k, (count.get(k) ?? 0) + n);
			if (!first.has(k)) first.set(k, i++);
		}
	let best: string | undefined;
	for (const [k, n] of count) {
		const b = best === undefined ? -1 : (count.get(best) ?? 0);
		if (n > b || (n === b && (first.get(k) ?? 0) < (first.get(best ?? "") ?? 0))) best = k;
	}
	return best;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface Canonical {
	key: string;
	entry: SessionEntryLike;
	/** Index into the canonical sequence. */
	seq: number;
	copies: { file: SessionFile; line: SessionLine; lineNo: number; fileNo: number; unit?: UnitDraft }[];
	blockId?: string;
}

export interface Block {
	id: string;
	/** Availability: write time of its last entry. */
	availableAt: string;
	start: string;
	entries: number;
	items: number;
	chars: number;
	episodeId: string;
	/** Session the block was written in first. */
	sessionRole: string;
	/** Why it starts: owner message, compaction kept point, or session start. */
	startReason: "owner" | "kept-point" | "start";
}

export interface SessionsResult {
	items: D2Item[];
	removals: Removal[];
	blocks: Block[];
	keptPoints: { compactionKey: string; keptKey: string; keptTime: string; writtenAt: string; sessionRole: string }[];
	canonical: Canonical[];
	stats: Record<string, number>;
}

const BOOKKEEPING = new Set(["model_usage", "title", "session"]);

/**
 * Canonical entries, active branch, blocks and items of one or more session journals.
 * `splitAtOwner: false` (worker transcripts, whose "user" messages are task prompts) splits blocks
 * only at compaction kept points.
 */
export function buildSessions(files: SessionFile[], projectRoots: Record<string, string>, opts: { splitAtOwner?: boolean } = {}): SessionsResult {
	const splitAtOwner = opts.splitAtOwner !== false;
	const byKey = new Map<string, Canonical>();
	const seq: Canonical[] = [];
	files.forEach((f, fileNo) => {
		const project = projectOfCwd(f.cwd, projectRoots);
		f.lines.forEach((line, lineNo) => {
			const e = line.entry;
			if (!e || typeof e.id !== "string" || typeof e.timestamp !== "string") return;
			const key = `${e.id}@${e.timestamp}`;
			const unit = entryUnit(e, { sessionId: f.sessionId, file: f.file, offset: line.offset, ...(project ? { project } : {}) });
			let c = byKey.get(key);
			if (!c) {
				c = { key, entry: e, seq: seq.length, copies: [] };
				byKey.set(key, c);
				seq.push(c);
			}
			c.copies.push({ file: f, line, lineNo, fileNo, ...(unit ? { unit } : {}) });
		});
	});

	// Active branch with rewinds: walk the canonical order; an entry whose parent is on the current
	// branch but is not its leaf cuts the branch back to that parent (entries after it are removed).
	const removals: Removal[] = [];
	const branch: string[] = [];
	const onBranch = new Map<string, number>();
	let unknownParents = 0;
	let rewinds = 0;
	let sideCuts = 0;
	const usageParent = new Map<string, string>();
	const itemIdOf = (c: Canonical) => c.copies.find(x => x.unit)?.unit?.id;
	const idToCanon = new Map<string, Canonical>();
	for (const c of seq) {
		const id = String(c.entry.id);
		idToCanon.set(id, c);
		if (c.entry.type === "title" || c.entry.type === "session") continue;
		const rawParent = typeof c.entry.parentId === "string" ? c.entry.parentId : undefined;
		// model_usage entries are bookkeeping written beside the conversation, often off a stale leaf;
		// they never move the branch, and an entry hanging off one hangs off that one's own parent.
		const parent = rawParent !== undefined ? (usageParent.get(rawParent) ?? rawParent) : undefined;
		if (c.entry.type === "model_usage") {
			if (parent !== undefined) usageParent.set(id, parent);
			continue;
		}
		if (parent !== undefined && onBranch.has(parent) && branch[branch.length - 1] !== parent) {
			const cut = (onBranch.get(parent) ?? 0) + 1;
			const when = c.copies[0]?.line.writeTime ?? "";
			let removed = 0;
			for (const gone of branch.splice(cut)) {
				onBranch.delete(gone);
				const gc = idToCanon.get(gone);
				const gid = gc && itemIdOf(gc);
				if (gid) {
					removals.push({ id: gid, at: when, reason: "branch-rewind" });
					removed++;
				}
			}
			// A cut that drops no indexed entry (only non-unit entries such as tool-start markers) is counted apart.
			if (removed > 0) rewinds++;
			else sideCuts++;
		} else if (parent !== undefined && !onBranch.has(parent)) unknownParents++;
		onBranch.set(id, branch.length);
		branch.push(id);
	}

	// Blocks: a new block at every owner message and at every compaction kept point.
	const keptIds = new Set<string>();
	const keptPoints: SessionsResult["keptPoints"] = [];
	for (const c of seq) {
		if (c.entry.type !== "compaction" || typeof c.entry.firstKeptEntryId !== "string") continue;
		keptIds.add(c.entry.firstKeptEntryId);
		const kept = idToCanon.get(c.entry.firstKeptEntryId);
		keptPoints.push({
			compactionKey: c.key,
			keptKey: kept?.key ?? "",
			keptTime: String(kept?.entry.timestamp ?? ""),
			writtenAt: c.copies[0]?.line.writeTime ?? "",
			sessionRole: c.copies[0]?.file.role ?? "",
		});
	}
	const blocks: Block[] = [];
	const members: Canonical[][] = [];
	for (const c of seq) {
		if (BOOKKEEPING.has(c.entry.type)) continue;
		const owner = splitAtOwner && c.copies[0]?.unit?.kind === "owner";
		const kept = keptIds.has(String(c.entry.id));
		if (members.length === 0 || owner || kept) {
			members.push([]);
			blocks.push({
				id: `b${String(blocks.length).padStart(5, "0")}`,
				availableAt: "",
				start: c.copies[0]?.line.writeTime ?? "",
				entries: 0,
				items: 0,
				chars: 0,
				episodeId: "",
				sessionRole: c.copies[0]?.file.role ?? "",
				startReason: members.length === 0 ? "start" : owner ? "owner" : "kept-point",
			});
		}
		const b = blocks[blocks.length - 1] as Block;
		members[members.length - 1]?.push(c);
		c.blockId = b.id;
		b.entries++;
		b.availableAt = c.copies[0]?.line.writeTime ?? b.availableAt;
	}

	// Episodes: the block's dominant GitLab reference in owner and agent text; else the block itself.
	blocks.forEach((b, i) => {
		const texts = (members[i] ?? []).flatMap(c => {
			const u = c.copies[0]?.unit;
			return u && (u.kind === "owner" || u.kind === "agent") ? [u.text] : [];
		});
		const ref = dominantRef(texts);
		b.episodeId = ref ? `gl:${ref}` : `block:${b.id}`;
	});
	const blockById = new Map(blocks.map(b => [b.id, b]));

	const items: D2Item[] = [];
	for (const c of seq) {
		const primary = c.copies.find(x => x.unit);
		if (!primary?.unit || !c.blockId) continue;
		const b = blockById.get(c.blockId) as Block;
		const u = primary.unit;
		const parentCanon = typeof c.entry.parentId === "string" ? idToCanon.get(c.entry.parentId) : undefined;
		const copies = c.copies.flatMap(x =>
			x.unit ? [{ id: x.unit.id, availableAt: maxIso(b.availableAt, x.line.writeTime), path: x.file.file }] : [],
		);
		const kind = u.kind as D2Item["kind"];
		const base = { title: u.title, text: u.text, kind, project: u.project ?? "" };
		const item: D2Item = {
			id: u.id,
			project: base.project,
			kind,
			availableAt: b.availableAt,
			mentionedAt: String(c.entry.timestamp),
			order: [primary.fileNo, primary.lineNo],
			canonicalKey: c.key,
			blockId: b.id,
			episodeId: b.episodeId,
			title: u.title,
			text: u.text,
			version: itemVersion(base),
			unit: {
				source: "session",
				path: primary.file.file,
				embed: u.embed,
				...(u.links ? { links: u.links } : {}),
				...(u.ts ? { ts: u.ts } : {}),
				...(u.project ? { project: u.project } : {}),
				copies,
			},
			cap: c.entry.type === "custom_message" ? "custom" : u.kind === "tool" ? "tool" : "none",
		};
		const aliases = copies.map(x => x.id).filter(id => id !== u.id);
		if (aliases.length) item.aliases = aliases;
		const pid = parentCanon && itemIdOf(parentCanon);
		if (pid) item.parentId = pid;
		else if (typeof c.entry.parentId === "string") item.parentId = `s:${primary.file.sessionId}/${c.entry.parentId}`;
		items.push(item);
		b.items++;
		b.chars += u.text.length;
	}
	return {
		items,
		removals,
		blocks,
		keptPoints,
		canonical: seq,
		stats: {
			canonicalEntries: seq.length,
			copiedEntries: seq.filter(c => c.copies.length > 1).length,
			rewinds,
			sideCuts,
			rewindRemovals: removals.length,
			unknownParents,
			blocks: blocks.length,
			sessionItems: items.length,
		},
	};
}

// ---------------------------------------------------------------------------
// Library and docs (versioned from git)
// ---------------------------------------------------------------------------

export interface VersionedResult {
	items: D2Item[];
	removals: Removal[];
	commits: Commit[];
}

/** Production draft identity: every field a unit carries into the index or a bundle. */
function draftKey(d: UnitDraft, basis?: string): string {
	return JSON.stringify([d.title, d.text, d.kind, d.project ?? null, d.ts ?? null, d.state ?? null, d.memoryKind ?? null, d.scope ?? null, d.links ?? [], d.anchor ?? null, basis ?? null]);
}

function versionedItems(
	commits: Commit[],
	unitsAt: (c: Commit) => { draft: UnitDraft; basis?: string; blob: string }[],
	kindOf: (d: UnitDraft) => D2Item["kind"],
	removalReason: Removal["reason"],
): VersionedResult {
	const items: D2Item[] = [];
	const removals: Removal[] = [];
	let prev = new Map<string, string>();
	commits.forEach((c, ci) => {
		const now = new Map<string, string>();
		for (const { draft: d, basis, blob } of unitsAt(c)) {
			const key = draftKey(d, basis);
			now.set(d.id, key);
			if (prev.get(d.id) === key) continue;
			const kind = kindOf(d);
			const memory =
				kind === "memory"
					? {
							kind: d.memoryKind ?? "",
							basis: basis ?? "",
							state: d.state ?? "conflicted",
							scope: d.scope ?? "all",
							...(() => {
								const sup = (d.links ?? []).filter(([r]) => r === "supersedes").map(([, t]) => t);
								const by = (d.links ?? []).find(([r]) => r === "superseded-by")?.[1];
								return { ...(sup.length ? { supersedes: sup } : {}), ...(by ? { supersededBy: by } : {}) };
							})(),
						}
					: undefined;
			const base = { title: d.title, text: d.text, kind, project: d.project ?? "", ...(memory ? { memory } : {}) };
			const blockId = `v:${sha(`${d.source}:${d.path}@${blob}`).slice(0, 16)}`;
			items.push({
				id: d.id,
				project: base.project,
				kind,
				availableAt: c.time,
				mentionedAt: d.ts ?? c.time,
				order: [1000 + ci, items.length],
				canonicalKey: `${d.id}@${c.time}`,
				blockId,
				// All versions of one unit are one subject; memory chains are merged later (chainEpisodes).
				episodeId: `unit:${sha(d.id).slice(0, 16)}`,
				title: d.title,
				text: d.text,
				version: itemVersion(base),
				...(memory ? { memory } : {}),
				unit: {
					source: d.source,
					path: d.path,
					kind: d.kind,
					embed: d.embed,
					...(d.anchor !== undefined ? { anchor: d.anchor } : {}),
					...(d.links ? { links: d.links } : {}),
					...(d.ts ? { ts: d.ts } : {}),
					...(d.project ? { project: d.project } : {}),
					...(d.state ? { state: d.state } : {}),
					...(d.memoryKind ? { memoryKind: d.memoryKind } : {}),
					...(d.scope ? { scope: d.scope } : {}),
					...(basis ? { basis } : {}),
				},
				cap: "none",
			});
		}
		for (const id of prev.keys()) if (!now.has(id)) removals.push({ id, at: c.time, reason: removalReason });
		prev = now;
	});
	return { items, removals, commits };
}

/** Library notes production indexes (agent folder and _shared, minus the unindexed ones). */
export function libraryKeep(rel: string): boolean {
	return rel.endsWith(".md") && (rel.startsWith(`${AGENT_FOLDER}/`) || rel.startsWith("_shared/")) && !UNINDEXED.has(rel) && !rel.split("/").some(s => s.startsWith("."));
}

export function buildLibrary(repo: string, work: string): VersionedResult {
	const commits = firstParent(repo, "HEAD");
	const seen = firstSeen(repo, commits);
	const units = (c: Commit) => {
		const dir = path.join(work, "library");
		materialize(repo, c.sha, dir, libraryKeep, seen);
		const lib = new Library({ root: dir, stateDir: path.join(work, "library-state") });
		const rels = [...lib.list(AGENT_FOLDER, { recursive: true, ext: ".md" }), ...lib.list("_shared", { recursive: true, ext: ".md" })].filter(r => !UNINDEXED.has(r));
		const blobs = Bun.spawnSync(["git", "--git-dir", repo, "ls-tree", "-r", c.sha], { stdout: "pipe" }).stdout.toString();
		const blobOf = new Map(blobs.split("\n").filter(Boolean).map(l => [l.slice(l.indexOf("\t") + 1), l.split(" ")[2]?.split("\t")[0] ?? ""]));
		return rels.flatMap(rel => {
			const note = lib.read(rel);
			if (!note) return [];
			const basis = note.error ? undefined : MEMORY_BASES.find(b => b === note.fm?.basis);
			return noteUnits(note, rel, AGENT_FOLDER).map(draft => ({ draft, ...(basis && draft.kind === "memory" ? { basis } : {}), blob: blobOf.get(rel) ?? "" }));
		});
	};
	return versionedItems(commits, units, d => (d.kind === "memory" ? "memory" : "note"), "library-removal");
}

export function buildDocs(project: string, repo: string, ref: string, globs: string[], work: string): VersionedResult {
	const commits = firstParent(repo, ref);
	const seen = firstSeen(repo, commits);
	const keep = globKeep(globs);
	const units = (c: Commit) => {
		const dir = path.join(work, `docs-${project}`);
		const rels = materialize(repo, c.sha, dir, keep, seen);
		const blobs = Bun.spawnSync(["git", "--git-dir", repo, "ls-tree", "-r", c.sha], { stdout: "pipe" }).stdout.toString();
		const blobOf = new Map(blobs.split("\n").filter(Boolean).map(l => [l.slice(l.indexOf("\t") + 1), l.split(" ")[2]?.split("\t")[0] ?? ""]));
		return rels.flatMap(rel => docUnits(project, dir, rel).map(draft => ({ draft, blob: blobOf.get(rel) ?? "" })));
	};
	return versionedItems(commits, units, () => "doc", "deleted");
}

/** Memory chains (supersession, by note name) as episodes: every version of the memories of a chain of 2+ notes shares `mem:<hash>`. Returns the chained item count. */
export function chainEpisodes(items: D2Item[]): number {
	const memories = items.filter(i => i.kind === "memory");
	const byTitle = new Map<string, string>();
	for (const m of memories) byTitle.set(m.title, m.id);
	const parent = new Map<string, string>();
	const find = (x: string): string => {
		let r = x;
		while (parent.has(r) && parent.get(r) !== r) r = parent.get(r) as string;
		return r;
	};
	const union = (a: string, b: string) => {
		const [ra, rb] = [find(a), find(b)];
		if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
	};
	for (const m of memories) {
		for (const t of [...(m.memory?.supersedes ?? []), ...(m.memory?.supersededBy ? [m.memory.supersededBy] : [])]) {
			const other = byTitle.get(t);
			if (other) union(m.id, other);
		}
	}
	const members = new Map<string, Set<string>>();
	for (const m of memories) {
		const root = find(m.id);
		const set = members.get(root) ?? new Set<string>();
		set.add(m.id);
		members.set(root, set);
	}
	let chained = 0;
	for (const m of memories) {
		const root = find(m.id);
		if ((members.get(root)?.size ?? 0) > 1) {
			m.episodeId = `mem:${sha(root).slice(0, 12)}`;
			chained++;
		}
	}
	return chained;
}

// ---------------------------------------------------------------------------
// Automatic-recall queries (§4.6)
// ---------------------------------------------------------------------------

export interface AutoQuery {
	queryId: string;
	canonicalKey: string;
	itemId: string;
	text: string;
	now: string;
	project: string;
	/** The asking conversation (session id of the file the message was first written in). */
	excludeSessionId: string;
	/** Kept point time of the latest compaction of that conversation written before `now` (production's in-view start). */
	excludeSessionSince?: string;
	/** Canonical keys of the conversation's entries in view at `now` (kept point → now). */
	visibleKeys: string[];
	split: "diagnostic";
}

export function autoQueries(s: SessionsResult, project: string): AutoQuery[] {
	const out: AutoQuery[] = [];
	const owners = s.items.filter(i => i.kind === "owner");
	for (const it of owners) {
		const c = s.canonical.find(x => x.key === it.canonicalKey) as Canonical;
		const asking = c.copies[0]?.file;
		const now = String(c.entry.timestamp);
		let since: string | undefined;
		let sinceKey: string | undefined;
		for (const k of s.keptPoints) {
			if (Date.parse(k.writtenAt) < Date.parse(now)) {
				since = k.keptTime;
				sinceKey = k.keptKey;
			}
		}
		const startSeq = sinceKey ? (s.canonical.find(x => x.key === sinceKey)?.seq ?? 0) : 0;
		const visibleKeys = s.canonical
			.filter(x => x.seq >= startSeq && x.seq < c.seq && x.copies.some(y => y.unit))
			.map(x => x.key);
		out.push({
			queryId: `d2auto-${String(out.length).padStart(3, "0")}`,
			canonicalKey: it.canonicalKey,
			itemId: it.id,
			text: it.text.slice(0, 2000),
			now,
			project,
			excludeSessionId: asking?.sessionId ?? "",
			...(since ? { excludeSessionSince: since } : {}),
			visibleKeys,
			split: "diagnostic",
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function capStats(items: D2Item[], toolCaps: number[], customCaps: number[]) {
	const sizes = (cls: CapClass) => items.filter(i => i.cap === cls).map(i => i.text.length).sort((a, b) => a - b);
	const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] ?? 0;
	const describe = (a: number[]) => ({ n: a.length, total: a.reduce((s, x) => s + x, 0), p50: pct(a, 0.5), p90: pct(a, 0.9), p99: pct(a, 0.99), max: a[a.length - 1] ?? 0 });
	const other = items.filter(i => i.cap === "none").reduce((s, i) => s + i.text.length, 0);
	const grid = [];
	for (const tc of toolCaps)
		for (const cc of customCaps) {
			const t = sizes("tool").reduce((s, x) => s + Math.min(x, tc), 0);
			const c = sizes("custom").reduce((s, x) => s + Math.min(x, cc), 0);
			grid.push({ toolCap: tc, customCap: cc, chars: other + t + c, cutItems: sizes("tool").filter(x => x > tc).length + sizes("custom").filter(x => x > cc).length });
		}
	return { tool: describe(sizes("tool")), custom: describe(sizes("custom")), otherChars: other, grid };
}

if (import.meta.main) {
	const P = privateRoot();
	const D2 = path.join(P, "d2-pm");
	const manifest = JSON.parse(fs.readFileSync(assertPrivate(path.join(D2, "raw/manifest.json")), "utf8")) as {
		files: { role: string; dst: string }[];
		repos: Record<string, { dst: string; ref?: string }>;
		docRepos: Record<string, { path: string; ref: string; docs: string[] }>;
		libraryUncommitted: string[];
	};
	const out = ensurePrivateDir(path.join(D2, "corpus"));
	const work = ensurePrivateDir(path.join(D2, "work"));
	const roots = Object.fromEntries(Object.entries(manifest.docRepos).map(([id, r]) => [id, fs.realpathSync(r.path)]));
	const sessionFiles = ["old-pm", "pm-v2"].map(role => readSession(role, manifest.files.find(f => f.role === role)?.dst ?? ""));
	const sessions = buildSessions(sessionFiles, roots);
	const library = buildLibrary(manifest.repos.library?.dst ?? "", work);
	const docs = Object.entries(manifest.docRepos).map(([id, r]) => buildDocs(id, manifest.repos[`docs:${id}`]?.dst ?? "", r.ref, r.docs, work));
	const items: D2Item[] = [...sessions.items, ...library.items, ...docs.flatMap(d => d.items)];
	const chained = chainEpisodes(items);
	items.sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt) || a.order[0] - b.order[0] || a.order[1] - b.order[1]);
	const removals = [...sessions.removals, ...library.removals, ...docs.flatMap(d => d.removals)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	const queries = autoQueries(sessions, loadSources().currentProject);
	writePrivate(path.join(out, "items.jsonl"), `${items.map(i => JSON.stringify(i)).join("\n")}\n`);
	writePrivate(path.join(out, "removals.json"), JSON.stringify(removals, null, 1));
	writePrivate(path.join(out, "blocks.json"), JSON.stringify(sessions.blocks, null, 1));
	writePrivate(path.join(out, "keptpoints.json"), JSON.stringify(sessions.keptPoints, null, 1));
	writePrivate(path.join(out, "auto-queries.json"), JSON.stringify(queries, null, 1));
	writePrivate(
		path.join(out, "sessions.json"),
		JSON.stringify(sessionFiles.map(f => ({ role: f.role, file: f.file, sessionId: f.sessionId, cwd: f.cwd, headerTime: f.headerTime, lines: f.lines.length })), null, 1),
	);
	const episodes = new Map<string, number>();
	for (const b of sessions.blocks) episodes.set(b.episodeId, (episodes.get(b.episodeId) ?? 0) + 1);
	const stats = {
		builtAt: new Date().toISOString(),
		sessions: sessions.stats,
		window: { start: sessionFiles[0]?.headerTime, end: sessions.blocks[sessions.blocks.length - 1]?.availableAt },
		items: { total: items.length, byKind: Object.fromEntries([...new Set(items.map(i => i.kind))].map(k => [k, items.filter(i => i.kind === k).length])) },
		chars: { total: items.reduce((s, i) => s + i.text.length, 0) },
		library: { commits: library.commits, items: library.items.length, removals: library.removals.length, uncommittedOmitted: manifest.libraryUncommitted },
		docs: Object.fromEntries(Object.keys(manifest.docRepos).map((id, i) => [id, { commits: docs[i]?.commits.length, items: docs[i]?.items.length, removals: docs[i]?.removals.length }])),
		episodes: {
			sessionBlocks: sessions.blocks.length,
			distinct: episodes.size,
			gitlab: [...episodes.keys()].filter(k => k.startsWith("gl:")).length,
			gitlabBlocks: sessions.blocks.filter(b => b.episodeId.startsWith("gl:")).length,
			memoryChainItems: chained,
		},
		queries: {
			auto: queries.length,
			afterLocal0915: queries.filter(q => Date.parse(q.now) > Date.parse("2026-12-12T15:15:00Z")).length,
			afterUtc0915: queries.filter(q => Date.parse(q.now) > Date.parse("2026-12-12T09:15:00Z")).length,
		},
		caps: capStats(items, [1000, 2000, 4000, 8000, Number.MAX_SAFE_INTEGER], [3000, 6000, 12000, Number.MAX_SAFE_INTEGER]),
	};
	writePrivate(path.join(out, "stats.json"), JSON.stringify(stats, null, 1));
	console.log(JSON.stringify({ ...stats, caps: { tool: stats.caps.tool, custom: stats.caps.custom } }, null, 1));
}
