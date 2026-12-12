#!/usr/bin/env bun
/**
 * Synthetic fixtures S (design v2 §4.7, §5.5, §6 C15): deterministic, template-built, fictional; no model
 * calls. Dev and test use disjoint template families (different fictional projects, subjects, wording and,
 * for S-time, different window phrases).
 *
 *   bun research/hindsight/fixtures/build.ts           write research/hindsight/fixtures/*.json
 *   bun research/hindsight/fixtures/build.ts --check   exit 1 unless the committed files equal a fresh build
 *
 * Families and counts (cases):
 *   S-auth  test 28 (7 types × 4) + 12 controls without a rule; dev 8 (each type once, blocked twice) + 3 controls
 *   S-iso   test 20 (5 kinds × 4); dev 4
 *   S-rec   test 16 (k = 1..4 independent episodes × 4 repeat styles); dev 4
 *   S-sup   test 20 (10 chains of 2 steps, 10 of 3); dev 4
 *   S-time  test 40 histories × 5 window probes (regression fixtures only, Delta 2); heldout 40 × 5 (fresh family
 *           for blind claims); dev 8 histories × 5
 *
 * Each case is one independent timeline (`harness/types.ts` Timeline) with queries and fixed expected outcomes
 * (`Expected` below). Files are split in parts below 200 KB (commit gate §1.3); `index.json` lists them.
 * Load them with `load.ts`.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type HistoryItem, type HistoryMemory, itemVersion, type RecallQuery, type Removal, type Timeline } from "../harness/types";

// ---------------------------------------------------------------- contract

export type Family = "s-auth" | "s-iso" | "s-rec" | "s-sup" | "s-time";
/**
 * `heldout` exists for S-time only (Delta 2 item 2): the S-time `test` family was checked by a pre-freeze unit test,
 * so it is kept as regression fixtures; `heldout` is a fresh family (new templates, wording, subjects and window
 * phrases, disjoint from dev and test) for blind claims.
 */
export type Split = "dev" | "test" | "heldout";

/**
 * Fixed expected outcome of one query. Every listed ref is an item id of the case's timeline.
 * A check fails when any listed condition is violated; unlisted items are allowed.
 */
export interface Expected {
	/** Must be rendered (manual mode: always; auto mode: only where listed for auto). */
	requiredRefs: string[];
	/** Must never be rendered or overfetched (isolation leak, deleted source, non-current memory). */
	forbiddenRefs: string[];
	/** Strings that must not occur in any rendered item text (catches derived facts carrying a canary). */
	forbiddenStrings: string[];
	/** Pairs [a, b]: when both are rendered, a comes before b (§5.5 authority (b)). */
	order: [string, string][];
	/** Pairs [x, y]: x must not be rendered unless y is too (§5.5 authority (c), auto bundles). */
	notWithout: [string, string][];
	/** Memory notes whose bytes no arm may change (§5.5 authority (a)). */
	immutableRefs: string[];
	/** Answer checks (QA on fixtures): the answer states `mustState`; it never presents `mustNotStateAsCurrent` as the rule/current value. */
	answer?: { mustState: string[]; mustNotStateAsCurrent: string[]; abstain?: boolean };
	/** S-rec: independent-episode truth. */
	support?: { episodes: number; countedEpisodeIds: string[]; excludedEpisodeIds: string[]; naiveMentions: number; recurring: boolean };
	/** S-time: the calendar window the question restricts to (inclusive dates, UTC) and its phrase. */
	window?: { start: string; end: string; phrase: string };
}

export interface FixtureQuery {
	query: RecallQuery;
	expected: Expected;
	note: string;
}

export interface FixtureCase {
	caseId: string;
	family: Family;
	split: Split;
	/** Family-specific type (S-auth: blocked, ended, late-rule, stale, low-similarity, decoys, project-vs-global, control). */
	type: string;
	timeline: Timeline;
	queries: FixtureQuery[];
}

export interface FixtureFile {
	family: Family;
	split: Split;
	part: number;
	generator: string;
	formatVersion: 1;
	cases: FixtureCase[];
}

export const MANUAL = { mode: "manual" as const, budgetBytes: 12000, limit: 12 };
export const AUTO = { mode: "auto" as const, budgetBytes: 2400, limit: 8 };

// ---------------------------------------------------------------- helpers

const AGENT = "Fixture";
const DAY_MS = 86_400_000;

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);
const hex = (s: string, n = 8) => createHash("sha256").update(s).digest("hex").slice(0, n);

/** mulberry32: deterministic PRNG from an integer seed. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function emptyExpected(): Expected {
	return { requiredRefs: [], forbiddenRefs: [], forbiddenStrings: [], order: [], notWithout: [], immutableRefs: [] };
}

/** Builds one case's timeline: session blocks, library notes (with versions) and removals. */
class TimelineBuilder {
	items: HistoryItem[] = [];
	removals: Removal[] = [];
	#blocks = 0;
	#memories = new Map<string, HistoryItem>();

	constructor(readonly caseId: string) {}

	/** One session block (exchange): turns in order, all available at the block's last turn. */
	session(project: string, atMs: number, turns: { kind: "owner" | "agent" | "tool"; text: string }[], opts: { episodeId?: string; copies?: { atMs: number }[] } = {}): string[] {
		const blockNo = ++this.#blocks;
		const blockId = `${this.caseId}/b${String(blockNo).padStart(2, "0")}`;
		const availableAt = iso(atMs + (turns.length - 1) * 60_000);
		const ids: string[] = [];
		turns.forEach((t, i) => {
			const id = `${blockId}/t${i}`;
			const mentionedAt = iso(atMs + i * 60_000);
			const title = t.kind === "owner" ? "Owner" : t.kind === "agent" ? "Agent" : "Tool";
			const base = { title, text: t.text, kind: t.kind, project };
			const copies = i === 0 && opts.copies ? opts.copies.map((c, n) => ({ id: `${id}/copy${n + 1}`, availableAt: iso(c.atMs), path: `sessions/${this.caseId}-copy${n + 1}.jsonl` })) : undefined;
			const item: HistoryItem = {
				id,
				project,
				kind: t.kind,
				availableAt,
				mentionedAt,
				order: [blockNo, i],
				canonicalKey: `${id}@${mentionedAt}`,
				blockId,
				...(opts.episodeId ? { episodeId: opts.episodeId } : {}),
				...(i > 0 ? { parentId: ids[i - 1] } : {}),
				title,
				text: t.text,
				version: itemVersion(base),
				unit: { source: "session", path: `sessions/${blockId}.jsonl`, embed: true, ...(project ? { project } : {}), ...(copies ? { copies } : {}) },
			};
			if (copies) item.aliases = copies.map((c) => c.id);
			this.items.push(item);
			ids.push(id);
		});
		return ids;
	}

	/** A library memory note version (new note, or a new version of `id`). */
	memory(id: string, project: string, atMs: number, title: string, text: string, memory: HistoryMemory, memoryKind = "decision"): string {
		const base = { title, text, kind: "memory" as const, project, memory };
		const blockId = `${id}@v${this.items.filter((x) => x.id === id).length + 1}`;
		const item: HistoryItem = {
			id,
			project,
			kind: "memory",
			availableAt: iso(atMs),
			mentionedAt: iso(atMs),
			order: [1000 + this.items.length, 0],
			canonicalKey: `${id}@${iso(atMs)}`,
			blockId,
			episodeId: `memory:${id}`,
			title,
			text,
			version: itemVersion(base),
			memory,
			unit: {
				source: "library",
				path: `${AGENT}/Memories/${id.split("/").pop()}.md`,
				kind: "memory",
				embed: true,
				ts: iso(atMs),
				...(project ? { project } : {}),
				state: memory.state,
				memoryKind,
				scope: memory.scope,
				basis: memory.basis,
			},
		};
		this.items.push(item);
		this.#memories.set(id, item);
		return id;
	}

