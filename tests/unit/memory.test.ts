import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { MemoryKind, RememberInput } from "../../src/core/types";
import { Library } from "../../src/library/notes";
import { MemoryStore, renderMemory } from "../../src/memory/store";

let root: string;
let lib: Library;
let store: MemoryStore;
let clock: Date;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-memory-"));
	lib = new Library({ root });
	clock = new Date("2026-12-11T16:42:15.123Z");
	store = new MemoryStore(lib, { agentFolder: "PM", now: () => clock });
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const decision: RememberInput = {
	statement: "Code review always goes to a different model family.",
	why: "A model reviewing its own family repeats its blind spots.",
	kind: "decision",
	scope: "project:acme-api",
	basis: "owner-explicit",
	quote: "never same family",
};

describe("remember", () => {
	test("owner statements are active, observed ones candidates", () => {
		const active = store.remember(decision);
		const candidate = store.remember({ ...decision, statement: "Owner prefers short replies.", kind: "preference", scope: "all", basis: "observed" });
		expect(active.fm.state).toBe("active");
		expect(candidate.fm.state).toBe("candidate");
	});

	test("writes the documented note format", () => {
		const note = store.remember(decision);
		expect(note.path).toBe("PM/Memory/2026-12-11 Code review always goes to a different model family.md");
		expect(note.fm.id).toMatch(/^m-20261211-[0-9a-f]{6}$/);
		expect(note.fm.created).toBe("2026-12-11T16:42:15Z");
		expect(note.statement).toBe(decision.statement);
		expect(note.why).toBe(decision.why);
		expect(note.ownerEdited).toBe(false);
		const text = fs.readFileSync(path.join(root, note.path), "utf8");
		expect(text).toContain("kind: decision\nbasis: owner-explicit\nstate: active\nscope: project:acme-api\n");
		expect(text.endsWith(`---\n${decision.statement}\n\nWhy: ${decision.why}\n`)).toBe(true);
	});

	test("same statement on the same day gets a distinct title and id", () => {
		const a = store.remember(decision);
		const b = store.remember(decision);
		expect(b.path).toBe("PM/Memory/2026-12-11 Code review always goes to a different model family 2.md");
		expect(b.fm.id).not.toBe(a.fm.id);
	});

	test("rejects invalid input from the agent before writing", () => {
		expect(() => store.remember({ ...decision, kind: "fact" as MemoryKind })).toThrow(/kind must be one of/);
		expect(() => store.remember({ ...decision, basis: "guess" as RememberInput["basis"] })).toThrow(/basis/);
		expect(() => store.remember({ ...decision, scope: "acme-api" })).toThrow(/scope/);
		expect(() => store.remember({ ...decision, statement: "  " })).toThrow(/empty/);
		expect(() => store.remember({ ...decision, supersedes: ["no such memory"] })).toThrow(/no memory matches/);
		expect(lib.list("PM/Memory")).toEqual([]);
	});
});

describe("supersession", () => {
	test("remember(supersedes) keeps the old note as superseded, linked both ways", () => {
		const old = store.remember(decision);
		clock = new Date("2026-12-12T09:00:00Z");
		const next = store.remember({ ...decision, statement: "Code review goes to another model family, except docs.", supersedes: [old.fm.id] });
		const oldNow = store.get(old.fm.id);
		expect(oldNow?.fm.state).toBe("superseded");
		expect(oldNow?.fm.superseded_by).toBe("[[2026-12-12 Code review goes to another model family, except docs]]");
		expect(oldNow?.fm.updated).toBe("2026-12-12T09:00:00Z");
		expect(oldNow?.body).toBe(old.body);
		expect(next.fm.supersedes).toEqual(["[[2026-12-11 Code review always goes to a different model family]]"]);
		expect(store.get(next.fm.supersedes?.[0] ?? "")?.fm.id).toBe(old.fm.id);
	});

	test("correct() chains: a corrected note cannot be superseded twice", () => {
		const first = store.remember(decision);
		const second = store.correct(first.path, { statement: "Reviews go to another family." });
		expect(second.fm.kind).toBe("decision");
		expect(second.fm.scope).toBe("project:acme-api");
		expect(second.fm.basis).toBe("owner-explicit");
		expect(second.fm.state).toBe("active");
		const third = store.correct(`[[${path.basename(second.path, ".md")}]]`, { statement: "Reviews go to another family, docs too.", why: "Owner said so." });
		expect(store.get(first.fm.id)?.fm.state).toBe("superseded");
		expect(store.get(second.fm.id)?.fm.state).toBe("superseded");
		expect(store.get(third.fm.id)?.fm.state).toBe("active");
		expect(() => store.correct(first.fm.id, { statement: "again" })).toThrow(/already superseded/);
		expect(store.list({ states: ["active"] }).map((n) => n.fm.id)).toEqual([third.fm.id]);
	});
});

