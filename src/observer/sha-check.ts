/**
 * Checks the commit SHAs of the active work note against the project's git
 * repository, using only what the clone already holds (never fetches): does
 * each SHA name a commit, which branches point at it, and where the branches
 * the note names point now. The note-taker copies SHAs and labels such as
 * "local", "remote" or "MR head" from the conversation; these facts sit beside
 * them so the agent and the note-taker can tell the two apart.
 *
 * Never throws: no repository, no git or a slow git give a one-line "not
 * checked" note instead of facts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { GIT_LOCATION_ENV } from "../library/git";

/** Most distinct SHAs looked up from one note. */
const MAX_SHAS = 24;
/** Longest facts block (characters). */
const MAX_CHARS = 3_000;
/** Longest git may take for all lookups together before the check gives up. */
const TIMEOUT_MS = 1_500;
/** The remote whose branches "remote", "pushed" and "MR head" refer to. */
const REMOTE = "origin";

/**
 * A SHA-like token: 7–40 hex characters standing as a word of its own (not
 * part of a path, file name or longer identifier); ".." ranges are split.
 */
const SHA_TOKEN = /(?<=^|[\s([{"'`:,;=@*]|\.\.)[0-9a-fA-F]{7,40}(?=$|[\s)\]}"'`:,;!?*]|\.(?!\w)|\.\.)/g;
/** Labels saying a SHA is only in some local checkout. Checked before REMOTE_LABEL ("not pushed"). */
const LOCAL_LABEL = /\b(?:local(?:-only| only)?|unpushed|not pushed)\b/i;
/** Labels saying a SHA is what the server has. */
const REMOTE_LABEL = /\b(?:remote|origin|pushed|published|MR head)\b/i;
/** Text between two SHAs of one field that keeps a label with its SHA. */
const SEGMENT_SPLIT = /[;\n]/;

export interface ShaCheckOptions {
	now?: Date;
	timeoutMs?: number;
}

interface Occurrence {
	token: string;
	label?: "local" | "remote";
	/** Branch named next to the SHA, else the only branch the item names. */
	branch?: string;
}

interface Item {
	title: string;
	text: string;
	occurrences: Occurrence[];
	branches: string[];
}

type Lookup = { kind: "commit"; sha: string } | { kind: "missing" | "ambiguous" } | { kind: "other"; sha: string; type: string };

interface Repo {
	/** Local branch name → commit. */
	heads: Map<string, string>;
	/** "<remote>/<branch>" → commit. */
	remotes: Map<string, string>;
	/** Commit → branch refs pointing at it, as shown ("origin/x", "local x"). */
	pointing: Map<string, string[]>;
	lookups: Map<string, Lookup>;
	/** mtime of FETCH_HEAD, when the clone was ever fetched. */
	fetchedAt?: Date;
}

class GitFailure extends Error {}

function isShaLike(token: string): boolean {
	return /[a-f]/i.test(token) && /\d/.test(token);
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Branches the text names, in order of first mention: any of `candidates` (as "b"
 * or "origin/b"), and any name written after the word "branch" even when this
 * clone has no such branch.
 */
function branchesIn(text: string, candidates: readonly string[]): string[] {
	const found: { name: string; at: number }[] = [];
	for (const name of candidates) {
		if (!text.includes(name)) continue;
		const m = new RegExp(`(?<![\\w./-])(?:${escapeRe(REMOTE)}/)?${escapeRe(name)}(?![\\w/-]|\\.\\w)`).exec(text);
		if (m) found.push({ name, at: m.index });
	}
	for (const m of text.matchAll(new RegExp(`\\bbranch:?\\s+(?:${escapeRe(REMOTE)}/)?([\\w.-]+(?:/[\\w.-]+)*)`, "gi"))) {
		const name = (m[1] ?? "").replace(/\.+$/, "");
		if (name && !/^[A-Za-z]+$/.test(name)) found.push({ name, at: m.index + m[0].length - (m[1] ?? "").length });
	}
	// A longer name containing a shorter one at the same place wins (a/b-2 over a/b).
	found.sort((a, b) => a.at - b.at || b.name.length - a.name.length);
	const out: string[] = [];
	for (const f of found) if (!out.some(o => o.includes(f.name))) out.push(f.name);
	return out;
}

/** The SHA tokens of a note, by item ("- **title**" lines start items). */
function parseNote(note: string): Item[] {
	const items: Item[] = [];
	let current: Item | undefined;
	for (const line of note.split("\n")) {
		const head = /^- \*\*(.+?)\*\*/.exec(line);
		if (head?.[1]) {
			current = { title: head[1], text: "", occurrences: [], branches: [] };
			items.push(current);
		} else if (!current) {
			current = { title: "(outside any item)", text: "", occurrences: [], branches: [] };
			items.push(current);
		}
		current.text += `${line}\n`;
	}
	return items;
}

/** Fill each item's occurrences and named branches, given the repository's branch names. */
function readItems(items: Item[], branchNames: readonly string[]): void {
	for (const item of items) {
		item.branches = branchesIn(item.text, branchNames);
		const only = item.branches.length === 1 ? item.branches[0] : undefined;
		for (const segment of item.text.split(SEGMENT_SPLIT)) {
			let from = 0;
			const segBranch = branchesIn(segment, branchNames)[0];
			for (const m of segment.matchAll(SHA_TOKEN)) {
				const token = m[0].toLowerCase();
				if (!isShaLike(token)) continue;
				const end = m.index + m[0].length;
				const paren = /^\s*\(([^)]*)\)/.exec(segment.slice(end));
				const context = `${segment.slice(from, m.index)} ${paren?.[1] ?? ""}`;
				// Paths and branch names are not labels ("~/.local/...", "origin/x" is handled as a branch).
				const words = context.replace(/\S*\/\S*/g, " ");
				const remoteBranch = new RegExp(`(?<![\\w./-])${escapeRe(REMOTE)}/`).test(context);
				const label = LOCAL_LABEL.test(words) ? "local" : remoteBranch || REMOTE_LABEL.test(words) ? "remote" : undefined;
				item.occurrences.push({ token, label, branch: segBranch ?? only });
				// The next SHA's label starts after this one's "(...)".
				from = end + (paren?.[0].length ?? 0);
			}
		}
	}
}

function gitEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
	for (const k of GIT_LOCATION_ENV) delete env[k];
	return env;
}

/** Read refs, look up tokens and find FETCH_HEAD; throws GitFailure with a short reason. */
async function readRepo(repo: string, tokens: readonly string[], timeoutMs: number): Promise<Repo> {
	if (!fs.existsSync(repo)) throw new GitFailure(`${repo} does not exist`);
	const env = gitEnv();
	const procs: Bun.Subprocess[] = [];
	const run = async (args: string[], input?: string): Promise<string> => {
		let proc: Bun.Subprocess;
		try {
			proc = Bun.spawn(["git", "-C", repo, ...args], {
				stdin: input === undefined ? "ignore" : Buffer.from(input),
				stdout: "pipe",
				stderr: "pipe",
				env,
			});
		} catch (err) {
			throw new GitFailure(`git is not available (${err instanceof Error ? err.message : String(err)})`);
		}
		procs.push(proc);
		const [out, errText, code] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		if (code !== 0) {
			const first = errText.trim().split("\n")[0] ?? "";
			throw new GitFailure(/not a git repository/i.test(first) ? `no git repository at ${repo}` : `git ${args[0]} failed: ${first.slice(0, 160)}`);
		}
		return out;
	};
	const work = Promise.all([
		run(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
		run(["for-each-ref", "--format=%(objectname) %(refname) %(symref)", "refs/heads", "refs/remotes"]),
		run(["-c", "core.disambiguate=commit", "cat-file", "--batch-check=%(objectname) %(objecttype)"], `${tokens.join("\n")}\n`),
	]);
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new GitFailure(`git took longer than ${timeoutMs} ms`)), timeoutMs);
	let results: [string, string, string];
	try {
		results = await Promise.race([work, timeout]);
	} catch (err) {
		for (const p of procs) p.kill();
		work.catch(() => {});
		throw err;
	} finally {
		clearTimeout(timer);
	}
	const [commonDir, refsOut, objectsOut] = results;

	const heads = new Map<string, string>();
	const remotes = new Map<string, string>();
	const pointing = new Map<string, string[]>();
	for (const line of refsOut.split("\n")) {
		const [sha, ref, symref] = line.split(" ");
		if (!sha || !ref || symref) continue;
		let shown: string;
		if (ref.startsWith("refs/heads/")) {
			shown = ref.slice("refs/heads/".length);
			heads.set(shown, sha);
			shown = `local ${shown}`;
		} else {
			shown = ref.slice("refs/remotes/".length);
			remotes.set(shown, sha);
		}
		const list = pointing.get(sha) ?? [];
		list.push(shown);
		pointing.set(sha, list);
	}
	const lookups = new Map<string, Lookup>();
	const lines = objectsOut.split("\n");
	tokens.forEach((token, i) => {
		const [first, second] = (lines[i] ?? "").split(" ");
		if (second === "missing" || second === "ambiguous") lookups.set(token, { kind: second });
		else if (first && second === "commit") lookups.set(token, { kind: "commit", sha: first });
		else if (first && second) lookups.set(token, { kind: "other", sha: first, type: second });
		else lookups.set(token, { kind: "missing" });
	});
	let fetchedAt: Date | undefined;
	try {
		fetchedAt = fs.statSync(path.join(commonDir.trim(), "FETCH_HEAD")).mtime;
	} catch {
		fetchedAt = undefined;
	}
	return { heads, remotes, pointing, lookups, fetchedAt };
}

function stamp(d: Date): string {
	return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function age(ms: number): string {
	const min = Math.max(0, Math.round(ms / 60_000));
	if (min < 120) return `${min} min`;
	const h = Math.round(min / 60);
	return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

function short(sha: string | undefined): string {
	return sha ? sha.slice(0, 8) : "none";
}

/** Order refs pointing at a commit: the remote's branches, then local ones, then others; at most four. */
function refsAt(repo: Repo, sha: string): string {
	const rank = (ref: string) => (ref.startsWith(`${REMOTE}/`) ? 0 : ref.startsWith("local ") ? 1 : 2);
	const refs = [...(repo.pointing.get(sha) ?? [])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
	if (refs.length === 0) return "no branch points at it";
	const shown = refs.slice(0, 4).join(", ");
	return `at ${shown}${refs.length > 4 ? ` and ${refs.length - 4} more` : ""}`;
}

function shaFact(repo: Repo, token: string): { line: string; flag: boolean } {
	const found = repo.lookups.get(token) ?? { kind: "missing" };
	const shown = token.length > 12 ? `${token.slice(0, 8)}…` : token;
	switch (found.kind) {
		case "commit":
			return { line: `${short(found.sha)}: commit, ${refsAt(repo, found.sha)}`, flag: false };
		case "missing":
			return { line: `${shown}: no such commit in this repository`, flag: true };
		case "ambiguous":
			return { line: `${shown}: ambiguous, several commits start with it`, flag: true };
		case "other":
			return { line: `${shown}: not a commit (a ${found.type})`, flag: true };
	}
}

/** Contradictions between an occurrence's label and where its branch points. */
function labelCheck(repo: Repo, o: Occurrence): string | undefined {
	if (!o.label || !o.branch) return undefined;
	const found = repo.lookups.get(o.token);
	const sha = found && (found.kind === "commit" || found.kind === "other") ? found.sha : undefined;
	const shown = short(sha ?? o.token);
	const remoteRef = `${REMOTE}/${o.branch}`;
	const remote = repo.remotes.get(remoteRef);
	if (o.label === "remote") {
		if (!remote) return `the notes call ${shown} remote, but there is no ${remoteRef} as of the last fetch`;
		if (remote !== sha) return `the notes call ${shown} remote, but ${remoteRef} is ${short(remote)}`;
		return undefined;
	}
	const local = repo.heads.get(o.branch);
	if (local && local !== sha) return `the notes call ${shown} local, but local ${o.branch} is ${short(local)}`;
	if (remote && remote === sha) return `the notes call ${shown} local, but ${remoteRef} already points at it (pushed)`;
	return undefined;
}

function render(items: readonly Item[], repo: Repo, repoPath: string, now: Date): string {
	const fetched = repo.fetchedAt
		? `The ${REMOTE}/* refs are as of the last fetch, ${stamp(repo.fetchedAt)} (${age(now.getTime() - repo.fetchedAt.getTime())} before this check)`
		: `This clone was never fetched, so its ${REMOTE}/* refs are only what pushes from it left`;
	const header = [
		`## Git facts (checked ${stamp(now)} in ${repoPath}; local git data only, nothing fetched)`,
		`Checked by a program, not written by the note-taker; where they disagree with the notes' labels (local, remote, pushed, MR head), these win. ${fetched}. "local" means a branch of this clone; worker checkouts elsewhere are not seen. Lines starting with "!" contradict the notes.`,
	];
	const body: string[] = [];
	for (const item of items) {
		const lines: string[] = [];
		const flags: string[] = [];
		const seen = new Set<string>();
		for (const o of item.occurrences) {
			const check = labelCheck(repo, o);
			if (check && !flags.includes(`! ${check}`)) flags.push(`! ${check}`);
			if (seen.has(o.token)) continue;
			seen.add(o.token);
			const fact = shaFact(repo, o.token);
			(fact.flag ? flags : lines).push(fact.flag ? `! ${fact.line}` : fact.line);
		}
		for (const b of item.branches) {
			const remote = repo.remotes.get(`${REMOTE}/${b}`);
			const local = repo.heads.get(b);
			lines.unshift(`branch ${b}: ${REMOTE}/${b} ${remote ? short(remote) : "absent"}; local ${local ? short(local) : "absent"}`);
		}
		if (lines.length === 0 && flags.length === 0) continue;
		const title = item.title.length > 70 ? `${item.title.slice(0, 69)}…` : item.title;
		body.push(`- ${title}`, ...[...flags, ...lines].map(l => `  - ${l}`));
	}
	let text = [...header, ...body].join("\n");
	if (text.length > MAX_CHARS) text = `${text.slice(0, text.lastIndexOf("\n", MAX_CHARS - 40))}\n(more git facts cut to fit)`;
	return text;
}

/**
 * The git facts block for the SHAs in `note`, checked in `repo`. Undefined
 * when there is no repository path or the note names no SHA; a one-line
 * "not checked" note when git cannot answer in time.
 */
export async function checkShas(note: string, repo: string | undefined, opts: ShaCheckOptions = {}): Promise<string | undefined> {
	if (!repo) return undefined;
	const items = parseNote(note);
	const tokens: string[] = [];
	for (const m of note.matchAll(SHA_TOKEN)) {
		const t = m[0].toLowerCase();
		if (isShaLike(t) && !tokens.includes(t)) tokens.push(t);
	}
	if (tokens.length === 0) return undefined;
	const checked = tokens.slice(0, MAX_SHAS);
	try {
		const data = await readRepo(repo, checked, opts.timeoutMs ?? TIMEOUT_MS);
		// Plain words such as "main" would match ordinary prose, so only names with "/", "-", digits and the like are looked for.
		const remoteNames = [...data.remotes.keys()].filter(r => r.startsWith(`${REMOTE}/`)).map(r => r.slice(REMOTE.length + 1));
		const names = [...new Set([...data.heads.keys(), ...remoteNames])].filter(n => !/^[A-Za-z]+$/.test(n) && n !== "HEAD" && !n.endsWith("/HEAD"));
		readItems(items, names);
		for (const item of items) item.occurrences = item.occurrences.filter(o => checked.includes(o.token));
		let text = render(items, data, repo, opts.now ?? new Date());
		if (tokens.length > checked.length) text += `\n(${tokens.length - checked.length} more SHAs not checked)`;
		return text;
	} catch (err) {
		const reason = err instanceof GitFailure ? err.message : `unexpected error: ${String(err).slice(0, 160)}`;
		return `(Git facts: the SHAs in these notes were not checked: ${reason}.)`;
	}
}