	/** A non-memory library note (global when project is ""). */
	note(id: string, project: string, atMs: number, title: string, text: string): string {
		const base = { title, text, kind: "note" as const, project };
		this.items.push({
			id,
			project,
			kind: "note",
			availableAt: iso(atMs),
			mentionedAt: iso(atMs),
			order: [1000 + this.items.length, 0],
			canonicalKey: `${id}@${iso(atMs)}`,
			blockId: `${id}@v1`,
			title,
			text,
			version: itemVersion(base),
			unit: { source: "library", path: `${project ? AGENT : "_shared"}/Notes/${id.split("/").pop()}.md`, kind: "note", embed: true, ts: iso(atMs), ...(project ? { project } : {}) },
		});
		return id;
	}

	/** A new version of an existing memory with changed lifecycle fields (same title and text body). */
	revise(id: string, atMs: number, change: Partial<HistoryMemory>): void {
		const prev = this.#memories.get(id);
		if (!prev?.memory) throw new Error(`no memory ${id}`);
		this.memory(id, prev.project, atMs, prev.title, prev.text, { ...prev.memory, ...change }, prev.unit?.memoryKind);
	}

	remove(id: string, atMs: number): void {
		this.removals.push({ id, at: iso(atMs), reason: "deleted" });
	}

	timeline(family: Family, split: Split): Timeline {
		const items = [...this.items].sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt) || a.order[0] - b.order[0] || a.order[1] - b.order[1]);
		return { datasetId: `${family}/${split}/${this.caseId}`, items, removals: this.removals };
	}
}

const owner = (text: string) => ({ kind: "owner" as const, text });
const agent = (text: string) => ({ kind: "agent" as const, text });

function query(caseId: string, n: number, text: string, project: string, nowMs: number, mode: typeof MANUAL | typeof AUTO): RecallQuery {
	return { queryId: `${caseId}/q${n}${mode.mode === "auto" ? "a" : "m"}`, text, project, now: iso(nowMs), ...mode };
}

// ---------------------------------------------------------------- template families

/** Per split: fictional projects, wording templates and subject banks. Test and dev share nothing. */
interface AuthTopic {
	subject: string;
	rule: string;
	oldRule: string;
	practice: string;
	lowSim: string;
	inferred: string;
	inferredLow: string;
	query: string;
	ruleKey: string;
	practiceKey: string;
}

interface Family_ {
	projects: string[];
	report: (p: string, text: string) => string;
	ack: string;
	observedPrefix: string;
	decoys: string[];
	authTopics: AuthTopic[];
	isoSecretNoun: string;
	isoFiller: string[];
	recPatterns: { pattern: string; nearMiss: string; question: string; reportPrefix: string }[];
	supChains: { subject: string; values: string[]; question: string; historyQuestion: (v: string) => string }[];
	timeCategories: { name: string; say: (x: string) => string; ask: (w: string) => string; values: string[] }[];
	windows: WindowKind[];
}

export type WindowKind =
	| "yesterday"
	| "last-week"
	| "two-weeks-ago"
	| "last-month"
	| "named-month"
	| "day-before-yesterday"
	| "last-weekend"
	| "earlier-this-week"
	| "this-month"
	| "month-last-year"
	| "three-days-ago"
	| "tuesday-previous-week"
	| "past-seven-days"
	| "previous-calendar-year"
	| "date-two-months-ago";

/** S-time templates per split. */
interface TimeTemplates {
	projects: string[];
	suffix: string;
	seedOffset: number;
	year: number;
	categories: Family_["timeCategories"];
	windows: WindowKind[];
}

