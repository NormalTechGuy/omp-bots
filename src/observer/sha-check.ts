/**
 * Checks the commit SHAs of the active work note against the project's git
 * repository, using only what the clone already holds (never fetches, never
 * lazy-fetches): does each SHA name a commit, which branches point at it, and
 * where the branches the note names point now. A SHA the clone lacks is also
 * looked up in the worker checkout its item names, since workers commit
 * locally before they push. The note-taker copies SHAs and labels such as
 * "local", "pushed", "remote" or "MR head" from the conversation; these facts
 * sit beside them so the agent and the note-taker can tell the two apart.
 *
 * Labels are read as four different claims: "remote"/"MR head"/"origin/<b>"
 * say the SHA is the tip of origin/<b>; "pushed" says origin/<b> contains it;
 * "unpushed"/"local only" say origin/<b> does not contain it; a bare "local"
 * claims nothing about origin. Only a claim the tracking refs contradict gets
 * a "!" line; where the SHA, its branch or its ancestry is unclear the check
 * says nothing about the label.
 *
 * Never throws: no repository, no git or a slow git give a one-line "not
 * checked" note instead of facts; a checkout that cannot answer is skipped.
 * Every git process runs in its own process group and is killed and reaped
 * when the time limit ends.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { GIT_LOCATION_ENV } from "../library/git";

/** Most distinct SHAs looked up from one note. */
const MAX_SHAS = 24;
/** Most worker checkout paths tried for one note. */
const MAX_CHECKOUTS = 8;
/** Most `merge-base --is-ancestor` questions asked for one note. */
const MAX_ANCESTRY = 16;
/** Hard cap on what the check returns (characters), trailers and "not checked" lines included. */
const MAX_CHARS = 3_000;
/** Longest the whole check may take, path lookups included, before it gives up. */
const TIMEOUT_MS = 1_500;
/** After the time limit: how long git gets after SIGTERM, then how long to wait for its exit after SIGKILL. */
const TERM_GRACE_MS = 100;
const REAP_MS = 1_000;
/** The remote whose branches the labels refer to. */
const REMOTE = "origin";
/** Variables that would make git read other objects or refs than those of the directory asked about. */
const GIT_REDIRECT_ENV = [
	...GIT_LOCATION_ENV,
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_CEILING_DIRECTORIES",
	"GIT_DISCOVERY_ACROSS_FILESYSTEM",
	"GIT_REPLACE_REF_BASE",
];

/**
 * A SHA-like token: 7–40 hex characters standing as a word of its own (not
 * part of a file name or longer identifier); ".." ranges are split. URLs and
 * anything with a "/" are blanked out before matching.
 */
