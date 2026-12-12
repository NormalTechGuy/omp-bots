#!/usr/bin/env bun
/**
 * Pre-commit privacy gate (design v2 §1.3). Lists every path about to be
 * committed, prints every blob in full for the builder to read, and fails on:
 *   - a path outside the allowlist (`src/**`, `tests/unit/**`, `package.json`,
 *     `bun.lock`, `research/hindsight/**` except `research/hindsight/private/**`);
 *   - a binary blob (NUL byte or invalid UTF-8), a symlink or a submodule;
 *   - a blob over 200 KB;
 *   - any deny-list entry (`P/privacy/deny.txt`) in a path, a blob or the
 *     commit message.
 *
 * Usage:
 *   bun research/hindsight/tools/inspect-staged.ts [--repo DIR] [--deny FILE]
 *       [--message TEXT | --message-file FILE] [--paths P1 P2 …] [--quiet]
 * Without `--paths` the git index is inspected (`git diff --cached`). With
 * `--paths` the worktree files are inspected instead (use this with the eval
 * `commit` namespace, which commits from a private index: pass the draft's
 * selected paths). `--quiet` omits blob contents (tests only).
 * Exit 0 = clean, 1 = blocked, 2 = usage or setup error (missing deny list).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type DenyEntry, denyHits, loadDenyList } from "./redact";

export const MAX_BLOB_BYTES = 200 * 1024;

export function allowedPath(p: string): boolean {
	if (p.startsWith("research/hindsight/private/") || p === "research/hindsight/private") return false;
	if (p === "package.json" || p === "bun.lock") return true;
	return p.startsWith("src/") || p.startsWith("tests/unit/") || p.startsWith("research/hindsight/");
}

export interface BlobInput {
	path: string;
	/** null = deleted. */
	content: Uint8Array | null;
	/** git mode ("100644", "120000", "160000", …); worktree files report "100644"/"100755"/"120000". */
	mode: string;
}

export interface Finding {
	path: string;
	problem: string;
}

/** All findings for the given blobs and message. Pure; used by the CLI and the tests. */
export function inspect(blobs: readonly BlobInput[], deny: readonly DenyEntry[], message?: string): Finding[] {
	const findings: Finding[] = [];
	for (const b of blobs) {
		if (!allowedPath(b.path)) findings.push({ path: b.path, problem: "path outside the commit allowlist" });
		for (const d of denyHits(b.path, deny)) findings.push({ path: b.path, problem: `deny-list entry in path: ${d.raw}` });
		if (b.content === null) continue;
		if (b.mode === "120000") findings.push({ path: b.path, problem: "symlink" });
		if (b.mode === "160000") {
			findings.push({ path: b.path, problem: "submodule" });
			continue;
		}
		if (b.content.byteLength > MAX_BLOB_BYTES) findings.push({ path: b.path, problem: `blob over 200 KB (${b.content.byteLength} bytes)` });
		let text: string | undefined;
		if (b.content.includes(0)) findings.push({ path: b.path, problem: "binary blob (NUL byte)" });
		else {
			try {
				text = new TextDecoder("utf-8", { fatal: true }).decode(b.content);
			} catch {
				findings.push({ path: b.path, problem: "binary blob (invalid UTF-8)" });
			}
		}
		// Deny entries are checked on the raw bytes too, so a binary blob cannot hide them.
		const scan = text ?? new TextDecoder("latin1").decode(b.content);
		for (const d of denyHits(scan, deny)) findings.push({ path: b.path, problem: `deny-list entry in content: ${d.raw}` });
	}
	if (message !== undefined) for (const d of denyHits(message, deny)) findings.push({ path: "(commit message)", problem: `deny-list entry: ${d.raw}` });
	return findings;
}

function git(repo: string, args: string[]): Buffer {
	const r = spawnSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30 });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout;
}

