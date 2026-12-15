import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Library, sha256, slugTitle } from "../../src/library/notes";

let root: string;
let lib: Library;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-library-"));
	lib = new Library({ root });
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe("write and read", () => {
	test("round-trips front matter and body, creating folders", () => {
		const written = lib.write("PM/Projects/acme-api/Overview.md", { project: "acme-api", tags: ["a", "b"] }, "# Acme\n\nText.");
		const read = lib.read("PM/Projects/acme-api/Overview.md");
		expect(read?.fm).toEqual({ project: "acme-api", tags: ["a", "b"] });
		expect(read?.body).toBe("# Acme\n\nText.\n");
		expect(read?.hash).toBe(written.hash);
		expect(read?.hash).toBe(sha256(fs.readFileSync(path.join(root, "PM/Projects/acme-api/Overview.md"))));
	});

	test("leaves no temp files behind and reads nothing for a missing note or a folder", () => {
		lib.write("PM/a.md", null, "x");
		expect(fs.readdirSync(path.join(root, "PM"))).toEqual(["a.md"]);
		expect(lib.read("PM/missing.md")).toBeUndefined();
		expect(lib.read("PM")).toBeUndefined();
	});

	test("reports unreadable front matter without throwing", () => {
		fs.writeFileSync(path.join(root, "bad.md"), "---\nkind: [unclosed\n---\nbody\n");
		const note = lib.read("bad.md");
		expect(note?.fm).toBeNull();
		expect(note?.error).toContain("YAML");
	});

	test("append adds a line break when needed and creates missing notes with front matter", () => {
		lib.append("log.md", "- one", { day: "2026-12-11" });
		lib.append("log.md", "- two");
		expect(fs.readFileSync(path.join(root, "log.md"), "utf8")).toBe("---\nday: 2026-12-11\n---\n- one\n- two\n");
		fs.writeFileSync(path.join(root, "raw.md"), "no newline");
		lib.append("raw.md", "more");
		expect(fs.readFileSync(path.join(root, "raw.md"), "utf8")).toBe("no newline\nmore\n");
	});
});

describe("ownerEdited", () => {
	test("false after our write, true after an external edit, false again after we rewrite", () => {
		lib.write("n.md", { a: 1 }, "ours");
		expect(lib.ownerEdited("n.md")).toBe(false);
		fs.writeFileSync(path.join(root, "n.md"), "---\na: 1\n---\nowner's\n");
		expect(lib.ownerEdited("n.md")).toBe(true);
		lib.write("n.md", { a: 2 }, "ours again");
		expect(lib.ownerEdited("n.md")).toBe(false);
	});

	test("a file we never wrote counts as owner-written; a missing one does not", () => {
		fs.writeFileSync(path.join(root, "theirs.md"), "hello\n");
		expect(lib.ownerEdited("theirs.md")).toBe(true);
		expect(lib.ownerEdited("missing.md")).toBe(false);
	});

	test("the ledger is shared by instances over the same state folder", () => {
		lib.write("n.md", null, "ours");
		const other = new Library({ root });
		expect(other.ownerEdited("n.md")).toBe(false);
		other.write("m.md", null, "also ours");
		expect(lib.ownerEdited("m.md")).toBe(false);
		lib.write("k.md", null, "third");
		expect(other.ownerEdited("m.md")).toBe(false);
		expect(other.ownerEdited("k.md")).toBe(false);
	});

	test("concurrent processes retain every log entry, memory title and ledger hash", async () => {
		const source = `
			import { Library } from "../../src/library/notes";
			import { MemoryStore } from "../../src/memory/store";
			const lib = new Library({ root: process.env.TEST_LIBRARY });
			const memory = new MemoryStore(lib, { agentFolder: "PM", now: () => new Date("2026-12-11") });
			memory.list();
			for (let i = 0; i < 5; i++) {
				const key = process.env.WRITER + i;
				lib.append("log.md", key + "\\n");
				memory.remember({ statement: key, title: "Same title", scope: "all", kind: "context", basis: "observed" });
			}`;
		const writers = ["a", "b", "c"];
		const children = writers.map(writer => Bun.spawn([process.execPath, "-e", source], {
			cwd: import.meta.dir,
			env: { ...process.env, TEST_LIBRARY: root, WRITER: writer },
			stderr: "inherit",
		}));
		expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0, 0]);
		const keys = writers.flatMap(writer => Array.from({ length: 5 }, (_, i) => `${writer}${i}`));
		expect(lib.read("log.md")?.body.trim().split("\n").sort()).toEqual(keys);
		const files = lib.list("PM/Memory");
		expect(files.map(file => lib.read(file)?.body.trim()).sort()).toEqual(keys);
		for (const file of [...files, "log.md"]) expect(lib.ownerEdited(file)).toBe(false);
	});

	test("appending to an owner-edited note keeps it owner-edited", () => {
		lib.write("log.md", null, "- ours");
		fs.appendFileSync(path.join(root, "log.md"), "- owner line\n");
		lib.append("log.md", "- ours again");
		expect(lib.ownerEdited("log.md")).toBe(true);
	});

	test("batch defers the ledger save but still records every write", () => {
		const ledger = path.join(root, ".omp-bots", "written-hashes.json");
		lib.batch(() => {
			lib.write("a.md", null, "a");
			lib.write("b.md", null, "b");
			expect(fs.existsSync(ledger)).toBe(false);
		});
		expect(Object.keys(JSON.parse(fs.readFileSync(ledger, "utf8"))).sort()).toEqual(["a.md", "b.md"]);
		expect(new Library({ root }).ownerEdited("b.md")).toBe(false);
	});
});