describe("owner edits", () => {
	test("setState on an owner-edited note changes only lifecycle fields", () => {
		const note = store.remember(decision);
		const file = path.join(root, note.path);
		const ownerText = fs
			.readFileSync(file, "utf8")
			.replace("quote: never same family", "quote: never same family\nextra: kept")
			.replace(/---\n[\s\S]*$/, (m) => m.replace(decision.statement, "Owner's own wording.\n\nAnd a second paragraph."));
		fs.writeFileSync(file, ownerText);
		expect(store.get(note.fm.id)?.ownerEdited).toBe(true);
		expect(store.get(note.fm.id)?.statement).toBe("Owner's own wording.\n\nAnd a second paragraph.");

		clock = new Date("2026-12-13T10:00:00Z");
		const after = store.setState(note.fm.id, "withdrawn", "owner dropped it");
		expect(after.fm.state).toBe("withdrawn");
		expect(after.fm.reason).toBe("owner dropped it");
		expect(after.fm.updated).toBe("2026-12-13T10:00:00Z");
		expect(after.body).toBe(store.get(note.fm.id)?.body ?? "");
		expect(after.body).toContain("Owner's own wording.\n\nAnd a second paragraph.");
		expect(lib.read(note.path)?.fm?.extra).toBe("kept");
		expect(after.fm.quote).toBe("never same family");
	});

	test("unreadable front matter lists as conflicted and is never rewritten", () => {
		const note = store.remember(decision);
		const file = path.join(root, note.path);
		const broken = fs.readFileSync(file, "utf8").replace("kind: decision", "kind: [decision");
		fs.writeFileSync(file, broken);
		const listed = store.get(note.path);
		expect(listed?.fm.state).toBe("conflicted");
		expect(listed?.fm.reason).toMatch(/^front matter unreadable: /);
		expect(store.list({ states: ["conflicted"] })).toHaveLength(1);
		expect(() => store.setState(note.path, "active")).toThrow(/fixed by hand/);
		expect(() => store.correct(note.path, { statement: "x" })).toThrow(/fixed by hand/);
		expect(fs.readFileSync(file, "utf8")).toBe(broken);
	});

	test("invalid values are conflicted with the reason; files without memory fields are skipped", () => {
		lib.write("PM/Memory/typo.md", { id: "m-1", kind: "decision", basis: "observed", state: "actve", scope: "all", created: "2026-12-01T00:00:00Z", updated: "2026-12-01T00:00:00Z" }, "x");
		lib.write("PM/Memory/README.md", null, "Notes about this folder.");
		lib.write("PM/Memory/other.md", { title: "plain note" }, "x");
		const all = store.list();
		expect(all.map((n) => n.path)).toEqual(["PM/Memory/typo.md"]);
		expect(all[0]?.fm.state).toBe("conflicted");
		expect(all[0]?.fm.reason).toContain('state "actve" is not one of');
	});
});

describe("list", () => {
	test("project filter keeps that project's and (by default) all-scope memories", () => {
		store.remember(decision);
		store.remember({ ...decision, statement: "Beta uses trunk-based work.", scope: "project:beta-web" });
		store.remember({ ...decision, statement: "Owner writes in British English.", kind: "preference", scope: "all" });
		const statements = (p: Parameters<MemoryStore["list"]>[0]): string[] => store.list(p).map((n) => n.statement).sort();
		expect(statements({ project: "acme-api" })).toEqual(["Code review always goes to a different model family.", "Owner writes in British English."]);
		expect(statements({ project: "acme-api", includeAllScope: false })).toEqual(["Code review always goes to a different model family."]);
		expect(statements({ project: "beta-web", states: ["candidate"] })).toEqual([]);
	});

	test("get resolves id, path, title and [[title]]", () => {
		const note = store.remember(decision);
		const title = path.basename(note.path, ".md");
		for (const ref of [note.fm.id, note.path, title, `[[${title}]]`, title.toLowerCase()]) {
			expect(store.get(ref)?.fm.id).toBe(note.fm.id);
		}
		expect(store.get("unknown")).toBeUndefined();
	});
});

describe("validateSources", () => {
	test("flags changed and missing documents, leaves uncheckable ones alone", () => {
		const changed = store.remember({ ...decision, statement: "Changed doc memory.", sources: ["doc:docs/decisions.md@sha256:aaaa", "session:abc/def"] });
		const gone = store.remember({ ...decision, statement: "Gone doc memory.", sources: ["doc:docs/old.md@sha256:bbbb"] });
		const same = store.remember({ ...decision, statement: "Same doc memory.", sources: ["doc:docs/same.md@sha256:CCCC"] });
		const unknown = store.remember({ ...decision, statement: "Unknown doc memory.", sources: ["doc:docs/elsewhere.md@sha256:dddd"] });
		const hashes: Record<string, string | null> = { "docs/decisions.md": "ffff", "docs/old.md": null, "docs/same.md": "cccc" };
		const result = store.validateSources((doc) => hashes[doc]);
		expect(result.map((n) => n.fm.id).sort()).toEqual([changed.fm.id, gone.fm.id].sort());
		expect(store.get(changed.fm.id)?.fm.state).toBe("unsupported");
		expect(store.get(changed.fm.id)?.fm.reason).toBe("source document changed: docs/decisions.md");
		expect(store.get(gone.fm.id)?.fm.reason).toBe("source document is gone: docs/old.md");
		expect(store.get(same.fm.id)?.fm.state).toBe("active");
		expect(store.get(unknown.fm.id)?.fm.state).toBe("active");
		expect(store.validateSources((doc) => hashes[doc])).toEqual([]);
	});

	test("re-activating clears the reason", () => {
		const note = store.remember({ ...decision, sources: ["doc:docs/a.md@sha256:aaaa"] });
		store.validateSources(() => "bbbb");
		const back = store.setState(note.fm.id, "active");
		expect(back.fm.state).toBe("active");
		expect(back.fm.reason).toBeUndefined();
	});
});

test("renderMemory is one compact paragraph with tags", () => {
	const note = store.remember({ ...decision, why: "Blind spots\n\nrepeat." });
	expect(renderMemory(note)).toBe(
		"[decision · owner-explicit · project:acme-api] Code review always goes to a different model family. Why: Blind spots repeat.",
	);
	const candidate = store.remember({ ...decision, statement: "Maybe this.", basis: "observed", why: undefined });
	expect(renderMemory(candidate)).toBe("[decision · observed · project:acme-api · candidate] Maybe this.");
});
