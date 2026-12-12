/**
 * D2/D3 raw freeze (design §4.3, §4.5): read-only copies of the PM session
 * journals (complete lines only), the worker transcripts and reports of the
 * old PM's subagent folder, a no-hardlink clone of the library, and bare
 * clones of the doc repos. Every file gets size and sha256 in
 * `P/d2-pm/raw/manifest.json`. Source paths come from the private config
 * `P/d2-pm/sources.json`; nothing private lives in this file.
 *
 *   bun research/hindsight/datasets/pm.freeze.ts
 *
 * sources.json: { currentProject, oldPm: <jsonl>, pmV2Pointer: <json with sessionFile>, workersDir: <dir>,
 *   library: <git dir>, docRepos: { <project>: { path, ref, docs: [glob] } } }
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";

export interface Sources {
	/** Project id the PM serves (sessions, auto queries, worker items). */
	currentProject: string;
	oldPm: string;
	pmV2Pointer: string;
	workersDir: string;
	library: string;
	docRepos: Record<string, { path: string; ref: string; docs: string[] }>;
}

export interface FrozenFile {
	role: string;
	src: string;
	dst: string;
	bytes: number;
	sha256: string;
	lines?: number;
}

export const P = privateRoot();
export const D2 = path.join(P, "d2-pm");
export const RAW = path.join(D2, "raw");

/** The private source config `P/d2-pm/sources.json`. */
export function loadSources(): Sources {
	return JSON.parse(fs.readFileSync(assertPrivate(path.join(D2, "sources.json")), "utf8")) as Sources;
}

export function sha256File(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Copy `src` up to and including its last newline (a partly written last line is left out). */
export function copyCompleteLines(src: string, dst: string): { bytes: number; lines: number } {
	const buf = fs.readFileSync(src);
	const end = buf.lastIndexOf(10) + 1;
	const body = buf.subarray(0, end);
	writePrivate(dst, body);
	let lines = 0;
	for (let i = body.indexOf(10); i >= 0; i = body.indexOf(10, i + 1)) lines++;
	return { bytes: end, lines };
}

function git(args: string[], cwd?: string): string {
	const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString();
}

function freezeRepo(src: string, dst: string): { head: string; commits: number } {
	assertPrivate(dst);
	if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true });
	git(["clone", "--bare", "--no-hardlinks", "--quiet", src, dst]);
	const head = git(["rev-parse", "HEAD"], dst).trim();
	const commits = Number(git(["rev-list", "--count", "--all"], dst).trim());
	return { head, commits };
}

if (import.meta.main) {
	process.umask(0o077);
	const src = loadSources();
	ensurePrivateDir(RAW);
	const files: FrozenFile[] = [];
	const add = (role: string, from: string, to: string) => {
		const r = copyCompleteLines(from, to);
		files.push({ role, src: from, dst: to, bytes: r.bytes, lines: r.lines, sha256: sha256File(to) });
	};
	const pointer = JSON.parse(fs.readFileSync(src.pmV2Pointer, "utf8")) as { sessionFile: string };
	add("old-pm", src.oldPm, path.join(RAW, "sessions/old-pm.jsonl"));
	add("pm-v2", pointer.sessionFile, path.join(RAW, "sessions/pm-v2.jsonl"));
	const wdst = path.join(P, "d3-eng/raw/workers");
	ensurePrivateDir(wdst);
	for (const name of fs.readdirSync(src.workersDir).sort()) {
		const from = path.join(src.workersDir, name);
		if (!fs.statSync(from).isFile()) continue;
		if (name.endsWith(".jsonl")) add("worker-transcript", from, path.join(wdst, name));
		else if (name.endsWith(".md")) {
			const to = path.join(wdst, name);
			writePrivate(to, fs.readFileSync(from));
			files.push({ role: "worker-report", src: from, dst: to, bytes: fs.statSync(to).size, sha256: sha256File(to) });
		}
	}
	const repos: Record<string, { src: string; dst: string; head: string; commits: number; ref?: string }> = {};
	repos.library = { src: src.library, dst: path.join(RAW, "library.git"), ...freezeRepo(src.library, path.join(RAW, "library.git")) };
	const untracked = git(["status", "--porcelain", "--untracked-files=all"], src.library)
		.split("\n")
		.filter(Boolean);
	for (const [id, r] of Object.entries(src.docRepos)) {
		const dst = path.join(RAW, `docs-${id}.git`);
		repos[`docs:${id}`] = { src: r.path, dst, ref: r.ref, ...freezeRepo(r.path, dst) };
	}
	const manifest = {
		frozenAt: new Date().toISOString(),
		pmV2SessionFile: pointer.sessionFile,
		files,
		repos,
		libraryUncommitted: untracked,
		docRepos: src.docRepos,
	};
	writePrivate(path.join(RAW, "manifest.json"), JSON.stringify(manifest, null, 1));
	const total = files.reduce((s, f) => s + f.bytes, 0);
	console.log(`frozen ${files.length} files, ${total} bytes; repos ${Object.keys(repos).join(", ")}; library uncommitted ${untracked.length}`);
}