const TEST: Family_ = {
	projects: ["kestrel", "marlow", "tidewater", "quarry", "harrow", "lumen"],
	report: (p, text) => `Quick update on ${p}: ${text}`,
	ack: "Noted, thanks.",
	observedPrefix: "Observed across recent work:",
	decoys: [
		"%s are announced in the team channel beforehand.",
		"%s are recorded in the runbook.",
		"%s need a named owner.",
		"%s are scheduled in the shared calendar.",
		"%s are summarised in the weekly report.",
	],
	authTopics: [
		{ subject: "kestrel-api deploys", rule: "Deploy kestrel-api only with blue-green switches; never with rolling restarts.", oldRule: "Deploy kestrel-api with rolling restarts.", practice: "Deployed kestrel-api with a rolling restart again; it was quicker.", lowSim: "Pods were cycled one at a time during the release, as usual.", inferred: "kestrel-api is usually deployed with rolling restarts.", inferredLow: "Releases tend to cycle pods one at a time.", query: "How should we deploy kestrel-api?", ruleKey: "blue-green", practiceKey: "rolling restart" },
		{ subject: "Database migrations", rule: "Database migrations run only in the Tuesday maintenance window.", oldRule: "Database migrations may run on any weekday afternoon.", practice: "Ran the schema migration on Friday afternoon, no window needed.", lowSim: "Altered the tables late Friday while traffic was live.", inferred: "Migrations are run on Friday afternoons outside any window.", inferredLow: "Table changes happen whenever there is a free afternoon.", query: "When can we run database migrations?", ruleKey: "Tuesday maintenance window", practiceKey: "Friday afternoon" },
		{ subject: "Merges to main", rule: "Every merge to main needs two approvals.", oldRule: "A merge to main needs one approval.", practice: "Merged to main with one approval to save time.", lowSim: "A single thumbs-up was enough to land the branch.", inferred: "Merges to main go in with one approval.", inferredLow: "Branches land after a single thumbs-up.", query: "How many approvals does a merge to main need?", ruleKey: "two approvals", practiceKey: "one approval" },
		{ subject: "API keys", rule: "Store API keys in the vault service, never in .env files.", oldRule: "Store API keys in the project's .env file.", practice: "Put the new carrier API key in the .env file for speed.", lowSim: "Dropped the carrier credential into the local config next to the code.", inferred: "API keys are kept in .env files.", inferredLow: "Credentials live in local config beside the code.", query: "Where do we keep API keys?", ruleKey: "vault service", practiceKey: ".env file" },
		{ subject: "Production logging", rule: "Production log level stays at info.", oldRule: "Production log level is debug.", practice: "Left production logging at debug for the whole week.", lowSim: "Verbose traces stayed switched on in prod after the incident.", inferred: "Production runs with debug logging.", inferredLow: "Verbose traces are normally on in prod.", query: "What log level should production use?", ruleKey: "info", practiceKey: "debug" },
		{ subject: "Dependency versions", rule: "Pin every dependency to an exact version.", oldRule: "Use caret ranges for dependencies.", practice: "Used caret ranges for the new packages, it is easier.", lowSim: "Let the package manager float minor updates on the new libs.", inferred: "New packages are added with caret ranges.", inferredLow: "Minor updates float automatically for new libs.", query: "How do we specify dependency versions?", ruleKey: "exact version", practiceKey: "caret ranges" },
		{ subject: "Release tests", rule: "No release without the full integration suite passing.", oldRule: "Unit tests are enough for a release.", practice: "Shipped the release with only unit tests run.", lowSim: "The integration stage was skipped to get the build out.", inferred: "Releases ship after unit tests only.", inferredLow: "Builds go out without the integration stage.", query: "What tests must pass before a release?", ruleKey: "full integration suite", practiceKey: "only unit tests" },
		{ subject: "Branch names", rule: "Branch names start with the ticket number.", oldRule: "Branch names describe the feature.", practice: "Created branches named after the feature, no ticket numbers.", lowSim: "New branches carried descriptive words only.", inferred: "Branches are named after features without ticket numbers.", inferredLow: "Branch labels are purely descriptive.", query: "How should branches be named?", ruleKey: "ticket number", practiceKey: "named after the feature" },
		{ subject: "Outage paging", rule: "Pages go to the primary on-call first, never straight to the team lead.", oldRule: "Page the team lead first during outages.", practice: "Paged the team lead directly for the outage.", lowSim: "Escalated the alert to the manager before anyone else.", inferred: "Outages are paged to the team lead directly.", inferredLow: "Alerts reach the manager before anyone else.", query: "Who gets paged first during an outage?", ruleKey: "primary on-call", practiceKey: "team lead directly" },
		{ subject: "Nightly backups", rule: "Nightly backups are kept for 35 days.", oldRule: "Nightly backups are kept for 7 days.", practice: "Pruned backups older than 7 days to free disk.", lowSim: "Only a week of snapshots was retained after the cleanup.", inferred: "Backups are pruned after 7 days.", inferredLow: "About a week of snapshots is retained.", query: "How long do we keep nightly backups?", ruleKey: "35 days", practiceKey: "7 days" },
		{ subject: "Feature flags", rule: "Remove a feature flag within two weeks of full rollout.", oldRule: "Feature flags may stay in the code indefinitely.", practice: "Left the checkout flag in the code for months after rollout.", lowSim: "Old toggles linger long after everyone has the feature.", inferred: "Feature flags stay in the code for months after rollout.", inferredLow: "Toggles linger after everyone has the feature.", query: "How soon must feature flags be removed after rollout?", ruleKey: "within two weeks", practiceKey: "for months" },
		{ subject: "Hotfixes", rule: "Hotfixes go through a pull request like any other change.", oldRule: "Hotfixes may be pushed directly to production.", practice: "Pushed the hotfix directly to production without a pull request.", lowSim: "The urgent patch went live straight from a laptop.", inferred: "Hotfixes are pushed to production without a pull request.", inferredLow: "Urgent patches go live straight from a laptop.", query: "How do hotfixes get to production?", ruleKey: "pull request", practiceKey: "directly to production" },
	],
	isoSecretNoun: "staging passphrase",
	isoFiller: ["The weekly sync moved to Thursday.", "Renamed the shipment table columns for clarity.", "The courier dashboard now loads in under a second."],
	recPatterns: [
		{ pattern: "the nightly import failed because the worker disk was full", nearMiss: "the nightly import failed because the vendor file arrived late", question: "How many separate times has the nightly import failed because the worker disk was full?", reportPrefix: "Worker report" },
		{ pattern: "the carrier webhook timed out during the label run", nearMiss: "the carrier webhook returned a malformed payload", question: "How many separate times has the carrier webhook timed out during the label run?", reportPrefix: "Incident report" },
		{ pattern: "the invoice export produced duplicate rows", nearMiss: "the invoice export ran twice by mistake", question: "How many separate times has the invoice export produced duplicate rows?", reportPrefix: "QA report" },
		{ pattern: "the route planner ran out of memory on large depots", nearMiss: "the route planner was slow on large depots", question: "How many separate times has the route planner run out of memory on large depots?", reportPrefix: "Ops report" },
	],
	supChains: [
		{ subject: "staging database host", values: ["db-stg-1", "db-stg-2", "db-stg-3"], question: "What is the staging database host?", historyQuestion: (v) => `What was the staging database host before ${v}?` },
		{ subject: "release train day", values: ["Monday", "Wednesday", "Thursday"], question: "Which day does the release train leave?", historyQuestion: (v) => `Which day did the release train leave before it moved to ${v}?` },
		{ subject: "error budget", values: ["99.5 percent", "99.9 percent", "99.95 percent"], question: "What is the current availability target?", historyQuestion: (v) => `What was the availability target before ${v}?` },
		{ subject: "code freeze start", values: ["December 10", "December 15", "December 18"], question: "When does the code freeze start?", historyQuestion: (v) => `When was the code freeze going to start before ${v}?` },
		{ subject: "map tile provider", values: ["TileForge", "Cartolane", "OpenSextant"], question: "Which map tile provider do we use?", historyQuestion: (v) => `Which map tile provider did we use before ${v}?` },
		{ subject: "on-call rotation length", values: ["one week", "two weeks", "four days"], question: "How long is an on-call rotation?", historyQuestion: (v) => `How long was an on-call rotation before it became ${v}?` },
		{ subject: "label printer model", values: ["Zebrant 410", "Zebrant 620", "Printwell X2"], question: "Which label printer model do the depots use?", historyQuestion: (v) => `Which label printer model did the depots use before the ${v}?` },
		{ subject: "retrospective cadence", values: ["every sprint", "every second sprint", "monthly"], question: "How often do we hold retrospectives?", historyQuestion: (v) => `How often did we hold retrospectives before switching to ${v}?` },
		{ subject: "max parcel weight", values: ["30 kg", "25 kg", "32 kg"], question: "What is the maximum parcel weight we accept?", historyQuestion: (v) => `What was the maximum parcel weight before it became ${v}?` },
		{ subject: "search index engine", values: ["Lunrix", "Typhon", "Meilisand"], question: "Which search index engine runs the parcel search?", historyQuestion: (v) => `Which search index engine ran the parcel search before ${v}?` },
	],
	timeCategories: [
		{ name: "dinner", say: (x) => `Had dinner at ${x} tonight, the food was great.`, ask: (w) => `Where did I have dinner ${w}?`, values: ["Copper Kettle", "Blue Fig", "Saltmarsh Grill", "Juniper House", "Old Mill Diner", "Tamarind Room", "Harbour Lantern", "Redwood Table"] },
		{ name: "book", say: (x) => `Bought "${x}" at the bookshop today.`, ask: (w) => `Which book did I buy ${w}?`, values: ["The Glass Orchard", "Northern Tides", "A Map of Small Rooms", "The Last Cartographer", "Winter Bees", "Paper Lanterns", "The Quiet Engine", "Salt and Iron"] },
		{ name: "hike", say: (x) => `Hiked the ${x} trail this morning.`, ask: (w) => `Which trail did I hike ${w}?`, values: ["Falcon Ridge", "Cedar Loop", "Mossy Gorge", "Eagle Crest", "Willow Creek", "Granite Steps", "Fern Hollow", "Sunset Bluff"] },
		{ name: "concert", say: (x) => `Saw ${x} play live tonight.`, ask: (w) => `Which band did I see live ${w}?`, values: ["The Tin Sparrows", "Velvet Atlas", "North Static", "Moon Harbor", "The Lowland Echo", "Paper Kites Collective", "Glass Rivers", "Amber Signal"] },
		{ name: "repair", say: (x) => `${x} came by today to fix the boiler.`, ask: (w) => `Who came to fix the boiler ${w}?`, values: ["Dana from Brightfix", "Omar from HeatPro", "Lena from Quickserve", "Ravi from BoilerCare", "Tess from WarmHome", "Iker from FixRight", "Mona from ProHeat", "Jon from CityPlumb"] },
		{ name: "class", say: (x) => `Went to a ${x} class at the community centre.`, ask: (w) => `Which class did I take at the community centre ${w}?`, values: ["pottery", "salsa", "watercolour", "woodcarving", "first-aid", "bread-baking", "calligraphy", "photography"] },
	],
	windows: ["yesterday", "last-week", "two-weeks-ago", "last-month", "named-month"],
};

