/** Test fixtures for the brain: a library over a temp dir, a concept embedder and session journals. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Embedder, LibraryReader } from "../../src/core/types";
import { parseFrontMatter, serializeNote } from "../../src/library/frontmatter";

const created: string[] = [];

export function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-bots-${prefix}-`));
	created.push(dir);
	return dir;
}

/** Remove every directory made by tempDir (call from afterAll). */
export function removeTempDirs(): void {
	for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

/** Minimal LibraryReader over a folder, plus a writer for tests. */
export class DirLibrary implements LibraryReader {
	constructor(readonly root: string) {}

	read(rel: string) {
		const abs = path.join(this.root, rel);
		if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return undefined;
		const text = fs.readFileSync(abs, "utf8");
		const p = parseFrontMatter(text);
		const note = { fm: p.fm, body: p.body, hash: createHash("sha256").update(text).digest("hex"), mtimeMs: fs.statSync(abs).mtimeMs };
		return p.error ? { ...note, error: p.error } : note;
	}

	list(dirRel: string, opts: { recursive?: boolean; ext?: string } = {}): string[] {
		const out: string[] = [];
		const walk = (rel: string): void => {
			const abs = path.join(this.root, rel);
			if (!fs.existsSync(abs)) return;
			for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
				if (e.name.startsWith(".")) continue;
				const child = rel ? `${rel}/${e.name}` : e.name;
				if (e.isDirectory()) {
					if (opts.recursive) walk(child);
				} else if (!opts.ext || e.name.endsWith(opts.ext)) {
					out.push(child);
				}
			}
		};
		walk(dirRel);
		return out.sort();
	}

	write(rel: string, fm: Record<string, unknown> | null, body: string): void {
		const abs = path.join(this.root, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, serializeNote(fm, body));
	}

	writeRaw(rel: string, text: string): void {
		const abs = path.join(this.root, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, text);
	}
}

/** Words that map to the same "concept" dimension: a deterministic stand-in for semantic similarity. */
const CONCEPTS: string[][] = [
	["review", "reviews", "reviewed", "reviewing", "check", "checks", "checking", "audit", "critique"],
	["model", "models", "claude", "gpt", "family", "vendor", "author"],
	["deploy", "deploys", "deployment", "pipeline", "release", "ship", "ships"],
	["cluster", "nodes", "kubernetes", "migration", "migrate"],
	["lunch", "pizza", "coffee"],
];

/** Embedder whose vectors count concept words; counts its calls. Texts without concept words get no usable vector. */
export class ConceptEmbedder implements Embedder {
	readonly model = "fake-concepts";
	calls = 0;
	texts: string[] = [];
	fail = false;

	async embed(texts: string[], role: "query" | "document"): Promise<Float32Array[] | null> {
		this.calls++;
		if (role === "document") this.texts.push(...texts);
		if (this.fail) return null;
		return texts.map(t => {
			const v = new Float32Array(CONCEPTS.length);
			for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
				CONCEPTS.forEach((group, i) => {
					if (group.includes(w)) v[i] = (v[i] ?? 0) + 1;
				});
			}
			return v;
		});
	}

	async close(): Promise<void> {}
}

let clock = Date.parse("2026-12-11T10:00:00Z");

/** A session message entry. */
export function msg(id: string, message: Record<string, unknown>): Record<string, unknown> {
	clock += 1000;
	return { type: "message", id, parentId: null, timestamp: new Date(clock).toISOString(), message: { timestamp: clock, ...message } };
}

export function userText(id: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return msg(id, { role: "user", content: [{ type: "text", text }], attribution: "user", ...extra });
}

export function agentText(id: string, text: string): Record<string, unknown> {
	return msg(id, { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }] });
}

export function toolText(id: string, toolName: string, text: string): Record<string, unknown> {
	return msg(id, { role: "toolResult", toolCallId: `c-${id}`, toolName, content: [{ type: "text", text }], isError: false });
}

/** JSONL text of a session journal the way omp writes it: padded title line, header, entries. */
export function sessionText(sessionId: string, cwd: string, entries: Record<string, unknown>[]): string {
	const title = JSON.stringify({ type: "title", v: 1, title: "test", updatedAt: "2026-12-11T10:00:00Z", pad: " ".repeat(40) });
	const header = JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-11T10:00:00Z", cwd });
	return [title, header, ...entries.map(e => JSON.stringify(e))].map(l => `${l}\n`).join("");
}

/** Write a session journal under `<sessionsDir>/<slug>/` and return its path. */
export function writeSession(sessionsDir: string, sessionId: string, cwd: string, entries: Record<string, unknown>[]): string {
	const dir = path.join(sessionsDir, "--work--");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `2026-12-11T10-00-00-000Z_${sessionId}.jsonl`);
	fs.writeFileSync(file, sessionText(sessionId, cwd, entries));
	return file;
}
