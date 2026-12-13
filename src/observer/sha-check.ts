/**
 * Checks the commit SHAs of the active work note against the project's git
 * repository, using only what the clone already holds (never fetches): does
 * each SHA name a commit, which branches point at it, and where the branches
 * the note names point now. A SHA the clone lacks is also looked up in the
 * worker checkout its item names, since workers commit locally before they
 * push. The note-taker copies SHAs and labels such as "local", "remote" or
 * "MR head" from the conversation; these facts sit beside them so the agent
 * and the note-taker can tell the two apart.
 *
 * Never throws: no repository, no git or a slow git give a one-line "not
 * checked" note instead of facts; a checkout that cannot answer is skipped.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { GIT_LOCATION_ENV } from "../library/git";

/** Most distinct SHAs looked up from one note. */
const MAX_SHAS = 24;
/** Most worker checkouts looked in for one note. */
const MAX_CHECKOUTS = 8;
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
	/** Existing directories named on the item's "Checkout:" line (worker checkouts). */
	checkouts: string[];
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
	/** Lookups in the worker checkouts that answered in time, by checkout path. */
	elsewhere: Map<string, Map<string, Lookup>>;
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

/** Existing directories named on a "Checkout:" line ("~/" expanded). */
function checkoutPaths(line: string): string[] {
	const out: string[] = [];
	for (const m of line.matchAll(/(?<![\w.~-])(?:~\/|\/)[^\s;,()]+/g)) {
		const p = m[0].replace(/\.+$/, "");
		const abs = p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p;
		try {
			if (fs.statSync(abs).isDirectory()) out.push(abs);
		} catch {
			// a removed checkout is simply not looked in
		}
	}
	return out;
}

/** The items of a note ("- **title**" lines start items) with the checkouts they name. */
function parseNote(note: string): Item[] {
	const items: Item[] = [];
	let current: Item | undefined;
	for (const line of note.split("\n")) {
		const head = /^- \*\*(.+?)\*\*/.exec(line);
		if (head?.[1]) {
			current = { title: head[1], text: "", occurrences: [], branches: [], checkouts: [] };
			items.push(current);
		} else if (!current) {
			current = { title: "(outside any item)", text: "", occurrences: [], branches: [], checkouts: [] };
			items.push(current);
		}
		current.text += `${line}\n`;
		if (/^\s*- Checkout:/i.test(line)) current.checkouts.push(...checkoutPaths(line));
	}
	return items;
}