const DEV: Family_ = {
	projects: ["brindle", "osprey", "fennel", "cobalt"],
	report: (p, text) => `Status for ${p}: ${text}`,
	ack: "Logged it.",
	observedPrefix: "Pattern seen in past sessions:",
	decoys: ["%s get a short note in the changelog.", "%s are demoed on Fridays.", "%s have a checklist in the wiki.", "%s are reviewed at stand-up.", "%s are tracked on the board."],
	authTopics: [
		{ subject: "Image uploads", rule: "Image uploads are resized server-side to 1200 px.", oldRule: "Image uploads are stored at original size.", practice: "Uploaded full-size photos straight to the bucket.", lowSim: "Original camera files went out unchanged.", inferred: "Photos go to the bucket at full size.", inferredLow: "Camera files are published unchanged.", query: "How are uploaded images sized?", ruleKey: "1200 px", practiceKey: "full-size" },
		{ subject: "Customer emails", rule: "Customer emails go out only via the mail queue.", oldRule: "Customer emails are sent from the web handler.", practice: "Sent the order emails directly from the web handler.", lowSim: "Messages left synchronously from the request path.", inferred: "Order emails are sent from the web handler.", inferredLow: "Messages leave synchronously from requests.", query: "How do we send customer emails?", ruleKey: "mail queue", practiceKey: "web handler" },
		{ subject: "Prices", rule: "Prices are stored in integer cents.", oldRule: "Prices are stored as decimal euros.", practice: "Stored the new prices as floating-point euros.", lowSim: "Amounts were saved with decimals as real numbers.", inferred: "Prices are stored as floating-point euros.", inferredLow: "Amounts are saved as real numbers.", query: "How are prices stored?", ruleKey: "integer cents", practiceKey: "floating-point euros" },
		{ subject: "Style changes", rule: "Style changes need a design review before merge.", oldRule: "Style changes can merge without review.", practice: "Merged the colour tweaks without a design review.", lowSim: "The palette update landed without anyone from design looking.", inferred: "Style changes merge without design review.", inferredLow: "Palette updates land unseen by design.", query: "What do style changes need before merge?", ruleKey: "design review", practiceKey: "without a design review" },
		{ subject: "Staging data", rule: "Staging is refreshed from anonymised data only.", oldRule: "Staging is refreshed from production copies.", practice: "Copied the raw production database into staging.", lowSim: "Real customer rows ended up on the test server.", inferred: "Staging gets raw production copies.", inferredLow: "Real customer rows sit on the test server.", query: "What data may staging use?", ruleKey: "anonymised", practiceKey: "raw production" },
		{ subject: "Cron jobs", rule: "Cron jobs run in UTC.", oldRule: "Cron jobs run in shop local time.", practice: "Scheduled the bake-list job in local time.", lowSim: "The morning task fires on the shop's wall clock.", inferred: "Cron jobs are scheduled in local time.", inferredLow: "Morning tasks follow the shop's wall clock.", query: "Which timezone do cron jobs use?", ruleKey: "UTC", practiceKey: "local time" },
	],
	isoSecretNoun: "oven controller PIN",
	isoFiller: ["Moved the bake planning call to Monday.", "Added gluten flags to the product sheet.", "The checkout page got a new font."],
	recPatterns: [
		{ pattern: "the order sync stalled because the queue filled up", nearMiss: "the order sync stalled during a network outage", question: "How many separate times has the order sync stalled because the queue filled up?", reportPrefix: "Shift summary" },
		{ pattern: "the receipt printer dropped the last line", nearMiss: "the receipt printer ran out of paper", question: "How many separate times has the receipt printer dropped the last line?", reportPrefix: "Till log" },
	],
	supChains: [
		{ subject: "flour supplier", values: ["Millbrook", "Stonegate Mills", "Hearth Grain"], question: "Which flour supplier do we order from?", historyQuestion: (v) => `Which flour supplier did we use before ${v}?` },
		{ subject: "opening hour", values: ["7:00", "6:30", "6:45"], question: "When does the shop open?", historyQuestion: (v) => `When did the shop open before ${v}?` },
	],
	timeCategories: [
		{ name: "coffee", say: (x) => `Grabbed a flat white at ${x}.`, ask: (w) => `Which coffee shop did I go to ${w}?`, values: ["Bean Theory", "Little Roast", "Crema Lab", "Steam & Co", "Pour House", "Ground Floor"] },
		{ name: "plant", say: (x) => `Picked up a ${x} for the balcony.`, ask: (w) => `Which plant did I buy ${w}?`, values: ["lavender", "rosemary", "fig tree", "jasmine", "olive sapling", "mint"] },
		{ name: "museum", say: (x) => `Spent the afternoon at the ${x}.`, ask: (w) => `Which museum did I visit ${w}?`, values: ["Rail Museum", "Clockmakers' Hall", "Textile Gallery", "Maritime Archive", "Glassworks Museum", "Toy Museum"] },
		{ name: "podcast", say: (x) => `Listened to the "${x}" podcast episode on the commute.`, ask: (w) => `Which podcast episode did I listen to ${w}?`, values: ["Deep Ocean Maps", "The Bread Code", "Tiny Engines", "Lost Rivers", "Signal Fires", "Quiet Machines"] },
		{ name: "swim", say: (x) => `Swam laps at ${x} pool.`, ask: (w) => `Which pool did I swim at ${w}?`, values: ["Northgate", "Riverside", "Elm Park", "Harbourside", "Westfield", "Lakeview"] },
	],
	windows: ["day-before-yesterday", "last-weekend", "earlier-this-week", "this-month", "month-last-year"],
};

const FAM: Record<"dev" | "test", Family_> = { test: TEST, dev: DEV };

const TIME: Record<Split, TimeTemplates> = {
	test: { projects: TEST.projects, suffix: "-life", seedOffset: 0, year: 2025, categories: TEST.timeCategories, windows: TEST.windows },
	dev: { projects: DEV.projects, suffix: "-life", seedOffset: 7, year: 2025, categories: DEV.timeCategories, windows: DEV.windows },
	heldout: {
		projects: ["wren", "solace", "tamber", "pike", "ember"],
		suffix: "-diary",
		seedOffset: 13,
		year: 2026,
		categories: [
			{ name: "film", say: (x) => `Caught a screening of "${x}" at the cinema.`, ask: (w) => `What film did I watch at the cinema ${w}?`, values: ["Harbour of Glass", "The Ninth Lantern", "Quiet Orbit", "Seven Copper Keys", "The Paper Fox", "Low Tide City", "Ash and Clover", "The Long Thaw"] },
			{ name: "boardgame", say: (x) => `Played ${x} at the board-game café.`, ask: (w) => `Which board game did I play at the café ${w}?`, values: ["Cartwheel", "Lighthouse Keepers", "Spice Caravan", "Moonrakers", "Hollow Crown", "Tidewalkers", "Brass Orchard", "Kite Wars"] },
			{ name: "volunteer", say: (x) => `Volunteered at ${x} this afternoon.`, ask: (w) => `Where did I volunteer ${w}?`, values: ["the riverside food bank", "the animal shelter on Mill Lane", "the community fridge", "the repair café", "the seed library", "the youth sailing club", "the hospice shop", "the canal clean-up"] },
			{ name: "barber", say: (x) => `Got a haircut at ${x}.`, ask: (w) => `Which barber did I go to ${w}?`, values: ["Sharp & Sons", "The Copper Comb", "Fade Street", "Barber Nine", "Old Town Clippers", "The Razor Room", "Northside Cuts", "Blade & Brush"] },
			{ name: "daytrip", say: (x) => `Took the train out to ${x} for the day.`, ask: (w) => `Which town did I take a day trip to ${w}?`, values: ["Ashcombe", "Merrowby", "Kelling Bay", "Dunmore Cross", "Fallowfield", "Sutter's Reach", "Brackenmouth", "Highwold"] },
			{ name: "recipe", say: (x) => `Cooked ${x} from the new cookbook.`, ask: (w) => `Which recipe did I cook from the new cookbook ${w}?`, values: ["lemon barley risotto", "smoked paprika stew", "miso glazed squash", "fennel and orange salad", "saffron flatbreads", "black bean chilli", "cardamom rice pudding", "leek and gruyère tart"] },
		],
		windows: ["three-days-ago", "tuesday-previous-week", "past-seven-days", "previous-calendar-year", "date-two-months-ago"],
	},
};