describe("paths", () => {
	test("rejects paths that escape the root or are absolute", () => {
		expect(() => lib.read("../outside.md")).toThrow(/escapes/);
		expect(() => lib.write("PM/../../outside.md", null, "x")).toThrow(/escapes/);
		expect(() => lib.write("/etc/passwd", null, "x")).toThrow(/relative/);
		expect(() => lib.list("..")).toThrow(/escapes/);
		expect(fs.existsSync(path.join(root, "..", "outside.md"))).toBe(false);
	});

	test("normalizes harmless dot segments", () => {
		lib.write("./PM/./x/../a.md", null, "x");
		expect(lib.read("PM/a.md")?.rel).toBe("PM/a.md");
	});
});

describe("list", () => {
	test("returns sorted relative paths, skipping dot folders and dot files", () => {
		lib.write("PM/b.md", null, "b");
		lib.write("PM/a.md", null, "a");
		lib.write("PM/Sub/c.md", null, "c");
		lib.write("PM/d.base", null, "d");
		for (const dot of [".git", ".obsidian", ".trash"]) {
			fs.mkdirSync(path.join(root, "PM", dot), { recursive: true });
			fs.writeFileSync(path.join(root, "PM", dot, "x.md"), "x");
		}
		fs.writeFileSync(path.join(root, "PM", ".hidden.md"), "x");
		expect(lib.list("PM")).toEqual(["PM/a.md", "PM/b.md", "PM/d.base"]);
		expect(lib.list("PM", { recursive: true, ext: "md" })).toEqual(["PM/Sub/c.md", "PM/a.md", "PM/b.md"]);
		expect(lib.list("", { recursive: true, ext: ".base" })).toEqual(["PM/d.base"]);
		expect(lib.list("Nope")).toEqual([]);
	});
});

describe("resolveLink", () => {
	beforeEach(() => {
		lib.write("PM/Memory/2026-12-11 Reviews.md", null, "x");
		lib.write("PM/Projects/acme-api/Overview.md", null, "x");
		lib.write("PM/Projects/beta-web/Overview.md", null, "x");
		lib.write("PM/Memory.base", null, "x");
	});

	test("resolves exact paths with or without .md", () => {
		expect(lib.resolveLink("PM/Projects/acme-api/Overview")).toBe("PM/Projects/acme-api/Overview.md");
		expect(lib.resolveLink("PM/Projects/acme-api/Overview.md")).toBe("PM/Projects/acme-api/Overview.md");
		expect(lib.resolveLink("PM/Memory.base")).toBe("PM/Memory.base");
	});

	test("resolves a unique basename anywhere, with link decorations", () => {
		expect(lib.resolveLink("2026-12-11 Reviews")).toBe("PM/Memory/2026-12-11 Reviews.md");
		expect(lib.resolveLink("[[2026-12-11 Reviews|the review rule]]")).toBe("PM/Memory/2026-12-11 Reviews.md");
		expect(lib.resolveLink("2026-12-11 Reviews#Why")).toBe("PM/Memory/2026-12-11 Reviews.md");
		expect(lib.resolveLink("2026-12-11 reviews")).toBe("PM/Memory/2026-12-11 Reviews.md");
		expect(lib.resolveLink("acme-api/Overview")).toBe("PM/Projects/acme-api/Overview.md");
	});

	test("ambiguous basenames prefer the linking note's folder, else stay unresolved", () => {
		expect(lib.resolveLink("Overview")).toBeUndefined();
		expect(lib.resolveLink("Overview", "PM/Projects/beta-web/Log/2026-12-11.md")).toBeUndefined();
		lib.write("PM/Projects/beta-web/Notes.md", null, "x");
		expect(lib.resolveLink("Overview", "PM/Projects/beta-web/Notes.md")).toBe("PM/Projects/beta-web/Overview.md");
	});

	test("unknown or escaping targets resolve to undefined", () => {
		expect(lib.resolveLink("Nothing here")).toBeUndefined();
		expect(lib.resolveLink("../../etc/passwd")).toBeUndefined();
		expect(lib.resolveLink("")).toBeUndefined();
	});

	test("sees notes created after an earlier lookup", () => {
		expect(lib.resolveLink("Fresh")).toBeUndefined();
		lib.write("PM/Sessions/Fresh.md", null, "x");
		expect(lib.resolveLink("Fresh")).toBe("PM/Sessions/Fresh.md");
	});
});