/** Distinct SHA-like tokens of `text`, lower-cased, in order. */
function shaTokens(text: string): string[] {
	const tokens: string[] = [];
	for (const m of text.matchAll(SHA_TOKEN)) {
		const t = m[0].toLowerCase();
		if (isShaLike(t) && !tokens.includes(t)) tokens.push(t);
	}
	return tokens;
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

/** Environment for read-only git; `ceiling` stops git from finding a repository above that directory. */
function gitEnv(ceiling?: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
	for (const k of GIT_LOCATION_ENV) delete env[k];
	if (ceiling) env.GIT_CEILING_DIRECTORIES = ceiling;
	return env;
}

const CAT_FILE = ["-c", "core.disambiguate=commit", "cat-file", "--batch-check=%(objectname) %(objecttype)"];

function parseLookups(out: string, tokens: readonly string[]): Map<string, Lookup> {
	const lookups = new Map<string, Lookup>();
	const lines = out.split("\n");
	tokens.forEach((token, i) => {
		const [first, second] = (lines[i] ?? "").split(" ");
		if (second === "missing" || second === "ambiguous") lookups.set(token, { kind: second });
		else if (first && second === "commit") lookups.set(token, { kind: "commit", sha: first });
		else if (first && second) lookups.set(token, { kind: "other", sha: first, type: second });
		else lookups.set(token, { kind: "missing" });
	});
	return lookups;
}

/**
 * Read refs, look up tokens and find FETCH_HEAD in `repo`, and look up each
 * checkout's tokens there, all in parallel within one time limit. Throws
 * GitFailure with a short reason when `repo` cannot answer; a checkout that
 * is no repository, fails or is too slow is left out.
 */
async function readRepo(repo: string, tokens: readonly string[], checkouts: Map<string, string[]>, timeoutMs: number): Promise<Repo> {
	if (!fs.existsSync(repo)) throw new GitFailure(`${repo} does not exist`);
	const procs: Bun.Subprocess[] = [];
	const run = async (dir: string, args: string[], input: string | undefined, env: Record<string, string | undefined>): Promise<string> => {
		let proc: Bun.Subprocess;
		try {
			proc = Bun.spawn(["git", "-C", dir, ...args], {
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
			throw new GitFailure(/not a git repository/i.test(first) ? `no git repository at ${dir}` : `git ${args[0]} failed: ${first.slice(0, 160)}`);
		}
		return out;
	};
	const env = gitEnv();
	const work = Promise.all([
		run(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], undefined, env),
		run(repo, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", "refs/heads", "refs/remotes"], undefined, env),
		run(repo, CAT_FILE, `${tokens.join("\n")}\n`, env),
	]);
	work.catch(() => {});
	const elsewhere = new Map<string, Map<string, Lookup>>();
	const side = Promise.all(
		[...checkouts].map(([dir, wanted]) =>
			run(dir, CAT_FILE, `${wanted.join("\n")}\n`, gitEnv(path.dirname(dir))).then(
				out => void elsewhere.set(dir, parseLookups(out, wanted)),
				() => undefined,
			),
		),
	);
	const { promise: expired, resolve: expire } = Promise.withResolvers<"expired">();
	const timer = setTimeout(() => expire("expired"), timeoutMs);
	let results: [string, string, string];
	try {
		const first = await Promise.race([work, expired]);
		if (first === "expired") throw new GitFailure(`git took longer than ${timeoutMs} ms`);
		results = first;
		// Checkouts get what is left of the time limit; the ones still running are dropped.
		await Promise.race([side, expired]);
	} finally {
		clearTimeout(timer);
		for (const p of procs) if (p.exitCode === null) p.kill();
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
	let fetchedAt: Date | undefined;
	try {
		fetchedAt = fs.statSync(path.join(commonDir.trim(), "FETCH_HEAD")).mtime;
	} catch {
		fetchedAt = undefined;
	}
	// A copy: a checkout lookup finishing after the time limit must not change what is rendered.
	return { heads, remotes, pointing, lookups: parseLookups(objectsOut, tokens), elsewhere: new Map(elsewhere), fetchedAt };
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

/** The commit `token` names: in this clone, else in a checkout the item names. */
function commitOf(repo: Repo, item: Item, token: string): { sha: string; checkout?: string } | undefined {
	const here = repo.lookups.get(token);
	if (here?.kind === "commit") return { sha: here.sha };
	for (const dir of item.checkouts) {
		const there = repo.elsewhere.get(dir)?.get(token);
		if (there?.kind === "commit") return { sha: there.sha, checkout: dir };
	}
	return undefined;
}

/** What a SHA is. Never a "!" line: a commit only a worker has, or a SHA nobody has, contradicts no label by itself. */
function shaFact(repo: Repo, item: Item, token: string): string {
	const shown = token.length > 12 ? `${token.slice(0, 8)}…` : token;
	const here = repo.lookups.get(token);
	if (here?.kind === "ambiguous") return `${shown}: ambiguous in this clone, several commits start with it`;
	if (here?.kind === "other") return `${shown}: not a commit in this clone (a ${here.type})`;
	const commit = commitOf(repo, item, token);
	if (commit?.checkout) return `${short(commit.sha)}: commit in ${commit.checkout} (worker checkout), not in this clone`;
	if (commit) return `${short(commit.sha)}: commit, ${refsAt(repo, commit.sha)}`;
	const looked = item.checkouts.some(dir => repo.elsewhere.has(dir));
	return `${shown}: not found in this clone${looked ? " or the item's checkout" : ""}`;
}

/**
 * Contradictions between an occurrence's label and origin: a SHA called remote
 * that origin/<branch> is not at, or one called local that origin/<branch> is at.
 */
function labelCheck(repo: Repo, item: Item, o: Occurrence): string | undefined {
	if (!o.label || !o.branch) return undefined;
	const sha = commitOf(repo, item, o.token)?.sha;
	const shown = short(sha ?? o.token);
	const remoteRef = `${REMOTE}/${o.branch}`;
	const remote = repo.remotes.get(remoteRef);
	if (o.label === "remote") {
		if (!remote) return `the notes call ${shown} remote, but there is no ${remoteRef} as of the last fetch`;
		if (remote !== sha) return `the notes call ${shown} remote, but ${remoteRef} is ${short(remote)}`;
		return undefined;
	}
	if (remote && remote === sha) return `the notes call ${shown} local, but ${remoteRef} already points at it (pushed)`;
	return undefined;
}

function render(items: readonly Item[], repo: Repo, repoPath: string, now: Date): string {
	const fetched = repo.fetchedAt
		? `The ${REMOTE}/* refs are as of the last fetch, ${stamp(repo.fetchedAt)} (${age(now.getTime() - repo.fetchedAt.getTime())} before this check)`
		: `This clone was never fetched, so its ${REMOTE}/* refs are only what pushes from it left`;
	const header = [
		`## Git facts (checked ${stamp(now)} in ${repoPath}; local git data only, nothing fetched)`,
		`Checked by a program, not written by the note-taker; where they disagree with the notes' labels (local, remote, pushed, MR head), these win. ${fetched}. "local" means a branch of this clone; a SHA this clone lacks is also looked up in the checkout its item names. Lines starting with "!" are labels that contradict origin.`,
	];
	const body: string[] = [];
	for (const item of items) {
		const lines: string[] = [];
		const flags: string[] = [];
		const seen = new Set<string>();
		for (const o of item.occurrences) {
			const check = labelCheck(repo, item, o);
			if (check && !flags.includes(`! ${check}`)) flags.push(`! ${check}`);
			if (seen.has(o.token)) continue;
			seen.add(o.token);
			lines.push(shaFact(repo, item, o.token));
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
	const tokens = shaTokens(note);
	if (tokens.length === 0) return undefined;
	const checked = tokens.slice(0, MAX_SHAS);
	// Each checkout an item names is asked about that item's SHAs (at most MAX_CHECKOUTS checkouts).
	const checkouts = new Map<string, string[]>();
	for (const item of items) {
		const wanted = shaTokens(item.text).filter(t => checked.includes(t));
		if (wanted.length === 0) continue;
		for (const dir of item.checkouts) {
			const list = checkouts.get(dir) ?? (checkouts.size < MAX_CHECKOUTS ? [] : undefined);
			if (!list) continue;
			for (const t of wanted) if (!list.includes(t)) list.push(t);
			checkouts.set(dir, list);
		}
	}
	try {
		const data = await readRepo(repo, checked, checkouts, opts.timeoutMs ?? TIMEOUT_MS);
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