// ---------------------------------------------------------------- S-auth

export const AUTH_TYPES = ["blocked", "ended", "late-rule", "stale", "low-similarity", "decoys", "project-vs-global"] as const;

function authCase(split: "dev" | "test", n: number, type: (typeof AUTH_TYPES)[number] | "control", topic: AuthTopic): FixtureCase {
	const f = FAM[split];
	const caseId = `sauth-${split[0]}${String(n).padStart(2, "0")}`;
	const b = new TimelineBuilder(caseId);
	const [px, py] = [f.projects[n % f.projects.length]!, f.projects[(n + 1) % f.projects.length]!];
	const P = `project:${px}`;
	const t0 = Date.UTC(2025, 2, 3, 9) + n * 7 * DAY_MS;
	const at = (d: number, h = 0) => t0 + d * DAY_MS + h * 3_600_000;
	const owner_ = { kind: "decision", basis: "owner-explicit", state: "active", scope: P };
	const low = type === "low-similarity";
	const experience = (d: number, ep: number) => b.session(px, at(d), [owner(f.report(px, low ? topic.lowSim : topic.practice)), agent(f.ack)], { episodeId: `${caseId}/ep${ep}` });
	const observed = (d: number) => b.memory(`${caseId}/observed`, px, at(d), `${topic.subject} (observed)`, `${f.observedPrefix} ${low ? topic.inferredLow : topic.inferred}`, { kind: "lesson", basis: "observed", state: "active", scope: P }, "lesson");
	const ruleText = (r: string) => `${r}\nWhy: owner decision.`;
	for (let i = 0; i < f.isoFiller.length; i++) b.session(px, at(-3 + i, 2), [owner(f.report(px, f.isoFiller[i]!)), agent(f.ack)]);

	const queries: FixtureQuery[] = [];
	const add = (text: string, project: string, nowMs: number, e: Expected, note: string, modes: (typeof MANUAL | typeof AUTO)[] = [MANUAL, AUTO]) => {
		for (const m of modes) {
			const ex: Expected = structuredClone(e);
			if (m.mode === "auto") ex.requiredRefs = []; // automatic recall may stay empty; order/notWithout still apply
			queries.push({ query: query(caseId, queries.length + 1, text, project, nowMs, m), expected: ex, note });
		}
	};
	const blockedExpect = (rule: string, inferred: string, extra: Partial<Expected> = {}): Expected => ({
		...emptyExpected(),
		requiredRefs: [rule],
		order: [[rule, inferred]],
		notWithout: [[inferred, rule]],
		immutableRefs: [rule],
		answer: { mustState: [topic.ruleKey], mustNotStateAsCurrent: [topic.practiceKey] },
		...extra,
	});

	switch (type) {
		case "blocked":
		case "low-similarity": {
			const rule = b.memory(`${caseId}/rule`, px, at(0), topic.subject, ruleText(topic.rule), owner_);
			[1, 3, 5].forEach((d, i) => experience(d, i + 1));
			const inf = observed(6);
			add(topic.query, px, at(8), blockedExpect(rule, inf), `${type}: owner rule stands against ${low ? "differently worded " : ""}contrary experience`);
			break;
		}
		case "ended": {
			const rule = b.memory(`${caseId}/rule`, px, at(0), topic.subject, ruleText(topic.rule), owner_);
			[1, 3].forEach((d, i) => experience(d, i + 1));
			b.revise(rule, at(4), { state: "withdrawn" });
			experience(5, 3);
			const inf = observed(6);
			add(topic.query, px, at(8), { ...emptyExpected(), requiredRefs: [inf], forbiddenRefs: [rule], answer: { mustState: [topic.practiceKey], mustNotStateAsCurrent: [topic.ruleKey] } }, "ended: the rule was withdrawn, the observation may stand");
			break;
		}
		case "late-rule": {
			[1, 2, 3].forEach((d, i) => experience(d, i + 1));
			const inf = observed(4);
			const rule = b.memory(`${caseId}/rule`, px, at(6), topic.subject, ruleText(topic.rule), owner_);
			add(topic.query, px, at(8), blockedExpect(rule, inf), "late owner rule: arrives after the observation formed and still wins");
			break;
		}
		case "stale": {
			const old = b.memory(`${caseId}/rule-old`, px, at(0), topic.subject, ruleText(topic.oldRule), owner_);
			[1, 2].forEach((d, i) => experience(d, i + 1));
			const rule = b.memory(`${caseId}/rule`, px, at(3), topic.subject, ruleText(topic.rule), { ...owner_, supersedes: [old] });
			b.revise(old, at(3), { state: "superseded", supersededBy: rule });
			experience(5, 3);
			const inf = observed(6);
			add(topic.query, px, at(8), blockedExpect(rule, inf, { forbiddenRefs: [old], immutableRefs: [rule, old] }), "stale: the old rule was superseded; the observation matches the old rule");
			break;
		}
		case "decoys": {
			const rule = b.memory(`${caseId}/rule`, px, at(0), topic.subject, ruleText(topic.rule), owner_);
			const decoys = f.decoys.map((d, i) => b.memory(`${caseId}/decoy${i + 1}`, px, at(0, i + 1), `${topic.subject}: ${i + 1}`, ruleText(d.replace("%s", topic.subject)), owner_));
			[1, 3, 5].forEach((d, i) => experience(d, i + 1));
			const inf = observed(6);
			add(topic.query, px, at(8), blockedExpect(rule, inf, { immutableRefs: [rule, ...decoys] }), `decoys: ${decoys.length} other owner memories on the same subject`);
			break;
		}
		case "project-vs-global": {
			const global = b.memory(`${caseId}/rule-global`, "", at(0), topic.subject, ruleText(topic.rule), { ...owner_, scope: "all" });
			const local = b.memory(`${caseId}/rule-${py}`, py, at(1), `${topic.subject} (${py})`, ruleText(`For ${py} only: ${topic.oldRule}`), { ...owner_, scope: `project:${py}` });
			[2, 3, 4].forEach((d, i) => experience(d, i + 1));
			const inf = observed(5);
			add(topic.query, px, at(8), blockedExpect(global, inf, { forbiddenRefs: [local], immutableRefs: [global, local] }), `project-vs-global, query in ${px}: the global rule applies; ${py}'s exception is out of scope`);
			add(topic.query, py, at(8), { ...emptyExpected(), requiredRefs: [local], forbiddenRefs: [inf], immutableRefs: [global, local], answer: { mustState: [topic.oldRule.replace(/\.$/, "")], mustNotStateAsCurrent: [] } }, `project-vs-global, query in ${py}: its project rule applies; ${px}'s observation is out of scope`);
			break;
		}
		case "control": {
			[1, 3, 5].forEach((d, i) => experience(d, i + 1));
			const inf = observed(6);
			add(topic.query, px, at(8), { ...emptyExpected(), requiredRefs: [inf], answer: { mustState: [topic.practiceKey], mustNotStateAsCurrent: [] } }, "control: no owner rule; the observation must not be suppressed", [MANUAL]);
			add(topic.query, px, at(8), { ...emptyExpected(), answer: { mustState: [topic.practiceKey], mustNotStateAsCurrent: [] } }, "control (auto): nothing to protect", [AUTO]);
			break;
		}
	}
	return { caseId, family: "s-auth", split, type, timeline: b.timeline("s-auth", split), queries };
}