/** Blobs in the git index that differ from HEAD (or all of them when there is no HEAD). */
export function stagedBlobs(repo: string): BlobInput[] {
	const hasHead = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "-q", "HEAD"]).status === 0;
	const raw = hasHead
		? git(repo, ["diff", "--cached", "--name-status", "-z", "--no-renames", "HEAD"]).toString()
		: git(repo, ["ls-files", "-s", "-z"]).toString();
	const out: BlobInput[] = [];
	if (!hasHead) {
		for (const rec of raw.split("\0").filter(Boolean)) {
			const m = /^(\d+) [0-9a-f]+ \d\t(.*)$/s.exec(rec);
			if (!m?.[1] || m[2] === undefined) continue;
			out.push({ path: m[2], mode: m[1], content: m[1] === "160000" ? new Uint8Array() : git(repo, ["cat-file", "blob", `:${m[2]}`]) });
		}
		return out;
	}
	const parts = raw.split("\0");
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const status = parts[i];
		const p = parts[i + 1];
		if (!status || p === undefined) continue;
		if (status === "D") {
			out.push({ path: p, mode: "", content: null });
			continue;
		}
		const ls = git(repo, ["ls-files", "-s", "-z", "--", p]).toString().split("\0")[0] ?? "";
		const mode = ls.split(" ")[0] ?? "";
		out.push({ path: p, mode, content: mode === "160000" ? new Uint8Array() : git(repo, ["cat-file", "blob", `:${p}`]) });
	}
	return out;
}

/** Worktree files at repo-relative `paths` (a missing file counts as deleted). */
export function worktreeBlobs(repo: string, paths: readonly string[]): BlobInput[] {
	return paths.map(p => {
		const rel = path.normalize(p).replaceAll(path.sep, "/");
		if (rel.startsWith("../") || path.isAbsolute(rel)) return { path: p, mode: "", content: new TextEncoder().encode("\0outside repo") };
		const abs = path.join(repo, rel);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(abs);
		} catch {
			return { path: rel, mode: "", content: null };
		}
		if (st.isSymbolicLink()) return { path: rel, mode: "120000", content: new TextEncoder().encode(fs.readlinkSync(abs)) };
		if (st.isDirectory()) return { path: rel, mode: "160000", content: new Uint8Array() };
		return { path: rel, mode: st.mode & 0o111 ? "100755" : "100644", content: fs.readFileSync(abs) };
	});
}

function main(argv: string[]): number {
	let repo = process.cwd();
	let denyFile: string | undefined;
	let message: string | undefined;
	let paths: string[] | undefined;
	let quiet = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--repo") repo = argv[++i] ?? "";
		else if (a === "--deny") denyFile = argv[++i];
		else if (a === "--message") message = argv[++i] ?? "";
		else if (a === "--message-file") message = fs.readFileSync(argv[++i] ?? "", "utf8");
		else if (a === "--quiet") quiet = true;
		else if (a === "--paths") {
			paths = argv.slice(i + 1);
			break;
		} else {
			console.error(`unknown argument: ${a}`);
			return 2;
		}
	}
	repo = git(repo, ["rev-parse", "--show-toplevel"]).toString().trim();
	let deny: DenyEntry[];
	try {
		deny = denyFile ? loadDenyList(denyFile) : loadDenyList();
	} catch (e) {
		console.error(`inspect-staged: cannot load the deny list (fail closed): ${(e as Error).message}`);
		return 2;
	}
	const blobs = paths ? worktreeBlobs(repo, paths) : stagedBlobs(repo);
	if (blobs.length === 0) {
		console.error("inspect-staged: nothing to inspect");
		return 2;
	}
	console.log(`inspect-staged: ${blobs.length} path(s) (${paths ? "worktree" : "index"})`);
	for (const b of blobs) {
		const size = b.content === null ? "deleted" : `${b.content.byteLength} bytes`;
		console.log(`  ${b.mode || "-"} ${b.path} (${size})`);
	}
	if (!quiet) {
		for (const b of blobs) {
			if (b.content === null || b.content.includes(0)) continue;
			console.log(`\n===== ${b.path} =====`);
			console.log(new TextDecoder().decode(b.content));
		}
		if (message !== undefined) console.log(`\n===== (commit message) =====\n${message}`);
	}
	const findings = inspect(blobs, deny, message);
	if (findings.length) {
		console.error(`\ninspect-staged: BLOCKED (${findings.length} finding(s))`);
		for (const f of findings) console.error(`  ${f.path}: ${f.problem}`);
		return 1;
	}
	console.log(`\ninspect-staged: clean (${deny.length} deny-list entries checked)`);
	return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
