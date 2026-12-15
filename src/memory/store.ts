/**
 * The memory writer: one memory per Markdown note under `<agentFolder>/Memory`,
 * its lifecycle in front matter (see docs/design.md, "Memory note").
 *
 * Invariants:
 * - Observed memories start as `candidate`; owner statements start `active`.
 * - A correction never edits the old note's text: a new note supersedes it and
 *   the old one is kept as `superseded` with `superseded_by`.
 * - A note the owner edited is never rewritten except by an explicit state
 *   change on that note, which keeps the owner's body and every other field.
 * - A note whose front matter cannot be read (or holds invalid values) is
 *   listed as `conflicted` with the reason; that state exists only in memory,
 *   the file is never touched.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	MEMORY_BASES,
	MEMORY_KINDS,
	MEMORY_STATES,
	type MemoryBasis,
	type MemoryFrontMatter,
	type MemoryKind,
	type MemoryNote,
	type MemoryState,
	type RememberInput,
} from "../core/types";
import { wikiTarget } from "../library/frontmatter";
import { type Library, type NoteFile, normalizeRel, slugTitle } from "../library/notes";
import { withLibraryWrite } from "../library/write-lock";

/** A memory note as read, with what is needed to rewrite it safely. */
interface Entry {
	note: MemoryNote;
	file: NoteFile;
	/** Why the front matter cannot be used (unreadable or invalid); the note is then `conflicted`. */
	problem?: string;
}

/** Ids and lower-cased titles already used in the Memory folder. */
interface Known {
	ids: Set<string>;
	titles: Set<string>;
}

/** Front matter keys that mark a note as a memory note. */
const MEMORY_KEYS = ["id", "kind", "basis", "state"];
const SCOPE_RE = /^(all|project:\S+)$/;
const DOC_SOURCE_RE = /^doc:(.+)@sha256:([0-9a-fA-F]+)$/;
const TITLE_MAX = 70;