describe("ensureScaffold", () => {
	const opts = { agentFolder: "PM", agentName: "PM", projects: ["acme-api"] };

	test("creates folders, starter notes, a Bases file and .gitignore", () => {
		lib.ensureScaffold(opts);
		for (const dir of ["PM/Memory", "PM/Sessions", "PM/Projects/acme-api/Log"]) {
			expect(fs.statSync(path.join(root, dir)).isDirectory()).toBe(true);
		}
		for (const file of ["PM/Projects/acme-api/Overview.md", "PM/Inbox.md", "_shared/Owner.md"]) {
			expect(lib.read(file)?.body.length).toBeGreaterThan(0);
			expect(lib.ownerEdited(file)).toBe(false);
		}
		const base = Bun.YAML.parse(fs.readFileSync(path.join(root, "PM/Memory.base"), "utf8")) as {
			filters: { and: string[] };
			views: { name: string; filters: Record<string, string[]>; groupBy?: { property: string } }[];
		};
		expect(base.filters.and).toEqual(['file.inFolder("PM/Memory")']);
		expect(base.views.map((v) => v.name)).toEqual(["Waiting for your OK", "Current", "Needs a look"]);
		expect(base.views[0]?.filters.and).toEqual(['state == "candidate"']);
		expect(base.views[1]?.groupBy?.property).toBe("scope");
		expect(base.views[2]?.filters.or).toEqual(['state == "conflicted"', 'state == "unsupported"']);
		const ignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8").split("\n");
		expect(ignore).toContain(".omp-bots/");
		expect(ignore).toContain(".obsidian/workspace*");
	});

	test("is idempotent and never overwrites existing files", () => {
		fs.mkdirSync(path.join(root, "PM"), { recursive: true });
		fs.writeFileSync(path.join(root, "PM/Inbox.md"), "my own inbox\n");
		fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/");
		lib.ensureScaffold(opts);
		const snapshot = (): Record<string, string> =>
			Object.fromEntries(
				[...lib.list("", { recursive: true }), ".gitignore"].map((rel) => [rel, fs.readFileSync(path.join(root, rel), "utf8")]),
			);
		const first = snapshot();
		lib.ensureScaffold(opts);
		expect(snapshot()).toEqual(first);
		expect(first["PM/Inbox.md"]).toBe("my own inbox\n");
		expect(first[".gitignore"]).toBe("node_modules/\n.omp-bots/\n.obsidian/workspace*\n");
	});

	test("rejects project ids that are not one folder name", () => {
		expect(() => lib.ensureScaffold({ ...opts, projects: ["../x"] })).toThrow(/single folder/);
	});
});

describe("slugTitle", () => {
	test("removes link- and file-unsafe characters, keeps spaces and case", () => {
		expect(slugTitle('Review: [same] family? a/b \\ c | d # e ^ f * "g" <h>')).toBe("Review same family a b c d e f g h");
		expect(slugTitle("  ..hidden  ")).toBe("hidden");
		expect(slugTitle("[]#")).toBe("Untitled");
		expect(slugTitle("Keep SQLite until 10k SKUs, ")).toBe("Keep SQLite until 10k SKUs");
	});

	test("cuts long titles at a word boundary", () => {
		const s = slugTitle("one two three four five six seven", 20);
		expect(s).toBe("one two three four");
		expect(s.length).toBeLessThanOrEqual(20);
	});
});
