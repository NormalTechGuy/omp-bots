/**
 * Git history for the library: every change the agents make is a local
 * commit, so the owner can see and undo it. Never pushes.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withLibraryWrite } from "./write-lock";

/** Lines the library's `.gitignore` must contain: derived state and Obsidian's per-device layout. */
const REQUIRED_IGNORES = [".omp-bots/", ".obsidian/workspace*"];

const DEFAULT_AUTHOR = { name: "omp-bots", email: "omp-bots@localhost" };

/** Variables that would point git at another repository than the one it is run in. */
export const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

/**
 * Make sure `<root>/.gitignore` ignores `.omp-bots/` and
 * `.obsidian/workspace*`. Existing lines are kept; only missing ones are
 * appended.
 */
export function ensureGitignore(root: string): void {
	const file = path.join(root, ".gitignore");
	let text = "";
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const present = new Set(text.split(/\r?\n/).map((l) => l.trim()));
	const missing = REQUIRED_IGNORES.filter((l) => !present.has(l));
	if (missing.length === 0) return;
	const sep = text === "" || text.endsWith("\n") ? "" : "\n";
	fs.writeFileSync(file, `${text}${sep}${missing.join("\n")}\n`);
}

/**
 * Commit everything that changed in the library (`git add -A`), as `author`.
 * Initializes the repository (branch `main`) and its `.gitignore` on first
 * use. Commits only when something changed; never pushes; never throws for
 * git failures (including git not installed): the reason is in `error`.
 */
export function commitLibrary(
	root: string,
	message: string,
	author: { name: string; email: string } = DEFAULT_AUTHOR,
): { committed: boolean; sha?: string; error?: string } {
	if (!fs.existsSync(root)) return { committed: false, error: `library folder does not exist: ${root}` };
	try {
		return withLibraryWrite(root, () => commitLocked(root, message, author));
	} catch (err) {
		return { committed: false, error: (err as Error).message };
	}
}

function commitLocked(root: string, message: string, author: { name: string; email: string }) {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const k of GIT_LOCATION_ENV) delete env[k];
	const git = (args: string[]): { ok: true; out: string } | { ok: false; error: string } => {
		const r = spawnSync(
			"git",
			["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "-c", "commit.gpgsign=false", ...args],
			{ cwd: root, env, encoding: "utf8" },
		);
		if (r.error) {
			const code = (r.error as NodeJS.ErrnoException).code;
			return { ok: false, error: code === "ENOENT" ? `git is not available: ${r.error.message}` : r.error.message };
		}
		if (r.status !== 0) {
			const detail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim();
			return { ok: false, error: `git ${args[0]} failed (exit ${r.status})${detail ? `: ${detail}` : ""}` };
		}
		return { ok: true, out: r.stdout ?? "" };
	};
	if (!fs.existsSync(path.join(root, ".git"))) {
		const init = git(["init", "-q", "-b", "main"]);
		if (!init.ok) return { committed: false, error: init.error };
	}
	ensureGitignore(root);
	const add = git(["add", "-A"]);
	if (!add.ok) return { committed: false, error: add.error };
	const status = git(["status", "--porcelain"]);
	if (!status.ok) return { committed: false, error: status.error };
	if (status.out.trim() === "") return { committed: false };
	const commit = git(["commit", "-q", "-m", message]);
	if (!commit.ok) return { committed: false, error: commit.error };
	const head = git(["rev-parse", "HEAD"]);
	if (!head.ok) return { committed: true, error: head.error };
	return { committed: true, sha: head.out.trim() };
}