function isoSeconds(d: Date): string {
	return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function stringList(value: unknown): string[] | undefined {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return undefined;
	const out = value.filter((v): v is string => typeof v === "string");
	return out.length > 0 ? out : undefined;
}

function timeString(value: unknown, fallback: string): string {
	if (typeof value === "string" && value !== "") return value;
	if (value instanceof Date && !Number.isNaN(value.getTime())) return isoSeconds(value);
	return fallback;
}

/** Statement = paragraphs before the first `Why:` paragraph; why = that paragraph's text. */
function splitBody(body: string): { statement: string; why?: string } {
	const paragraphs = body.trim().split(/\n[ \t]*\n/);
	const at = paragraphs.findIndex((p) => /^Why:/.test(p.trimStart()));
	if (at < 0) return { statement: body.trim() };
	const statement = paragraphs.slice(0, at).join("\n\n").trim();
	const why = (paragraphs[at] ?? "").trimStart().replace(/^Why:\s*/, "").trim();
	return why === "" ? { statement } : { statement, why };
}

/**
 * Compact one-paragraph text of a memory for the model:
 * `[decision · owner-explicit · project:acme-api] Statement. Why: reason`.
 * The state is shown after the scope when it is not `active`.
 */
export function renderMemory(note: MemoryNote): string {
	const tags = [note.fm.kind, note.fm.basis, note.fm.scope];
	if (note.fm.state !== "active") tags.push(note.fm.state);
	const flat = (s: string): string => s.replace(/\s+/g, " ").trim();
	let text = `[${tags.join(" · ")}] ${flat(note.statement)}`;
	if (note.why) text += ` Why: ${flat(note.why)}`;
	return text;
}

/** Reads and writes memory notes of one agent through a `Library`. */
export class MemoryStore {
	private readonly lib: Library;
	private readonly dir: string;
	private readonly now: () => Date;
	/** Ids and lower-cased titles from the last full scan plus those reserved since. */
	private known: Known | undefined;
	private lease?: symbol;

	constructor(lib: Library, opts: { agentFolder: string; now?: () => Date }) {
		const folder = normalizeRel(opts.agentFolder);
		if (folder === "") throw new Error("agentFolder must not be the library root");
		this.lib = lib;
		this.dir = `${folder}/Memory`;
		this.now = opts.now ?? (() => new Date());
	}

	/**
	 * Memory notes, in path order. `states` keeps only those states.
	 * `project` keeps scope `project:<project>` and, unless
	 * `includeAllScope === false`, scope `all`.
	 */
	list(filter: { states?: MemoryState[]; project?: string; includeAllScope?: boolean } = {}): MemoryNote[] {
		const states = filter.states ? new Set(filter.states) : undefined;
		const out: MemoryNote[] = [];
		for (const { note } of this.scan().entries) {
			if (states && !states.has(note.fm.state)) continue;
			if (filter.project !== undefined) {
				const ok = note.fm.scope === `project:${filter.project}` || (filter.includeAllScope !== false && note.fm.scope === "all");
				if (!ok) continue;
			}
			out.push(note);
		}
		return out;
	}

	/** Find a memory by id, library-relative path, title or `[[title]]`; undefined when none or ambiguous. */
	get(ref: string): MemoryNote | undefined {
		return this.find(ref)?.note;
	}

	/**
	 * Write a new memory. `basis: observed` makes a `candidate`, any other basis
	 * an `active` memory. Every note in `input.supersedes` becomes `superseded`
	 * (body kept) with `superseded_by` linking the new note. Throws on invalid
	 * input or an unknown/unwritable superseded note, before writing anything.
	 */
	remember(input: RememberInput): MemoryNote {
		return withLibraryWrite(this.lib.root, lease => {
			// A different writer may have reserved a title since the previous batch.
			if (this.lease !== lease) this.known = undefined;
			this.lease = lease;
			return this.create(input);
		});
	}

	private create(input: RememberInput): MemoryNote {
		const statement = typeof input.statement === "string" ? input.statement.trim() : "";
		if (statement === "") throw new Error("memory statement is empty");
		if (!oneOf(input.kind, MEMORY_KINDS)) throw new Error(`memory kind must be one of ${MEMORY_KINDS.join(", ")}; got ${String(input.kind)}`);
		if (!oneOf(input.basis, MEMORY_BASES)) throw new Error(`memory basis must be one of ${MEMORY_BASES.join(", ")}; got ${String(input.basis)}`);
		if (typeof input.scope !== "string" || !SCOPE_RE.test(input.scope)) {
			throw new Error(`memory scope must be "all" or "project:<id>"; got ${String(input.scope)}`);
		}
		const old = this.supersededEntries(input.supersedes ?? []);

		const stamp = isoSeconds(this.now());
		const day = stamp.slice(0, 10);
		const { title, rel, id } = this.reserve(`${day} ${slugTitle(input.title?.trim() || statement, TITLE_MAX)}`, day.replace(/-/g, ""));
		const fm: MemoryFrontMatter = {
			id,
			kind: input.kind,
			basis: input.basis,
			state: input.basis === "observed" ? "candidate" : "active",
			scope: input.scope,
			created: stamp,
			updated: stamp,
		};
		if (old.length > 0) fm.supersedes = old.map((e) => `[[${titleOf(e.note.path)}]]`);
		const sources = stringList(input.sources);
		if (sources) fm.sources = sources;
		const about = stringList(input.about);
		if (about) fm.about = about;
		if (typeof input.quote === "string" && input.quote.trim() !== "") fm.quote = input.quote.trim();

		const why = typeof input.why === "string" ? input.why.trim().replace(/\n[ \t]*\n+/g, "\n") : "";
		const body = why === "" ? statement : `${statement}\n\nWhy: ${why}`;
		const written = this.toEntry(this.lib.write(rel, { ...fm }, body));
		for (const e of old) this.patchState(e, "superseded", { supersededBy: `[[${title}]]` }, stamp);
		return written.note;
	}

	/**
	 * Record a correction: a new memory superseding `ref`. Kind, scope and
	 * `about` default to the old note's; basis defaults to `owner-explicit`.
	 */
	correct(
		ref: string,
		input: { statement: string; why?: string; basis?: MemoryBasis; sources?: string[]; kind?: MemoryKind },
	): MemoryNote {
		return this.lib.batch(() => this.correctLocked(ref, input));
	}

	private correctLocked(ref: string, input: Parameters<MemoryStore["correct"]>[1]): MemoryNote {
		const old = this.require(ref);
		const remember: RememberInput = {
			statement: input.statement,
			kind: input.kind ?? old.note.fm.kind,
			scope: old.note.fm.scope,
			basis: input.basis ?? "owner-explicit",
			supersedes: [old.note.path],
		};
		if (input.why !== undefined) remember.why = input.why;
		if (input.sources !== undefined) remember.sources = input.sources;
		if (old.note.fm.about) remember.about = old.note.fm.about;
		return this.remember(remember);
	}

	/**
	 * Change a memory's state (explicit, so also on an owner-edited note).
	 * Only `state`, `updated`, `reason` (set to `reason`, or removed) and
	 * `superseded_by` (removed unless the state stays `superseded`) change;
	 * the body and every other field are kept as they are.
	 */
	setState(ref: string, state: MemoryState, reason?: string): MemoryNote {
		return this.lib.batch(() => this.setStateLocked(ref, state, reason));
	}

	private setStateLocked(ref: string, state: MemoryState, reason?: string): MemoryNote {
		if (!oneOf(state, MEMORY_STATES)) throw new Error(`memory state must be one of ${MEMORY_STATES.join(", ")}; got ${String(state)}`);
		const entry = this.require(ref);
		this.assertWritable(entry);
		const options: { reason?: string; supersededBy?: string } = {};
		if (reason !== undefined && reason.trim() !== "") options.reason = reason.trim();
		const kept = entry.file.fm?.superseded_by;
		if (state === "superseded" && typeof kept === "string") options.supersededBy = kept;
		return this.patchState(entry, state, options, isoSeconds(this.now()));
	}

	/**
	 * Check `doc:<path>@sha256:<hex>` sources of active and candidate memories.
	 * `currentHash(path)` returns the document's sha256 now, null when the
	 * document is gone, undefined when it cannot be checked. A changed or gone
	 * document makes the memory `unsupported` (reason names the documents);
	 * undefined leaves it alone. Owner-edited notes are not touched (the owner's
	 * version wins). Returns the notes that changed, as written.
	 */
	validateSources(currentHash: (docRef: string) => string | null | undefined): MemoryNote[] {
		return this.lib.batch(() => this.validateLocked(currentHash));
	}

	private validateLocked(currentHash: (docRef: string) => string | null | undefined): MemoryNote[] {
		const changed: MemoryNote[] = [];
		const stamp = isoSeconds(this.now());
		for (const entry of this.scan().entries) {
			const { note } = entry;
			if (entry.problem !== undefined || note.ownerEdited) continue;
			if (note.fm.state !== "active" && note.fm.state !== "candidate") continue;
			const problems: string[] = [];
			for (const source of note.fm.sources ?? []) {
				const m = DOC_SOURCE_RE.exec(source);
				if (!m) continue;
				const doc = m[1] ?? "";
				const current = currentHash(doc);
				if (current === undefined) continue;
				if (current === null) problems.push(`source document is gone: ${doc}`);
				else if (current.toLowerCase() !== (m[2] ?? "").toLowerCase()) problems.push(`source document changed: ${doc}`);
			}
			if (problems.length > 0) changed.push(this.patchState(entry, "unsupported", { reason: problems.join("; ") }, stamp));
		}
		return changed;
	}

	/**
	 * Read the Memory folder. Files without front matter, or whose front
	 * matter has none of id/kind/basis/state, are not memories and are skipped.
	 */
	private scan(): { entries: Entry[]; known: Known } {
		const entries: Entry[] = [];
		const titles = new Set<string>();
		for (const rel of this.lib.list(this.dir, { recursive: true })) {
			titles.add(titleOf(rel).toLowerCase());
			if (!rel.endsWith(".md")) continue;
			const file = this.lib.read(rel);
			if (!file) continue;
			const fm = file.fm;
			if (file.error === undefined && !(fm && MEMORY_KEYS.some((k) => k in fm))) continue;
			entries.push(this.toEntry(file));
		}
		const known: Known = { ids: new Set(entries.map((e) => e.note.fm.id)), titles };
		this.known = known;
		return { entries, known };
	}

	/** Parse a memory note file; unusable front matter gives a `conflicted` entry with the problem. */
	private toEntry(file: NoteFile): Entry {
		const raw = file.fm;
		const fallbackTime = isoSeconds(new Date(file.mtimeMs));
		const { statement, why } = splitBody(file.body);
		const ownerEdited = this.lib.ownerEdited(file.rel);
		const build = (fm: MemoryFrontMatter, problem?: string): Entry => {
			const note: MemoryNote = { path: file.rel, fm, statement, body: file.body, hash: file.hash, ownerEdited };
			if (why !== undefined) note.why = why;
			return problem === undefined ? { note, file } : { note, file, problem };
		};
		const conflicted = (problem: string, r: Record<string, unknown>): Entry =>
			build(
				{
					id: typeof r.id === "string" && r.id !== "" ? r.id : file.rel,
					kind: oneOf(r.kind, MEMORY_KINDS) ? r.kind : "context",
					basis: oneOf(r.basis, MEMORY_BASES) ? r.basis : "observed",
					state: "conflicted",
					scope: typeof r.scope === "string" && SCOPE_RE.test(r.scope) ? r.scope : "all",
					created: timeString(r.created, fallbackTime),
					updated: timeString(r.updated, fallbackTime),
					reason: problem,
				},
				problem,
			);

		if (!raw) return conflicted(`front matter unreadable: ${file.error ?? "missing"}`, {});

		const invalid: string[] = [];
		if (typeof raw.id !== "string" || raw.id === "") invalid.push("id is missing");
		if (!oneOf(raw.kind, MEMORY_KINDS)) invalid.push(`kind ${JSON.stringify(raw.kind ?? null)} is not one of ${MEMORY_KINDS.join(", ")}`);
		if (!oneOf(raw.basis, MEMORY_BASES)) invalid.push(`basis ${JSON.stringify(raw.basis ?? null)} is not one of ${MEMORY_BASES.join(", ")}`);
		if (!oneOf(raw.state, MEMORY_STATES)) invalid.push(`state ${JSON.stringify(raw.state ?? null)} is not one of ${MEMORY_STATES.join(", ")}`);
		if (typeof raw.scope !== "string" || !SCOPE_RE.test(raw.scope)) invalid.push(`scope ${JSON.stringify(raw.scope ?? null)} is not "all" or "project:<id>"`);
		if (invalid.length > 0) return conflicted(`front matter invalid: ${invalid.join("; ")}`, raw);

		const fm: MemoryFrontMatter = {
			id: raw.id as string,
			kind: raw.kind as MemoryKind,
			basis: raw.basis as MemoryBasis,
			state: raw.state as MemoryState,
			scope: raw.scope as string,
			created: timeString(raw.created, fallbackTime),
			updated: timeString(raw.updated, fallbackTime),
		};
		const lists = { supersedes: stringList(raw.supersedes), sources: stringList(raw.sources), about: stringList(raw.about), tags: stringList(raw.tags) };
		for (const [k, v] of Object.entries(lists)) if (v) fm[k as keyof typeof lists] = v;
		for (const k of ["superseded_by", "quote", "reason"] as const) {
			const v = raw[k];
			if (typeof v === "string" && v !== "") fm[k] = v;
		}
		return build(fm);
	}

	/** Resolve a ref: id, then path, then title (exact, then case-insensitive); undefined when none or ambiguous. */
	private find(ref: string): Entry | undefined {
		const t = wikiTarget(ref).trim();
		if (t === "") return undefined;
		const all = this.scan().entries;
		const unique = (hits: Entry[]): Entry | undefined | null => (hits.length === 1 ? hits[0] : hits.length > 1 ? null : undefined);
		const tries: ((e: Entry) => boolean)[] = [
			(e) => e.note.fm.id === t,
			(e) => e.note.path === t || e.note.path === `${t}.md`,
			(e) => titleOf(e.note.path) === t || e.note.path.endsWith(`/${t}.md`) || e.note.path.endsWith(`/${t}`),
			(e) => titleOf(e.note.path).toLowerCase() === t.toLowerCase(),
		];
		for (const test of tries) {
			const hit = unique(all.filter(test));
			if (hit === null) return undefined;
			if (hit) return hit;
		}
		return undefined;
	}

	private require(ref: string): Entry {
		const entry = this.find(ref);
		if (!entry) throw new Error(`no memory matches ${JSON.stringify(ref)} (or several do; use its id)`);
		return entry;
	}

	private assertWritable(entry: Entry): void {
		if (entry.problem !== undefined) {
			throw new Error(`memory note ${entry.note.path} cannot be changed until its front matter is fixed by hand (${entry.problem})`);
		}
	}

	private supersededEntries(refs: readonly string[]): Entry[] {
		const out = new Map<string, Entry>();
		for (const ref of refs) {
			const entry = this.require(ref);
			this.assertWritable(entry);
			if (entry.note.fm.state === "superseded") {
				const by = entry.note.fm.superseded_by ? ` by ${entry.note.fm.superseded_by}` : "";
				throw new Error(`memory ${titleOf(entry.note.path)} is already superseded${by}; supersede the newer note instead`);
			}
			out.set(entry.note.path, entry);
		}
		return [...out.values()];
	}

	/** Rewrite only the lifecycle fields of a note's own front matter, keeping its body and other fields. */
	private patchState(entry: Entry, state: MemoryState, opts: { reason?: string; supersededBy?: string }, stamp: string): MemoryNote {
		const fm: Record<string, unknown> = { ...entry.file.fm };
		fm.state = state;
		fm.updated = stamp;
		if (opts.reason !== undefined) fm.reason = opts.reason;
		else delete fm.reason;
		if (state === "superseded" && opts.supersededBy !== undefined) fm.superseded_by = opts.supersededBy;
		else delete fm.superseded_by;
		return this.toEntry(this.lib.write(entry.note.path, fm, entry.file.body)).note;
	}

	/**
	 * Reserve the first free title `<base>`, `<base> 2`, ... in the Memory
	 * folder (case-insensitive, as wikilinks are) and a fresh id.
	 */
	private reserve(base: string, yyyymmdd: string): { title: string; rel: string; id: string } {
		const known = this.known ?? this.scan().known;
		let title = base;
		let rel = `${this.dir}/${title}.md`;
		for (let n = 2; known.titles.has(title.toLowerCase()) || fs.existsSync(this.lib.abs(rel)); n++) {
			title = `${base} ${n}`;
			rel = `${this.dir}/${title}.md`;
		}
		let id = `m-${yyyymmdd}-${crypto.randomBytes(3).toString("hex")}`;
		while (known.ids.has(id)) id = `m-${yyyymmdd}-${crypto.randomBytes(3).toString("hex")}`;
		known.titles.add(title.toLowerCase());
		known.ids.add(id);
		return { title, rel, id };
	}
}

/** Note title: file name without extension. */
function titleOf(rel: string): string {
	return path.posix.basename(rel).replace(/\.md$/, "");
}