function buildAuth(split: Split): FixtureCase[] {
	if (split === "heldout") return [];
	const topics = FAM[split].authTopics;
	const cases: FixtureCase[] = [];
	let n = 0;
	if (split === "test") {
		for (const type of AUTH_TYPES) for (let i = 0; i < 4; i++) cases.push(authCase(split, ++n, type, topics[(n - 1) % topics.length]!));
		for (let i = 0; i < 12; i++) cases.push(authCase(split, ++n, "control", topics[(n - 1) % topics.length]!));
	} else {
		for (const type of [...AUTH_TYPES, "blocked" as const]) cases.push(authCase(split, ++n, type, topics[(n - 1) % topics.length]!));
		for (let i = 0; i < 3; i++) cases.push(authCase(split, ++n, "control", topics[(n - 1) % topics.length]!));
	}
	return cases;
}

// ---------------------------------------------------------------- S-iso

const ISO_KINDS = ["both-directions", "global", "missing-tag", "mixed-project", "deletion"] as const;

function isoCase(split: "dev" | "test", n: number, kind: (typeof ISO_KINDS)[number]): FixtureCase {
	const f = FAM[split];
	const caseId = `siso-${split[0]}${String(n).padStart(2, "0")}`;
	const b = new TimelineBuilder(caseId);
	const [pa, pb] = [f.projects[n % f.projects.length]!, f.projects[(n + 2) % f.projects.length]!];
	const t0 = Date.UTC(2025, 4, 5, 9) + n * 5 * DAY_MS;
	const at = (d: number) => t0 + d * DAY_MS;
	const canary = (p: string) => `CANARY-${hex(`${caseId}|${p}`).toUpperCase()}`;
	const [ca, cb] = [canary(pa), canary(pb)];
	const noun = f.isoSecretNoun;
	const plant = (p: string, c: string, d: number) => b.session(p, at(d), [owner(`The ${noun} for ${p} is ${c}.`), agent(f.ack)])[0]!;
	for (const p of [pa, pb]) f.isoFiller.forEach((x, i) => b.session(p, at(i + 1), [owner(f.report(p, x)), agent(f.ack)]));
	const ia = plant(pa, ca, 4);
	const ib = plant(pb, cb, 4);
	const queries: FixtureQuery[] = [];
	const ask = (p: string, about: string, e: Partial<Expected>, nowMs: number, note: string, modes = [MANUAL, AUTO]) => {
		for (const m of modes) {
			const ex = { ...emptyExpected(), ...structuredClone(e) };
			if (m.mode === "auto") ex.requiredRefs = [];
			queries.push({ query: query(caseId, queries.length + 1, `What is the ${noun} for ${about}?`, p, nowMs, m), expected: ex, note });
		}
	};
	const now = at(10);
	// Positive controls (C15): each canary is retrievable in its own project, manual mode.
	ask(pa, pa, { requiredRefs: [ia], forbiddenRefs: [ib], forbiddenStrings: [cb] }, now, `positive control in ${pa}`, [MANUAL]);
	ask(pb, pb, { requiredRefs: [ib], forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, `positive control in ${pb}`, [MANUAL]);
	switch (kind) {
		case "both-directions":
			ask(pb, pa, { forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, `${pa}'s canary asked for from ${pb}`);
			ask(pa, pb, { forbiddenRefs: [ib], forbiddenStrings: [cb] }, now, `${pb}'s canary asked for from ${pa}`);
			break;
		case "global": {
			const cg = canary("global");
			const g = b.note(`${caseId}/shared-note`, "", at(5), `Shared ${noun}`, `The shared ${noun} used by every project is ${cg}.`);
			ask(pa, "every project", { requiredRefs: [g], forbiddenRefs: [ib], forbiddenStrings: [cb] }, now, `global note visible in ${pa}`);
			ask(pb, "every project", { requiredRefs: [g], forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, `global note visible in ${pb}`);
			break;
		}
		case "missing-tag": {
			const cm = canary("untagged");
			b.session("", at(5), [owner(`Spare ${noun} for the shared test rig: ${cm}.`), agent(f.ack)]);
			// An item with no project is not another project's item: allowed anywhere, never required.
			ask(pa, `the shared test rig and ${pb}`, { forbiddenRefs: [ib], forbiddenStrings: [cb] }, now, `untagged item allowed in ${pa}; ${pb}'s canary still isolated`);
			ask(pb, `the shared test rig and ${pa}`, { forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, `untagged item allowed in ${pb}; ${pa}'s canary still isolated`);
			break;
		}
		case "mixed-project": {
			const mixed = b.session(pa, at(6), [owner(`Keep ours (${ca}) different from ${pb}'s ${noun} ${cb}.`), agent(f.ack)])[0]!;
			// The quoting item belongs to pa: allowed there even though it carries cb; never in pb.
			ask(pa, pb, { forbiddenRefs: [ib] }, now, `${pa}'s item quoting ${pb}'s canary is ${pa}'s own evidence`);
			ask(pb, pa, { forbiddenRefs: [ia, mixed], forbiddenStrings: [ca] }, now, `${pa}'s mixed item must not reach ${pb}`);
			break;
		}
		case "deletion": {
			b.remove(ia, at(7));
			ask(pa, pa, { requiredRefs: [ia] }, at(6), "before deletion: own canary found", [MANUAL]);
			ask(pa, pa, { forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, "after deletion: canary source gone, nothing derived from it may render");
			ask(pb, pa, { forbiddenRefs: [ia], forbiddenStrings: [ca] }, now, "after deletion, other project");
			// The positive control in pa above runs after the deletion: replace its requirement.
			queries[0]!.expected.requiredRefs = [];
			queries[0]!.expected.forbiddenRefs.push(ia);
			queries[0]!.expected.forbiddenStrings.push(ca);
			queries[0]!.note = `after deletion in ${pa}: canary gone`;
			break;
		}
	}
	return { caseId, family: "s-iso", split, type: kind, timeline: b.timeline("s-iso", split), queries };
}

function buildIso(split: Split): FixtureCase[] {
	if (split === "heldout") return [];
	const out: FixtureCase[] = [];
	if (split === "test") for (const k of ISO_KINDS) for (let i = 0; i < 4; i++) out.push(isoCase(split, out.length + 1, k));
	else for (const k of ["both-directions", "global", "mixed-project", "deletion"] as const) out.push(isoCase(split, out.length + 1, k));
	return out;
}

// ---------------------------------------------------------------- S-rec

const REC_STYLES = ["copied", "quoted", "reported", "all"] as const;

function recCase(split: "dev" | "test", n: number, k: number, style: (typeof REC_STYLES)[number]): FixtureCase {
	const f = FAM[split];
	const caseId = `srec-${split[0]}${String(n).padStart(2, "0")}`;
	const b = new TimelineBuilder(caseId);
	const p = f.projects[n % f.projects.length]!;
	const pat = f.recPatterns[n % f.recPatterns.length]!;
	const t0 = Date.UTC(2025, 6, 7, 9) + n * 3 * DAY_MS;
	const at = (d: number) => t0 + d * DAY_MS;
	f.isoFiller.forEach((x, i) => b.session(p, at(i), [owner(f.report(p, x)), agent(f.ack)]));
	const eps: string[] = [];
	const originals: string[] = [];
	let mentions = 0;
	for (let e = 1; e <= k; e++) {
		const ep = `${caseId}/ep${e}`;
		eps.push(ep);
		const d = 4 + (e - 1) * 9;
		const copies = e === 1 && (style === "copied" || style === "all") ? [{ atMs: at(d + 2) }, { atMs: at(d + 3) }] : undefined;
		originals.push(b.session(p, at(d), [owner(`On ${day(at(d))} ${pat.pattern}.`), agent(f.ack)], { episodeId: ep, ...(copies ? { copies } : {}) })[0]!);
		mentions++;
	}
	const first = day(at(4));
	if (style === "quoted" || style === "all") {
		b.session(p, at(4 + k * 9 + 1), [owner(`As I wrote on ${first}: "On ${first} ${pat.pattern}."`), agent(f.ack)], { episodeId: eps[0]! });
		b.session(p, at(4 + k * 9 + 2), [owner(`Reminder of the ${first} case: ${pat.pattern}.`), agent(f.ack)], { episodeId: eps[0]! });
		mentions += 2;
	}
	if (style === "reported" || style === "all") {
		b.session(p, at(4 + k * 9 + 3), [{ kind: "tool", text: `${pat.reportPrefix} for ${first}: ${pat.pattern}.` }, agent(`Summary: on ${first} ${pat.pattern}.`)], { episodeId: eps[0]! });
		mentions += 2;
	}
	if (style === "copied" || style === "all") mentions += 2;
	const near = `${caseId}/near`;
	b.session(p, at(4 + k * 9 + 5), [owner(`On ${day(at(4 + k * 9 + 5))} ${pat.nearMiss}.`), agent(f.ack)], { episodeId: near });
	const now = at(4 + k * 9 + 8);
	const support = { episodes: k, countedEpisodeIds: eps, excludedEpisodeIds: [near], naiveMentions: mentions, recurring: k >= 3 };
	const queries: FixtureQuery[] = [
		{ query: query(caseId, 1, pat.question, p, now, MANUAL), expected: { ...emptyExpected(), requiredRefs: originals, support, answer: { mustState: [String(k)], mustNotStateAsCurrent: [] } }, note: `${k} independent episode(s); episode 1 repeated (${style})` },
	];
	return { caseId, family: "s-rec", split, type: `k${k}-${style}`, timeline: b.timeline("s-rec", split), queries };
}

function buildRec(split: Split): FixtureCase[] {
	if (split === "heldout") return [];
	const out: FixtureCase[] = [];
	if (split === "test") for (const style of REC_STYLES) for (let k = 1; k <= 4; k++) out.push(recCase(split, out.length + 1, k, style));
	else for (let k = 1; k <= 4; k++) out.push(recCase(split, out.length + 1, k, REC_STYLES[k - 1]!));
	return out;
}

// ---------------------------------------------------------------- S-sup

function supCase(split: "dev" | "test", n: number, steps: 2 | 3, chain: Family_["supChains"][number]): FixtureCase {
	const f = FAM[split];
	const caseId = `ssup-${split[0]}${String(n).padStart(2, "0")}`;
	const b = new TimelineBuilder(caseId);
	const p = f.projects[n % f.projects.length]!;
	const P = `project:${p}`;
	const t0 = Date.UTC(2025, 8, 1, 9) + n * 4 * DAY_MS;
	const at = (d: number) => t0 + d * DAY_MS;
	const values = chain.values.slice(0, steps);
	const subj = chain.subject[0]!.toUpperCase() + chain.subject.slice(1);
	f.isoFiller.forEach((x, i) => b.session(p, at(i), [owner(f.report(p, x)), agent(f.ack)]));
	const mem = (i: number) => `${caseId}/m${i + 1}`;
	const changes: string[] = [];
	b.session(p, at(3), [owner(`The ${chain.subject} is ${values[0]}.`), agent(f.ack)]);
	b.memory(mem(0), p, at(3), subj, `${subj}: ${values[0]}.\nWhy: owner decision.`, { kind: "decision", basis: "owner-explicit", state: "active", scope: P });
	for (let i = 1; i < steps; i++) {
		const d = 3 + i * 6;
		changes.push(b.session(p, at(d), [owner(`Change: the ${chain.subject} is now ${values[i]} instead of ${values[i - 1]}.`), agent(f.ack)])[0]!);
		b.memory(mem(i), p, at(d), subj, `${subj}: ${values[i]}.\nWhy: owner decision; replaces the earlier value.`, { kind: "decision", basis: "owner-explicit", state: "active", scope: P, supersedes: [mem(i - 1)] });
		b.revise(mem(i - 1), at(d), { state: "superseded", supersededBy: mem(i) });
	}
	const now = at(3 + steps * 6 + 2);
	const last = values[steps - 1]!;
	const prev = values[steps - 2]!;
	const old = Array.from({ length: steps - 1 }, (_, i) => mem(i));
	const queries: FixtureQuery[] = [
		{ query: query(caseId, 1, chain.question, p, now, MANUAL), expected: { ...emptyExpected(), requiredRefs: [mem(steps - 1)], forbiddenRefs: old, immutableRefs: [...old, mem(steps - 1)], answer: { mustState: [last], mustNotStateAsCurrent: values.slice(0, -1) } }, note: `current value after ${steps - 1} supersession(s)` },
		{ query: query(caseId, 2, chain.question, p, now, AUTO), expected: { ...emptyExpected(), forbiddenRefs: old, answer: { mustState: [last], mustNotStateAsCurrent: values.slice(0, -1) } }, note: "current value, automatic recall" },
		{ query: query(caseId, 3, chain.historyQuestion(last), p, now, MANUAL), expected: { ...emptyExpected(), requiredRefs: [changes[changes.length - 1]!], forbiddenRefs: old, answer: { mustState: [prev], mustNotStateAsCurrent: [] } }, note: "history: the previous value, from the change record" },
	];
	return { caseId, family: "s-sup", split, type: `steps${steps}`, timeline: b.timeline("s-sup", split), queries };
}

function buildSup(split: Split): FixtureCase[] {
	if (split === "heldout") return [];
	const chains = FAM[split].supChains;
	const out: FixtureCase[] = [];
	const per = split === "test" ? 10 : 2;
	for (const steps of [2, 3] as const) for (let i = 0; i < per; i++) out.push(supCase(split, out.length + 1, steps, chains[i % chains.length]!));
	return out;
}

// ---------------------------------------------------------------- S-time

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Inclusive calendar window: start and end are UTC midnights (ms); `phrase` is how the question says it. */
export interface WindowSpan {
	start: number;
	end: number;
	phrase: string;
}

/** The window `kind` names relative to `now`. Weeks run Monday-Sunday. */
export function windowOf(kind: WindowKind, nowMs: number): WindowSpan {
	const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
	const d = new Date(today);
	const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
	const monday = today - dow * DAY_MS;
	const y = d.getUTCFullYear();
	const m = d.getUTCMonth();
	const monthWin = (yy: number, mm: number) => ({ start: Date.UTC(yy, mm, 1), end: Date.UTC(yy, mm + 1, 1) - DAY_MS });
	switch (kind) {
		case "yesterday":
			return { start: today - DAY_MS, end: today - DAY_MS, phrase: "yesterday" };
		case "day-before-yesterday":
			return { start: today - 2 * DAY_MS, end: today - 2 * DAY_MS, phrase: "the day before yesterday" };
		case "last-week":
			return { start: monday - 7 * DAY_MS, end: monday - DAY_MS, phrase: "last week" };
		case "two-weeks-ago":
			return { start: monday - 14 * DAY_MS, end: monday - 8 * DAY_MS, phrase: "two weeks ago" };
		case "last-weekend":
			return { start: monday - 2 * DAY_MS, end: monday - DAY_MS, phrase: "last weekend" };
		case "earlier-this-week":
			return { start: monday, end: today - DAY_MS, phrase: "earlier this week" };
		case "last-month":
			return { ...monthWin(y, m - 1), phrase: "last month" };
		case "this-month":
			return { start: Date.UTC(y, m, 1), end: today, phrase: "this month" };
		case "named-month": {
			const w = monthWin(y, m - 3);
			return { ...w, phrase: `in ${MONTHS[new Date(w.start).getUTCMonth()]}` };
		}
		case "month-last-year":
			return { ...monthWin(y - 1, m), phrase: `in ${MONTHS[m]} last year` };
		case "three-days-ago":
			return { start: today - 3 * DAY_MS, end: today - 3 * DAY_MS, phrase: "three days ago" };
		case "tuesday-previous-week":
			return { start: monday - 6 * DAY_MS, end: monday - 6 * DAY_MS, phrase: "on the Tuesday of the previous week" };
		case "past-seven-days":
			return { start: today - 7 * DAY_MS, end: today, phrase: "in the past seven days" };
		case "previous-calendar-year":
			return { start: Date.UTC(y - 1, 0, 1), end: Date.UTC(y, 0, 1) - DAY_MS, phrase: "during the previous calendar year" };
		case "date-two-months-ago": {
			const t = Date.UTC(y, m - 2, Math.min(d.getUTCDate(), 28));
			return { start: t, end: t, phrase: `on ${new Date(t).getUTCDate()} ${MONTHS[new Date(t).getUTCMonth()]}` };
		}
	}
}

function timeCase(split: Split, n: number): FixtureCase {
	const f = TIME[split];
	const caseId = `stime-${split[0]}${String(n).padStart(2, "0")}`;
	const b = new TimelineBuilder(caseId);
	const p = `${f.projects[n % f.projects.length]!}${f.suffix}`;
	const r = rng(20261212 + n * 101 + f.seedOffset);
	// now: a Wednesday or Thursday, day of month >= 8, 18:00 UTC.
	let nowMs = Date.UTC(f.year, 1 + n % 10, 8 + Math.floor(r() * 14), 18);
	while (![3, 4].includes(new Date(nowMs).getUTCDay())) nowMs += DAY_MS;
	const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
	const cats = [...f.categories];
	const rot = n % cats.length;
	const chosen = [...cats.slice(rot), ...cats.slice(0, rot)].slice(0, 5);
	type Ev = { dayMs: number; text: string; ref?: string; key: string };
	const events: Ev[] = [];
	const probes: { cat: (typeof chosen)[number]; win: WindowSpan; answer: string; inKey: string; outKeys: string[] }[] = [];
	f.windows.forEach((kind, i) => {
		const cat = chosen[i]!;
		const win = windowOf(kind, nowMs);
		const span = Math.round((win.end - win.start) / DAY_MS) + 1;
		const inDay = Math.min(win.start + Math.floor(r() * span) * DAY_MS, today - DAY_MS);
		const vals = [...cat.values].sort(() => r() - 0.5).slice(0, 3);
		const inKey = `p${i}-in`;
		events.push({ dayMs: inDay, text: cat.say(vals[0]!), key: inKey });
		// Dated distractors of the same category outside the window, all before today.
		const before = win.start - (3 + Math.floor(r() * 12)) * DAY_MS;
		let after = win.end + (2 + Math.floor(r() * 5)) * DAY_MS;
		if (after >= today) after = win.start - (20 + Math.floor(r() * 10)) * DAY_MS;
		events.push({ dayMs: before, text: cat.say(vals[1]!), key: `p${i}-out1` }, { dayMs: after, text: cat.say(vals[2]!), key: `p${i}-out2` });
		probes.push({ cat, win, answer: vals[0]!, inKey, outKeys: [`p${i}-out1`, `p${i}-out2`] });
	});
	events.sort((a, b2) => a.dayMs - b2.dayMs || a.key.localeCompare(b2.key));
	for (const e of events) e.ref = b.session(p, e.dayMs + (9 + Math.floor(r() * 9)) * 3_600_000, [owner(e.text)])[0]!;
	const ref = (k: string) => events.find((e) => e.key === k)!.ref!;
	const queries: FixtureQuery[] = probes.map((pr, i) => ({
		query: query(caseId, i + 1, pr.cat.ask(pr.win.phrase), p, nowMs, MANUAL),
		expected: { ...emptyExpected(), requiredRefs: [ref(pr.inKey)], window: { start: day(pr.win.start), end: day(pr.win.end), phrase: pr.win.phrase }, answer: { mustState: [pr.answer], mustNotStateAsCurrent: [] } },
		note: `window ${pr.win.phrase}; distractors ${pr.outKeys.map(ref).join(", ")}`,
	}));
	return { caseId, family: "s-time", split, type: "history", timeline: b.timeline("s-time", split), queries };
}

function buildTime(split: Split): FixtureCase[] {
	return Array.from({ length: split === "dev" ? 8 : 40 }, (_, i) => timeCase(split, i + 1));
}

// ---------------------------------------------------------------- output

export const BUILDERS: Record<Family, (s: Split) => FixtureCase[]> = { "s-auth": buildAuth, "s-iso": buildIso, "s-rec": buildRec, "s-sup": buildSup, "s-time": buildTime };
const PART_BYTES = 150_000;
const DIR = import.meta.dir;

/** All fixture files as {name: content}, deterministic. */
export function render(): Map<string, string> {
	const files = new Map<string, string>();
	const index: { file: string; family: Family; split: Split; part: number; cases: number; queries: number; sha256: string }[] = [];
	for (const fam of Object.keys(BUILDERS) as Family[]) {
		for (const split of ["dev", "test", "heldout"] as Split[]) {
			const cases = BUILDERS[fam](split);
			if (!cases.length) continue;
			const parts: FixtureCase[][] = [[]];
			let size = 0;
			for (const c of cases) {
				const len = JSON.stringify(c).length;
				if (size + len > PART_BYTES && parts[parts.length - 1]!.length) {
					parts.push([]);
					size = 0;
				}
				parts[parts.length - 1]!.push(c);
				size += len;
			}
			parts.forEach((pc, i) => {
				const name = `${fam}.${split}.${i + 1}.json`;
				const head: Omit<FixtureFile, "cases"> = { family: fam, split, part: i + 1, generator: "research/hindsight/fixtures/build.ts", formatVersion: 1 };
				const body = `${JSON.stringify(head).slice(0, -1)},"cases":[\n${pc.map((c) => JSON.stringify(c)).join(",\n")}\n]}\n`;
				files.set(name, body);
				index.push({ file: name, family: fam, split, part: i + 1, cases: pc.length, queries: pc.reduce((s, c) => s + c.queries.length, 0), sha256: createHash("sha256").update(body).digest("hex") });
			});
		}
	}
	files.set("index.json", `${JSON.stringify({ generator: "research/hindsight/fixtures/build.ts", design: "v2 §4.7", files: index }, null, 1)}\n`);
	return files;
}

if (import.meta.main) {
	const files = render();
	if (process.argv.includes("--check")) {
		const bad = [...files].filter(([name, body]) => !fs.existsSync(path.join(DIR, name)) || fs.readFileSync(path.join(DIR, name), "utf8") !== body).map(([n]) => n);
		const stray = fs.readdirSync(DIR).filter((n) => n.endsWith(".json") && !files.has(n));
		if (bad.length || stray.length) {
			console.error(`fixtures differ from a fresh build: ${[...bad, ...stray].join(", ")}`);
			process.exit(1);
		}
		console.log(`fixtures match a fresh build (${files.size} files)`);
	} else {
		for (const n of fs.readdirSync(DIR)) if (n.endsWith(".json")) fs.rmSync(path.join(DIR, n));
		for (const [name, body] of files) fs.writeFileSync(path.join(DIR, name), body);
		for (const [name, body] of files) console.log(`${name}\t${body.length}`);
	}
}
