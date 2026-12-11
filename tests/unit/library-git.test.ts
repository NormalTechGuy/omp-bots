import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { commitLibrary } from "../../src/library/git";
import { Library } from "../../src/library/notes";

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-git-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function git(...args: string[]): string {
	return spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
}

test("initializes on first use, commits changes once, then reports nothing to commit", () => {
	const lib = new Library({ root });
	lib.write("PM/Inbox.md", null, "hello");
	const first = commitLibrary(root, "PM: first", { name: "Test Bot", email: "bot@example.com" });
	expect(first.error).toBeUndefined();
	expect(first.committed).toBe(true);
	expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
	expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
	expect(git("log", "-1", "--format=%an <%ae> %s")).toBe("Test Bot <bot@example.com> PM: first");

	expect(commitLibrary(root, "PM: nothing")).toEqual({ committed: false });
	expect(git("rev-list", "--count", "HEAD")).toBe("1");

	lib.write("PM/Inbox.md", null, "changed");
	const second = commitLibrary(root, "PM: second");
	expect(second.committed).toBe(true);
	expect(git("log", "-1", "--format=%an %s")).toBe("omp-bots PM: second");
});

test("never commits derived state in .omp-bots", () => {
	const lib = new Library({ root });
	lib.write("note.md", null, "x");
	fs.writeFileSync(path.join(root, ".omp-bots", "PM.sqlite"), "index");
	commitLibrary(root, "first");
	const tracked = git("ls-files").split("\n");
	expect(tracked).toContain("note.md");
	expect(tracked).toContain(".gitignore");
	expect(tracked.some((f) => f.startsWith(".omp-bots/"))).toBe(false);

	fs.writeFileSync(path.join(root, ".omp-bots", "PM.sqlite"), "index changed");
	expect(commitLibrary(root, "only state changed").committed).toBe(false);
});

test("returns an error instead of throwing when the folder is missing", () => {
	const result = commitLibrary(path.join(root, "missing"), "x");
	expect(result.committed).toBe(false);
	expect(result.error).toContain("does not exist");
});

test("returns an error instead of throwing when git is not installed", () => {
	const saved = process.env.PATH;
	process.env.PATH = path.join(root, "no-bin");
	try {
		const result = commitLibrary(root, "x");
		expect(result.committed).toBe(false);
		expect(result.error).toContain("git is not available");
	} finally {
		process.env.PATH = saved;
	}
});
