/**
 * The library: a folder of plain Markdown notes with YAML front matter.
 *
 * Writes are atomic (temp file in the same folder, fsync, rename). Every
 * write records the sha256 of the bytes written in a ledger
 * (`<stateDir>/written-hashes.json`), so a later read can tell whether the
 * owner changed the file since (`ownerEdited`). Paths are library-relative
 * with forward slashes; a path that escapes the root is rejected.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LibraryReader } from "../core/types";
import { parseFrontMatter, serializeNote, wikiTarget } from "./frontmatter";
import { ensureGitignore } from "./git";
import { withLibraryWrite } from "./write-lock";

export interface NoteFile {
	/** Library-relative path, forward slashes. */
	rel: string;
	/** Absolute path on disk. */
	abs: string;
	fm: Record<string, unknown> | null;
	body: string;
	/** sha256 (hex) of the file bytes. */
	hash: string;
	/** Set when the note has front matter that cannot be read. */
	error?: string;
	mtimeMs: number;
}

/** sha256 of a string (UTF-8) or bytes, as lowercase hex. */
export function sha256(data: string | Uint8Array): string {
	return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * A title that is safe as a file name and inside a `[[wikilink]]`: keeps
 * spaces and case, removes `[]#^|\/:*?"<>` and control characters, collapses
 * whitespace, drops leading dots and trailing dots/spaces, and cuts at a word
 * boundary to at most `maxLen` characters. Never empty ("Untitled").
 */
export function slugTitle(text: string, maxLen = 80): string {
	let s = text
		.replace(/[[\]#^|\\/:*?"<>\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+/, "")
		.trim();
	const chars = Array.from(s);
	if (chars.length > maxLen) {
		const cut = chars.slice(0, maxLen).join("");
		const space = cut.lastIndexOf(" ");
		s = space >= maxLen / 2 ? cut.slice(0, space) : cut;
	}
	s = s.replace(/[\s.,;:!?-]+$/, "");
	return s === "" ? "Untitled" : s;
}

/**
 * Normalize a library-relative path: forward slashes, no `.` segments, no
 * leading `./` or trailing `/`. "" is the root. Throws when the path is
 * absolute or escapes the root.
 */
export function normalizeRel(rel: string): string {
	if (rel.includes("\0")) throw new Error(`library path contains a NUL byte: ${JSON.stringify(rel)}`);
	if (path.isAbsolute(rel) || rel.startsWith("/")) throw new Error(`library path must be relative: ${rel}`);
	const norm = path.posix.normalize(rel);
	if (norm === "." || norm === "./") return "";
	if (norm === ".." || norm.startsWith("../")) throw new Error(`library path escapes the library: ${rel}`);
	return norm.replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Write a file atomically: temp file in the same folder, fsync, rename. Creates parent folders. */
function writeAtomic(abs: string, data: string | Uint8Array): void {
	const dir = path.dirname(abs);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
	const fd = fs.openSync(tmp, "wx", 0o644);
	try {
		fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
		fs.fsyncSync(fd);
	} catch (err) {
		fs.closeSync(fd);
		fs.rmSync(tmp, { force: true });
		throw err;
	}
	fs.closeSync(fd);
	try {
		fs.renameSync(tmp, abs);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

function isMissing(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The written-hash ledger: rel -> sha256 of the bytes this library last wrote.
 * Shared by every process using the same state folder: it is re-read when the
 * file changed on disk, and unsaved entries are merged into the latest disk
 * version before saving.
 */
class WrittenLedger {
	private data: Record<string, string> = {};
	private loaded = false;
	private stamp: string | undefined;
	private readonly unsaved = new Map<string, string>();

	constructor(private readonly file: string) {}

	get(rel: string): string | undefined {
		this.refresh();
		return this.data[rel];
	}

	set(rel: string, hash: string): void {
		this.refresh();
		this.data[rel] = hash;
		this.unsaved.set(rel, hash);
	}

	save(): void {
		if (this.unsaved.size === 0) return;
		this.refresh();
		writeAtomic(this.file, `${JSON.stringify(this.data, null, "\t")}\n`);
		this.stamp = this.diskStamp();
		this.unsaved.clear();
	}

	private diskStamp(): string | undefined {
		try {
			const st = fs.statSync(this.file);
			return `${st.mtimeMs}:${st.size}:${st.ino}`;
		} catch (err) {
			if (isMissing(err)) return undefined;
			throw err;
		}
	}

	/** Re-read the file when it changed on disk; a file that is not a JSON map reads as empty (every file then counts as owner-edited). */
	private refresh(): void {
		const stamp = this.diskStamp();
		if (this.loaded && stamp === this.stamp) return;
		const disk: Record<string, string> = {};
		if (stamp !== undefined) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
			} catch {
				parsed = undefined;
			}
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") disk[k] = v;
			}
		}
		for (const [k, v] of this.unsaved) disk[k] = v;
		this.data = disk;
		this.stamp = stamp;
		this.loaded = true;
	}
}

const BASENAME_INDEX_TTL_MS = 1000;

/**
 * A folder of Markdown notes. Implements `LibraryReader` for the brain.
 *
 * Invariants: every path argument is library-relative and stays inside the
 * root (else the call throws); `write`/`append` never leave a partial file;
 * nothing is written to disk by construction or by reads.
 */
export class Library implements LibraryReader {
	readonly root: string;
	private readonly ledger: WrittenLedger;
	private batchDepth = 0;
	private basenameIndex: { at: number; byName: Map<string, string[]> } | undefined;

	constructor(opts: { root: string; stateDir?: string }) {
		this.root = path.resolve(opts.root);
		const stateDir = opts.stateDir ? path.resolve(opts.stateDir) : path.join(this.root, ".omp-bots");
		this.ledger = new WrittenLedger(path.join(stateDir, "written-hashes.json"));
	}

	/** Absolute path of a library-relative path (throws when it escapes the root). */
	abs(rel: string): string {
		const norm = normalizeRel(rel);
		return norm === "" ? this.root : path.join(this.root, ...norm.split("/"));
	}

	/** Read and parse a note; undefined when it does not exist or is not a file. */
	read(rel: string): NoteFile | undefined {
		const norm = normalizeRel(rel);
		const abs = this.abs(norm);
		let bytes: Buffer;
		let mtimeMs: number;
		try {
			const st = fs.statSync(abs);
			if (!st.isFile()) return undefined;
			bytes = fs.readFileSync(abs);
			mtimeMs = st.mtimeMs;
		} catch (err) {
			if (isMissing(err)) return undefined;
			throw err;
		}
		return this.noteFrom(norm, abs, bytes, mtimeMs);
	}

	/**
	 * Write a note (front matter + body) atomically, creating folders as
	 * needed, and record the written hash: `ownerEdited(rel)` is false after.
	 */
	write(rel: string, fm: Record<string, unknown> | null, body: string): NoteFile {
		const norm = normalizeRel(rel);
		if (norm === "") throw new Error("cannot write the library root");
		return withLibraryWrite(this.root, () => this.put(norm, serializeNote(fm, body), true));
	}

	/**
	 * Append text to the end of a note (raw, so a broken front matter is left
	 * as it is), adding a line break before it when needed. Creates the note
	 * with `fmIfNew` when missing. A note the owner had edited stays marked as
	 * owner-edited.
	 */
	append(rel: string, text: string, fmIfNew?: Record<string, unknown>): NoteFile {
		const norm = normalizeRel(rel);
		if (norm === "") throw new Error("cannot write the library root");
		return withLibraryWrite(this.root, () => this.appendLocked(norm, text, fmIfNew));
	}

	private appendLocked(norm: string, text: string, fmIfNew?: Record<string, unknown>): NoteFile {
		const existing = this.read(norm);
		if (!existing) return this.put(norm, serializeNote(fmIfNew ?? null, text), true);
		const raw = fs.readFileSync(existing.abs, "utf8");
		const sep = raw === "" || raw.endsWith("\n") ? "" : "\n";
		const tail = text.endsWith("\n") ? text : `${text}\n`;
		const wasOurs = !this.ownerEdited(norm);
		return this.put(norm, raw + sep + tail, wasOurs);
	}

	/**
	 * True when the file exists and its bytes differ from what this library
	 * last wrote there, or when it exists and this library never wrote it.
	 * False for a missing file.
	 */
	ownerEdited(rel: string): boolean {
		const norm = normalizeRel(rel);
		let bytes: Buffer;
		try {
			bytes = fs.readFileSync(this.abs(norm));
		} catch (err) {
			if (isMissing(err) || (err as NodeJS.ErrnoException).code === "EISDIR") return false;
			throw err;
		}
		return this.ledger.get(norm) !== sha256(bytes);
	}

	/**
	 * Run `fn` with ledger saves deferred to its end (one save instead of one
	 * per write). Used for bulk writes such as imports.
	 */
	batch<T>(fn: () => T): T {
		return withLibraryWrite(this.root, () => {
			this.batchDepth++;
			try {
				return fn();
			} finally {
				this.batchDepth--;
				if (this.batchDepth === 0) this.ledger.save();
			}
		});
	}

	/**
	 * Files under `dirRel` ("" = root), library-relative, sorted. Skips dot
	 * files and dot folders (.git, .omp-bots, .obsidian, .trash) and symlinks.
	 * `ext` filters by extension (".md" or "md"). Missing folder: [].
	 */
	list(dirRel: string, opts: { recursive?: boolean; ext?: string } = {}): string[] {
		const base = normalizeRel(dirRel);
		const ext = opts.ext === undefined ? undefined : opts.ext.startsWith(".") ? opts.ext : `.${opts.ext}`;
		const out: string[] = [];
		const walk = (rel: string): void => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(this.abs(rel), { withFileTypes: true });
			} catch (err) {
				if (isMissing(err)) return;
				throw err;
			}
			for (const e of entries) {
				if (e.name.startsWith(".")) continue;
				const child = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) {
					if (opts.recursive) walk(child);
				} else if (e.isFile() && (ext === undefined || e.name.endsWith(ext))) {
					out.push(child);
				}
			}
		};
		walk(base);
		return out.sort();
	}

	/**
	 * Resolve an Obsidian-style link target (`Note`, `folder/Note`, `Note.md`,
	 * `[[Note|alias]]`, `Note#Heading`) to a library-relative file path:
	 * 1. exact path from the root, then relative to `fromRel`'s folder
	 *    (`.md` implied when the target has no extension);
	 * 2. else the unique file whose path ends with the target (case-sensitive
	 *    first, then case-insensitive); several matches resolve to the one in
	 *    `fromRel`'s folder, else undefined.
	 * Undefined when nothing matches or the target escapes the root.
	 */
	resolveLink(target: string, fromRel?: string): string | undefined {
		const t = wikiTarget(target).replace(/[#|].*$/, "").trim().replace(/^\/+/, "");
		if (t === "") return undefined;
		const fromDir = fromRel ? path.posix.dirname(normalizeRel(fromRel)) : ".";
		const inside = (p: string): string | undefined => {
			try {
				return normalizeRel(p) || undefined;
			} catch {
				return undefined;
			}
		};
		const names = path.posix.extname(t) === "" ? [`${t}.md`, t] : [t, `${t}.md`];
		const exact = fromDir === "." ? names : [...names, ...names.map((n) => `${fromDir}/${n}`)];
		for (const candidate of exact) {
			const rel = inside(candidate);
			if (rel !== undefined && this.isFile(rel)) return rel;
		}
		const suffixes = names.map(inside).filter((s) => s !== undefined);
		if (suffixes.length === 0) return undefined;
		const found = this.findBySuffix(suffixes, false) ?? this.findBySuffix(suffixes, true);
		if (!found) return undefined;
		if (found.length === 1) return found[0];
		const local = found.filter((f) => path.posix.dirname(f) === fromDir);
		return local.length === 1 ? local[0] : undefined;
	}

	/**
	 * Create the agent's folders and starter notes when missing. Never
	 * overwrites an existing file; `.gitignore` only gains missing lines.
	 */
	ensureScaffold(opts: { agentFolder: string; agentName: string; projects: string[] }): void {
		this.batch(() => this.scaffold(opts));
	}

	private scaffold(opts: { agentFolder: string; agentName: string; projects: string[] }): void {
		const folder = normalizeRel(opts.agentFolder);
		if (folder === "") throw new Error("agentFolder must not be the library root");
		const name = opts.agentName;
		fs.mkdirSync(this.abs(`${folder}/Memory`), { recursive: true });
		fs.mkdirSync(this.abs(`${folder}/Sessions`), { recursive: true });
		for (const project of opts.projects) {
			if (project === "" || project === "." || project === ".." || project.includes("/")) {
				throw new Error(`project id is not a single folder name: ${project}`);
			}
			const dir = `${folder}/Projects/${project}`;
			fs.mkdirSync(this.abs(`${dir}/Log`), { recursive: true });
			this.createIfMissing(
				`${dir}/Overview.md`,
				`# ${project}\n\n${name}'s page for ${project}. It links the project's own documents; those stay authoritative, and this page never overrides them.\n`,
			);
		}
		this.createIfMissing(
			`${folder}/Inbox.md`,
			`# Inbox\n\nWrite anything for ${name} here: ideas, tasks, corrections, loose thoughts. ${name} reads this page on your next message.\n`,
		);
		this.createIfMissing(
			"_shared/Owner.md",
			"# Owner\n\nYour preferences that apply to every agent: how you like to work, write and be told things.\n",
		);
		this.createIfMissing(`${folder}/Memory.base`, memoryBase(folder));
		ensureGitignore(this.root);
	}

	private createIfMissing(rel: string, text: string): void {
		if (fs.existsSync(this.abs(rel))) return;
		this.put(normalizeRel(rel), text, true);
	}

	private isFile(rel: string): boolean {
		try {
			return fs.statSync(this.abs(rel)).isFile();
		} catch (err) {
			if (isMissing(err)) return false;
			throw err;
		}
	}

	private put(rel: string, text: string, record: boolean): NoteFile {
		const abs = this.abs(rel);
		const bytes = Buffer.from(text, "utf8");
		const isNew = !fs.existsSync(abs);
		writeAtomic(abs, bytes);
		if (record) {
			this.ledger.set(rel, sha256(bytes));
			if (this.batchDepth === 0) this.ledger.save();
		}
		if (isNew) this.basenameIndex = undefined;
		return this.noteFrom(rel, abs, bytes, fs.statSync(abs).mtimeMs);
	}

	private noteFrom(rel: string, abs: string, bytes: Buffer, mtimeMs: number): NoteFile {
		const parsed = parseFrontMatter(bytes.toString("utf8"));
		const note: NoteFile = { rel, abs, fm: parsed.fm, body: parsed.body, hash: sha256(bytes), mtimeMs };
		if (parsed.error !== undefined) note.error = parsed.error;
		return note;
	}

	/** Files whose path equals or ends with `/<suffix>` for any suffix; undefined when none. */
	private findBySuffix(suffixes: string[], ignoreCase: boolean): string[] | undefined {
		const index = this.nameIndex();
		const norm = (s: string): string => (ignoreCase ? s.toLowerCase() : s);
		const found = new Set<string>();
		for (const suffix of suffixes) {
			const want = norm(suffix);
			const name = path.posix.basename(suffix).toLowerCase();
			for (const rel of index.get(name) ?? []) {
				const r = norm(rel);
				if ((r === want || r.endsWith(`/${want}`)) && this.isFile(rel)) found.add(rel);
			}
		}
		return found.size > 0 ? [...found].sort() : undefined;
	}

	/** Lower-cased file name -> paths. Rebuilt after our own new files and at most once a second otherwise. */
	private nameIndex(): Map<string, string[]> {
		const now = Date.now();
		if (this.basenameIndex && now - this.basenameIndex.at < BASENAME_INDEX_TTL_MS) return this.basenameIndex.byName;
		const byName = new Map<string, string[]>();
		for (const rel of this.list("", { recursive: true })) {
			const key = path.posix.basename(rel).toLowerCase();
			const list = byName.get(key);
			if (list) list.push(rel);
			else byName.set(key, [rel]);
		}
		this.basenameIndex = { at: now, byName };
		return byName;
	}
}

/** Single-quoted YAML scalar. */
function yamlQuote(s: string): string {
	return `'${s.replace(/'/g, "''")}'`;
}

/** Obsidian Bases file with three table views over `<folder>/Memory`. */
function memoryBase(folder: string): string {
	const inFolder = yamlQuote(`file.inFolder(${JSON.stringify(`${folder}/Memory`)})`);
	const columns = ["file.name", "kind", "scope", "basis", "updated"];
	const order = (extra: string[] = []): string => [...columns, ...extra].map((c) => `      - ${c}\n`).join("");
	return [
		"filters:\n",
		"  and:\n",
		`    - ${inFolder}\n`,
		"views:\n",
		"  - type: table\n",
		"    name: Waiting for your OK\n",
		"    filters:\n",
		"      and:\n",
		`        - ${yamlQuote('state == "candidate"')}\n`,
		"    order:\n",
		order(["quote"]),
		"  - type: table\n",
		"    name: Current\n",
		"    filters:\n",
		"      and:\n",
		`        - ${yamlQuote('state == "active"')}\n`,
		"    groupBy:\n",
		"      property: scope\n",
		"      direction: ASC\n",
		"    order:\n",
		order(),
		"  - type: table\n",
		"    name: Needs a look\n",
		"    filters:\n",
		"      or:\n",
		`        - ${yamlQuote('state == "conflicted"')}\n`,
		`        - ${yamlQuote('state == "unsupported"')}\n`,
		"    order:\n",
		order(["state", "reason"]),
	].join("");
}