const SHA_TOKEN = /(?<=^|[\s([{"'`:,;=@*]|\.\.)[0-9a-fA-F]{7,40}(?=$|[\s)\]}"'`:,;!?*]|\.(?!\w)|\.\.)/g;
const URL_SPAN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const PATH_SPAN = /\S*\/\S*/g;
/** A field that holds SHAs only: there, all-letter or all-digit hex counts too when git resolves it. */
const SHA_FIELD = /^\s*-\s*(?:last\s+)?sha\s*:/i;
const CHECKOUT_FIELD = /^\s*-\s*checkout\s*:/i;
/** Checked in this order: "not pushed" before "pushed", and any other negation makes the label unclear. */
const UNPUSHED_LABEL = /\b(?:unpushed|not (?:yet )?pushed|local[- ]only|only local)\b/i;
const NEGATION = /\b(?:not|no longer|never|isn't|wasn't)\b/i;
const PUSHED_LABEL = /\b(?:pushed|published|contained in|ancestor of|merged into)\b/i;
/** Only affirmative tip words; a mere mention of origin/<b> is no tip claim. */
const TIP_LABEL = /\b(?:remote(?: head| tip)?|MR head)\b/i;
const LOCAL_LABEL = /\blocal\b/i;
const BRANCH_NAME = "([\\w.-]+(?:/[\\w.-]+)*)";

export interface ShaCheckOptions {
	now?: Date;
	timeoutMs?: number;
}

/** The check's text; `checked` is false when it is a one-line "not checked" note instead of facts. */
export interface ShaFacts {
	checked: boolean;
	text: string;
}

/** tip: the SHA is origin/<b>'s tip; pushed: origin/<b> contains it; unpushed: it does not; local: no claim about origin. */
type Label = "tip" | "pushed" | "unpushed" | "local";

interface Occurrence {
	token: string;
	/** All-letter or all-digit token from a SHA field: shown only when git resolves it. */
	loose: boolean;
	label?: Label;
	/** The comma- or semicolon-separated part of the line the SHA stands in. */
	clause: string;
	/** Set once the clone's branch names are known: the branch the SHA goes with, if that is clear. */
	branch?: string;
}

interface Item {
	title: string;
	text: string;
	occurrences: Occurrence[];
	/** Paths written on the item's "Checkout:" line ("~/" expanded), not yet checked. */
	checkoutPaths: string[];
	branches: string[];
}

type Lookup = { kind: "commit"; sha: string } | { kind: "missing" | "ambiguous" } | { kind: "other"; sha: string; type: string };

interface Facts {
	/** Local branch name → commit. */
	heads: Map<string, string>;
	/** "<remote>/<branch>" → commit. */
	remotes: Map<string, string>;
	/** Commit → branch refs pointing at it, as shown ("origin/x", "local x"). */
	pointing: Map<string, string[]>;
	lookups: Map<string, Lookup>;
	/** Lookups in the worker checkouts that answered in time, by the path as the note writes it. */
	elsewhere: Map<string, Map<string, Lookup>>;
	/** "<x> <y>" → whether commit y contains commit x; absent when unknown. */
	contains: Map<string, boolean>;
	/** When FETCH_HEAD was last written; "none" when there is none; undefined when unknown. */
	fetchHead?: Date | "none";
}

class GitFailure extends Error {}

const EXPIRED = Symbol("expired");

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `text` with URLs and anything containing "/" replaced by spaces of the same length. */
function maskPaths(text: string): string {
	return text.replace(URL_SPAN, m => " ".repeat(m.length)).replace(PATH_SPAN, m => " ".repeat(m.length));
}

/** The parts of a line between commas and semicolons outside parentheses. */
function clausesOf(line: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "(") depth++;
		else if (ch === ")") depth = Math.max(0, depth - 1);
		else if ((ch === "," || ch === ";") && depth === 0) {
			out.push(line.slice(start, i));
			start = i + 1;
		}
	}
	out.push(line.slice(start));
	return out;
}

/**
 * The claim a SHA's label makes, from the text before it in its clause and its
 * own "(...)". A tip claim needs a tip word or a direct pairing: "origin/<b> SHA"
 * or "SHA (origin/<b>)" (optionally "... tip ..." / "... head ..." inside).
 */
function labelOf(before: string, paren: string): Label | undefined {
	const words = `${before} ${paren}`.replace(PATH_SPAN, " ");
	if (UNPUSHED_LABEL.test(words)) return "unpushed";
	if (NEGATION.test(words)) return undefined;
	if (PUSHED_LABEL.test(words)) return "pushed";
	const origin = `${escapeRe(REMOTE)}/[\\w.-]+(?:/[\\w.-]+)*`;
	const paired =
		new RegExp(`(?<![\\w./-])${origin}\\s*:?\\s*$`).test(before) || new RegExp(`^\\s*${origin}(?:\\s+(?:tip|head)\\b.*)?\\s*$`, "i").test(paren);
	if (paired || TIP_LABEL.test(words)) return "tip";
	return LOCAL_LABEL.test(words) ? "local" : undefined;
}

/** Items of a note ("- **title**" lines start items), their SHA occurrences and checkout paths. String work only. */
function parseNote(note: string): Item[] {
	const items: Item[] = [];
	let current: Item | undefined;
	for (const line of note.split("\n")) {
		const head = /^- \*\*(.+?)\*\*/.exec(line);
		if (head?.[1] || !current) {
			current = { title: head?.[1] ?? "(outside any item)", text: "", occurrences: [], checkoutPaths: [], branches: [] };
			items.push(current);
		}
		current.text += `${line}\n`;
		if (CHECKOUT_FIELD.test(line)) {
			for (const m of line.matchAll(/(?<![\w.~-])(?:~\/|\/)[^\s;,()]+/g)) {
				const p = m[0].replace(/\.+$/, "");
				current.checkoutPaths.push(p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p);
			}
		}
		const shaField = SHA_FIELD.test(line);
		for (const clause of clausesOf(line)) {
			let from = 0;
			for (const m of maskPaths(clause).matchAll(SHA_TOKEN)) {
				const token = m[0].toLowerCase();
				const strict = /[a-f]/.test(token) && /\d/.test(token);
				if (!strict && !shaField) continue;
				const end = m.index + m[0].length;
				const paren = /^\s*\(([^)]*)\)/.exec(clause.slice(end));
				const label = labelOf(clause.slice(from, m.index), paren?.[1] ?? "");
				current.occurrences.push({ token, loose: !strict, label, clause });
				// The next SHA's label starts after this one's "(...)".
				from = end + (paren?.[0].length ?? 0);
			}
		}
	}
	return items;
}

/**
 * Branches the text names, in order of first mention, exact names once:
 * explicit "origin/<b>" and "branch <b>" forms (a plain word only when this
 * clone knows it), and any of `known` written on its own.
 */
function branchMentions(text: string, known: ReadonlySet<string>, implicit: readonly string[]): string[] {
	const found: { name: string; at: number }[] = [];
	const add = (raw: string | undefined, at: number, plainOk: boolean) => {
		const name = (raw ?? "").replace(/\.+$/, "");
		if (!name || name === "HEAD" || name.endsWith("/HEAD")) return;
		if (/^[A-Za-z]+$/.test(name) && !plainOk) return;
		found.push({ name, at });
	};
	for (const m of text.matchAll(new RegExp(`(?<![\\w./-])${escapeRe(REMOTE)}/${BRANCH_NAME}`, "g"))) add(m[1], m.index, true);
	for (const m of text.matchAll(new RegExp(`\\bbranch:?\\s+(?:${escapeRe(REMOTE)}/)?${BRANCH_NAME}`, "gi"))) {
		add(m[1], m.index, known.has((m[1] ?? "").replace(/\.+$/, "")));
	}
	for (const name of implicit) {
		if (!text.includes(name)) continue;
		const m = new RegExp(`(?<![\\w./-])${escapeRe(name)}(?![\\w/-]|\\.\\w)`).exec(text);
		if (m) add(name, m.index, false);
	}
	found.sort((a, b) => a.at - b.at);
	return [...new Set(found.map(f => f.name))];
}

/** Bind each occurrence to the one branch its clause names, else the item's only branch; unclear → none. */
function bindBranches(items: Item[], facts: Facts): void {
	const known = new Set([...facts.heads.keys(), ...[...facts.remotes.keys()].filter(r => r.startsWith(`${REMOTE}/`)).map(r => r.slice(REMOTE.length + 1))]);
	// Written on their own, only names that cannot be ordinary words ("main" can) count.
	const implicit = [...known].filter(n => !/^[A-Za-z]+$/.test(n) && n !== "HEAD" && !n.endsWith("/HEAD"));
	for (const item of items) {
		item.branches = branchMentions(item.text, known, implicit);
		for (const o of item.occurrences) {
			const here = branchMentions(o.clause, known, implicit);
			if (here.length === 1) o.branch = here[0];
			else if (here.length === 0 && item.branches.length === 1) o.branch = item.branches[0];
		}
	}
}

/** Read-only git environment: no lazy fetch, no redirection, no repository discovery above `root`. */
function gitEnv(root: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const k of GIT_REDIRECT_ENV) delete env[k];
	return {
		...env,
		GIT_CEILING_DIRECTORIES: path.dirname(root),
		GIT_NO_LAZY_FETCH: "1",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		LC_ALL: "C",
	};
}

interface GitResult {
	code: number | null;
	out: string;
	err: string;
}

/** Git processes of one check, each in its own process group so it can be killed with its children. */
class GitPool {
	readonly #procs: { child: ChildProcess; exited: Promise<void> }[] = [];
	#closed = false;

	/** No git starts after this: a lookup whose path resolves late is rejected instead of run. */
	close(): void {
		this.#closed = true;
	}

	/** Run git in `dir` (canonical path) and collect its output; rejects when the pool is closed or git cannot be started. */
	run(dir: string, args: string[], input?: string): Promise<GitResult> {
		if (this.#closed) return Promise.reject(new GitFailure("the time limit has passed"));
		const { promise, resolve, reject } = Promise.withResolvers<GitResult>();
		let child: ChildProcess;
		try {
			child = spawn("git", ["-C", dir, ...args], {
				env: gitEnv(dir),
				detached: true,
				stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			});
		} catch (err) {
			return Promise.reject(new GitFailure(`git is not available (${err instanceof Error ? err.message : String(err)})`));
		}
		const { promise: exited, resolve: onExit } = Promise.withResolvers<void>();
		child.once("exit", () => onExit());
		this.#procs.push({ child, exited });
		let out = "";
		let err = "";
		child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
		child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
		child.once("error", e => {
			onExit();
			reject(new GitFailure(`git is not available (${e.message})`));
		});
		child.once("close", code => resolve({ code, out, err }));
		if (input !== undefined && child.stdin) {
			child.stdin.on("error", () => {});
			child.stdin.end(input);
		}
		return promise;
	}

	/** Close the pool to new git, kill whatever still runs (SIGTERM, then SIGKILL to the group) and wait until it has exited. */
	async stop(): Promise<void> {
		this.close();
		const live = this.#procs.filter(p => p.child.exitCode === null && p.child.signalCode === null && p.child.pid !== undefined);
		if (live.length === 0) return;
		const signal = (sig: NodeJS.Signals) => {
			for (const p of live) {
				try {
					process.kill(-(p.child.pid as number), sig);
				} catch {
					// the group is already gone
				}
			}
		};
		const exited = Promise.all(live.map(p => p.exited));
		signal("SIGTERM");
		await Promise.race([exited, Bun.sleep(TERM_GRACE_MS)]);
		signal("SIGKILL");
		await Promise.race([exited, Bun.sleep(REAP_MS)]);
	}
}

function failure(r: GitResult, dir: string, what: string): GitFailure {
	const first = r.err.trim().split("\n")[0] ?? "";
	return new GitFailure(/not a git repository/i.test(first) ? `no git repository at ${dir}` : `git ${what} failed: ${first.slice(0, 160)}`);
}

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

const CAT_FILE = ["-c", "core.disambiguate=commit", "cat-file", "--batch-check=%(objectname) %(objecttype)"];

/** A directory's canonical path, or undefined when it is not one. */
async function canonicalDir(p: string): Promise<string | undefined> {
	try {
		const real = await fs.promises.realpath(p);
		return (await fs.promises.stat(real)).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** The commit `token` names: in this clone, else (when the clone has no such object) in a checkout the item names. */
function commitOf(facts: Facts, item: Item, token: string): { sha: string; checkout?: string } | undefined {
	const here = facts.lookups.get(token);
	if (here?.kind === "commit") return { sha: here.sha };
	if (here?.kind !== "missing") return undefined;
	for (const dir of item.checkoutPaths) {
		const there = facts.elsewhere.get(dir)?.get(token);
		if (there?.kind === "commit") return { sha: there.sha, checkout: dir };
	}
	return undefined;
}

function short(sha: string): string {
	return sha.slice(0, 8);
}

/** Order refs pointing at a commit: the remote's branches, then local ones, then others; at most four. */
function refsAt(facts: Facts, sha: string): string {
	const rank = (ref: string) => (ref.startsWith(`${REMOTE}/`) ? 0 : ref.startsWith("local ") ? 1 : 2);
	const refs = [...(facts.pointing.get(sha) ?? [])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
	if (refs.length === 0) return "no branch tip";
	return `tip of ${refs.slice(0, 4).join(", ")}${refs.length > 4 ? ` and ${refs.length - 4} more` : ""}`;
}

/** What a SHA is, or undefined for an all-letter/all-digit token git does not resolve. Never a "!" line. */
function shaFact(facts: Facts, item: Item, o: Occurrence): string | undefined {
	const shown = o.token.length > 12 ? `${o.token.slice(0, 8)}…` : o.token;
	const here = facts.lookups.get(o.token);
	const commit = commitOf(facts, item, o.token);
	if (commit?.checkout) return `${short(commit.sha)}: commit in ${commit.checkout} (worker checkout), not in this clone`;
	if (commit) return `${short(commit.sha)}: commit, ${refsAt(facts, commit.sha)}`;
	if (o.loose) return undefined;
	if (here?.kind === "ambiguous") return `${shown}: ambiguous in this clone, several commits start with it`;
	if (here?.kind === "other") return `${shown}: not a commit in this clone (a ${here.type})`;
	const looked = item.checkoutPaths.some(dir => facts.elsewhere.has(dir));
	return `${shown}: not found in this clone${looked ? " or the item's checkout" : ""}`;
}

/** What the tracking ref says about an occurrence's label: a "!" contradiction, a plain note, or nothing. */
function labelFact(facts: Facts, item: Item, o: Occurrence): { flag?: string; note?: string } {
	if (!o.label || !o.branch) return {};
	const commit = commitOf(facts, item, o.token);
	if (!commit) return {};
	const x = short(commit.sha);
	const ref = `${REMOTE}/${o.branch}`;
	const tip = facts.remotes.get(ref);
	if (!tip) {
		if (o.label === "tip" || o.label === "pushed") return { note: `the notes call ${x} ${o.label === "tip" ? "the remote tip" : "pushed"}; this clone has no tracking ref ${ref}` };
		return {};
	}
	const y = short(tip);
	const contains = tip === commit.sha ? true : commit.checkout ? undefined : facts.contains.get(`${commit.sha} ${tip}`);
	switch (o.label) {
		case "tip": {
			if (tip === commit.sha) return {};
			const ancestry = contains === true ? `; ${y} contains ${x} (origin moved ahead)` : contains === false ? `; ${y} does not contain ${x}` : "";
			return { flag: `the notes call ${x} the remote tip, but ${ref} is ${y}${ancestry}` };
		}
		case "pushed":
			if (tip === commit.sha) return {};
			if (contains === true) return { note: `${x} pushed; ${ref} has since moved ahead to ${y} (contains ${x})` };
			if (contains === false) return { flag: `the notes say ${x} was pushed, but ${ref} (${y}) does not contain it` };
			return {};
		case "unpushed":
			if (tip === commit.sha) return { flag: `the notes call ${x} unpushed, but ${ref} points at it` };
			if (contains === true) return { flag: `the notes call ${x} unpushed, but ${ref} (${y}) contains it` };
			return {};
		case "local":
			if (tip === commit.sha) return { note: `the notes call ${x} local; ${ref} also points at it` };
			if (contains === true) return { note: `the notes call ${x} local; ${ref} (${y}) also contains it` };
			return {};
	}
}

/** Pairs (commit, tracking tip) whose ancestry a label needs, at most MAX_ANCESTRY. */
function ancestryPairs(items: readonly Item[], facts: Facts): [string, string][] {
	const pairs = new Map<string, [string, string]>();
	for (const item of items) {
		for (const o of item.occurrences) {
			if (!o.label || !o.branch) continue;
			const commit = commitOf(facts, item, o.token);
			const tip = facts.remotes.get(`${REMOTE}/${o.branch}`);
			if (!commit || commit.checkout || !tip || tip === commit.sha) continue;
			if (pairs.size < MAX_ANCESTRY) pairs.set(`${commit.sha} ${tip}`, [commit.sha, tip]);
		}
	}
	return [...pairs.values()];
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

/** `text` cut to MAX_CHARS whatever it holds. */
function hardCap(text: string): string {
	return text.length <= MAX_CHARS ? text : `${text.slice(0, MAX_CHARS - 1)}…`;
}

/** Head, as many body lines as fit, a cut marker if any were dropped, and the tail; never over MAX_CHARS. */
function fit(head: readonly string[], body: readonly string[], tail: readonly string[]): string {
	const whole = [...head, ...body, ...tail].join("\n");
	if (whole.length <= MAX_CHARS) return whole;
	const marker = "(more git facts cut to fit)";
	let used = [...head, marker, ...tail].join("\n").length;
	const kept: string[] = [];
	for (const line of body) {
		if (used + line.length + 1 > MAX_CHARS) break;
		kept.push(line);
		used += line.length + 1;
	}
	return hardCap([...head, ...kept, marker, ...tail].join("\n"));
}

function render(items: readonly Item[], facts: Facts, repoPath: string, now: Date, unchecked: number): string {
	const head = [
		`## Git facts (local git data of ${repoPath}; nothing fetched)`,
		`Checked by a program, not written by the note-taker; where they disagree with the notes' labels (local, pushed, remote, MR head), these win. "${REMOTE}/<b>" means this clone's tracking ref as observed at check time, not what the server has now; "local" means a branch of this clone; a SHA this clone lacks is also looked up in the checkout its item names. Lines starting with "!" are labels the tracking refs contradict.`,
	];
	const body: string[] = [];
	for (const item of items) {
		const flags: string[] = [];
		const notes: string[] = [];
		const lines: string[] = [];
		const seen = new Set<string>();
		for (const o of item.occurrences) {
			const { flag, note } = labelFact(facts, item, o);
			if (flag && !flags.includes(`! ${flag}`)) flags.push(`! ${flag}`);
			if (note && !notes.includes(note)) notes.push(note);
			if (seen.has(o.token)) continue;
			seen.add(o.token);
			const fact = shaFact(facts, item, o);
			if (fact) lines.push(fact);
		}
		const branches = item.branches.map(b => {
			const remote = facts.remotes.get(`${REMOTE}/${b}`);
			const local = facts.heads.get(b);
			return `branch ${b}: ${REMOTE}/${b} ${remote ? short(remote) : "no tracking ref"}; local ${local ? short(local) : "absent"}`;
		});
		if (flags.length + notes.length + lines.length === 0) continue;
		const title = item.title.length > 70 ? `${item.title.slice(0, 69)}…` : item.title;
		body.push(`- ${title}`, ...[...flags, ...notes, ...branches, ...lines].map(l => `  - ${l}`));
	}
	const fetched =
		facts.fetchHead instanceof Date
			? `FETCH_HEAD was last written ${stamp(facts.fetchHead)} (${age(now.getTime() - facts.fetchHead.getTime())} before), a hint of when this clone last fetched`
			: facts.fetchHead === "none"
				? "This clone has no FETCH_HEAD, so when it last fetched is unknown"
				: "When this clone last fetched is unknown";
	// The time stamps go last: everything above them stays byte-identical while the refs do not move.
	const tail = [...(unchecked ? [`(${unchecked} more SHAs not checked)`] : []), `Checked ${stamp(now)}. ${fetched}.`];
	return fit(head, body, tail);
}

/**
 * Look everything up within one deadline: the clone's refs, its lookups and
 * FETCH_HEAD path, each worker checkout's lookups, then the ancestry the
 * labels need. Throws GitFailure when the clone cannot answer in time.
 */
async function gather(items: Item[], tokens: readonly string[], repo: string, pool: GitPool, expired: Promise<typeof EXPIRED>, timeoutMs: number): Promise<Facts> {
	const within = <T>(p: Promise<T>) => Promise.race([p, expired]);
	// Each checkout path an item names is asked about that item's SHAs (MAX_CHECKOUTS paths at most).
	const wanted = new Map<string, string[]>();
	for (const item of items) {
		const mine = [...new Set(item.occurrences.map(o => o.token))].filter(t => tokens.includes(t));
		if (mine.length === 0) continue;
		for (const p of item.checkoutPaths) {
			const list = wanted.get(p) ?? (wanted.size < MAX_CHECKOUTS ? [] : undefined);
			if (!list) continue;
			for (const t of mine) if (!list.includes(t)) list.push(t);
			wanted.set(p, list);
		}
	}
	const root = await within(canonicalDir(repo));
	if (root === EXPIRED) throw new GitFailure(`the repository path did not answer within ${timeoutMs} ms`);
	if (!root) throw new GitFailure(`${repo} is not a directory`);
	const main = Promise.all([
		pool.run(root, ["rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"]),
		pool.run(root, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", "refs/heads", "refs/remotes"]),
		pool.run(root, CAT_FILE, `${tokens.join("\n")}\n`),
	]);
	main.catch(() => {});
	const elsewhere = new Map<string, Map<string, Lookup>>();
	const side = Promise.all(
		[...wanted].map(async ([p, list]) => {
			const dir = await canonicalDir(p);
			if (!dir) return;
			const r = await pool.run(dir, CAT_FILE, `${list.join("\n")}\n`);
			if (r.code === 0) elsewhere.set(p, parseLookups(r.out, list));
		}),
	).catch(() => {});

	const results = await within(main);
	if (results === EXPIRED) throw new GitFailure(`git took longer than ${timeoutMs} ms`);
	const [fetchPath, refs, objects] = results;
	if (refs.code !== 0) throw failure(refs, repo, "for-each-ref");
	if (objects.code !== 0) throw failure(objects, repo, "cat-file");
	// Checkouts get what is left of the time limit; the ones still running are dropped.
	await within(side);

	const facts: Facts = {
		heads: new Map(),
		remotes: new Map(),
		pointing: new Map(),
		lookups: parseLookups(objects.out, tokens),
		elsewhere: new Map(elsewhere),
		contains: new Map(),
	};
	for (const line of refs.out.split("\n")) {
		const [sha, ref, symref] = line.split(" ");
		if (!sha || !ref || symref) continue;
		let shown: string;
		if (ref.startsWith("refs/heads/")) {
			shown = ref.slice("refs/heads/".length);
			facts.heads.set(shown, sha);
			shown = `local ${shown}`;
		} else {
			shown = ref.slice("refs/remotes/".length);
			facts.remotes.set(shown, sha);
		}
		const list = facts.pointing.get(sha) ?? [];
		list.push(shown);
		facts.pointing.set(sha, list);
	}
	bindBranches(items, facts);

	const contains = new Map<string, boolean>();
	const ancestry = Promise.all(
		ancestryPairs(items, facts).map(async ([x, y]) => {
			const r = await pool.run(root, ["merge-base", "--is-ancestor", x, y]);
			if (r.code === 0 || r.code === 1) contains.set(`${x} ${y}`, r.code === 0);
		}),
	).catch(() => {});
	const fetchStat =
		fetchPath.code === 0
			? fs.promises.stat(fetchPath.out.trim()).then(
					s => s.mtime,
					(e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? ("none" as const) : undefined),
				)
			: Promise.resolve(undefined);
	const [, fetchHead] = await Promise.all([within(ancestry), within(fetchStat)]);
	if (fetchHead !== EXPIRED) facts.fetchHead = fetchHead;
	// A copy: an answer arriving after the time limit must not change what is rendered.
	facts.contains = new Map(contains);
	return facts;
}

/**
 * The git facts for the SHAs in `note`, checked in the repository at `repo`
 * (which must itself be a repository's top directory). Undefined when there is
 * no repository path or the note names no SHA; `checked: false` with a
 * one-line note when git cannot answer in time.
 */
export async function checkShas(note: string, repo: string | undefined, opts: ShaCheckOptions = {}): Promise<ShaFacts | undefined> {
	if (!repo) return undefined;
	const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
	const pool = new GitPool();
	const { promise: expired, resolve: expire } = Promise.withResolvers<typeof EXPIRED>();
	// The deadline covers everything below, parsing included; once it passes, no further git starts.
	const timer = setTimeout(() => {
		pool.close();
		expire(EXPIRED);
	}, timeoutMs);
	try {
		const items = parseNote(note);
		const tokens = [...new Set(items.flatMap(i => i.occurrences.map(o => o.token)))];
		if (tokens.length === 0) return undefined;
		const checked = tokens.slice(0, MAX_SHAS);
		for (const item of items) item.occurrences = item.occurrences.filter(o => checked.includes(o.token));
		const facts = await gather(items, checked, repo, pool, expired, timeoutMs);
		return { checked: true, text: render(items, facts, repo, opts.now ?? new Date(), tokens.length - checked.length) };
	} catch (err) {
		const reason = err instanceof GitFailure ? err.message : `unexpected error: ${String(err).slice(0, 160)}`;
		return { checked: false, text: hardCap(`(Git facts: the SHAs in these notes were not checked: ${reason}.)`) };
	} finally {
		clearTimeout(timer);
		await pool.stop();
	}
}
