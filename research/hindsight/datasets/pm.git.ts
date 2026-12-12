/**
 * Git helpers for the frozen library and doc repos (design §4.3 "Library
 * snapshots"): first-parent commit lists, the commit in force at a time t
 * (last commit with commit time < t), when each (path, blob) version first
 * appeared, and materialising a tree at a commit with file mtimes set to that
 * first-appearance time (production reads mtimes for unit `ts` fallbacks, so
 * materialised trees must not carry checkout times).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, ensurePrivateDir } from "../tools/paths";

export interface Commit {
	sha: string;
	/** Committer time, ISO UTC. */
	time: string;
}

export function git(repo: string, args: string[]): string {
	const r = Bun.spawnSync(["git", "--git-dir", repo, ...args], { stdout: "pipe", stderr: "pipe", maxBuffer: 1 << 30 });
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString();
}

/** First-parent commits of `ref`, oldest first. */
export function firstParent(repo: string, ref: string): Commit[] {
	return git(repo, ["log", "--first-parent", "--format=%H %ct", ref])
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(l => {
			const [sha = "", ct = "0"] = l.split(" ");
			return { sha, time: new Date(Number(ct) * 1000).toISOString() };
		})
		.reverse();
}

/** The commit in force at `t`: the last one (in first-parent order) with commit time < t. */
export function commitAt(commits: readonly Commit[], t: string): Commit | undefined {
	const at = Date.parse(t);
	let best: Commit | undefined;
	for (const c of commits) if (Date.parse(c.time) < at) best = c;
	return best;
}

/** path → blob sha of every file in a commit's tree. */
export function treeBlobs(repo: string, sha: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha]).split("\0")) {
		if (!line) continue;
		const tab = line.indexOf("\t");
		const [, type, blob] = line.slice(0, tab).split(" ");
		if (type === "blob" && blob) out.set(line.slice(tab + 1), blob);
	}
	return out;
}

/** `${path}\0${blob}` → time of the first commit (first-parent order) whose tree has that blob at that path. */
export function firstSeen(repo: string, commits: readonly Commit[]): Map<string, string> {
	const seen = new Map<string, string>();
	for (const c of commits) for (const [p, b] of treeBlobs(repo, c.sha)) if (!seen.has(`${p}\0${b}`)) seen.set(`${p}\0${b}`, c.time);
	return seen;
}

/**
 * Write the files of `sha` accepted by `keep` into `dst` (emptied first),
 * mtime = first-seen time of the (path, blob) version.
 */
export function materialize(repo: string, sha: string, dst: string, keep: (rel: string) => boolean, seen: Map<string, string>): string[] {
	assertPrivate(dst);
	fs.rmSync(dst, { recursive: true, force: true });
	ensurePrivateDir(dst);
	const written: string[] = [];
	for (const [rel, blob] of treeBlobs(repo, sha)) {
		if (!keep(rel)) continue;
		const abs = path.join(dst, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
		const r = Bun.spawnSync(["git", "--git-dir", repo, "cat-file", "blob", blob], { stdout: "pipe", maxBuffer: 1 << 30 });
		fs.writeFileSync(abs, r.stdout, { mode: 0o600 });
		const t = new Date(seen.get(`${rel}\0${blob}`) ?? 0);
		fs.utimesSync(abs, t, t);
		written.push(rel);
	}
	return written.sort();
}

/** Glob matcher over repo-relative paths (Bun.Glob semantics, as production's doc scan). */
export function globKeep(patterns: readonly string[]): (rel: string) => boolean {
	const globs = patterns.map(p => new Bun.Glob(p));
	return rel => globs.some(g => g.match(rel));
}
