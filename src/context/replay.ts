/**
 * Prompt-cache cost simulator over an omp session journal (JSONL). No model
 * is called. Scenarios:
 * - baseline: omp as is, nothing trimmed;
 * - engine: `decideCut` and `projectView` before every request, cuts kept as
 *   the extension keeps them;
 * - recorded (sessions that ran with omp-bots and took cuts): `projectView`
 *   with the latest `omp-bots/cut` entry on each request's path, which is what
 *   was really sent. Compared with the provider's usage it checks the cache
 *   model itself. The settings passed must be the ones the session ran with.
 *
 * Cache model (omp's Anthropic provider, pi-ai `applyPromptCaching`): each
 * request marks breakpoints on the system prompt and tools (the fixed
 * overhead), on its newest message and on one more: a checkpoint every 15
 * owner turns once there are 15, else the message before the first one a
 * context hook rewrote differently from the previous request, else the
 * second-newest message. A breakpoint writes a cache entry for the prefix
 * ending there. A request reads the longest prefix ending at an entry an
 * earlier request wrote or read within `cacheTtlMinutes`, found at or up to 20
 * content blocks before one of its breakpoints, and writes the rest. A changed
 * system prompt digest or model drops every entry. Consecutive non-assistant
 * messages count as one wire message. On a request with nothing cached here,
 * the system prompt and tools may still be cached by another session of the
 * same profile: the read the provider reported on it counts, up to the overhead.
 *
 * Sizes: context tokens = overhead + characters / charsPerToken, both fitted
 * by least squares to the session's own usage (input + cacheRead + cacheWrite
 * of every request) against the characters that were sent: the recorded view
 * when the session recorded cuts, else the untrimmed messages.
 */
import type { AssistantMsg, ContextSettings, CustomMsg, CutRecord, Msg, SessionEntryLike } from "../core/types";
import { CUT_ENTRY_TYPE } from "../core/types";
import { decideCut, formatCount, latestCut, messageChars, projectView } from "./view";

export interface ReplayPrices {
	/** USD per million cache-read tokens. */
	readPerM: number;
	/** USD per million cache-write tokens (uncached input is counted as written). */
	writePerM: number;
}

export const DEFAULT_REPLAY_PRICES: ReplayPrices = { readPerM: 0.2, writePerM: 8 };

export interface ReplayOptions {
	/** Engine settings (for `recorded`: the settings the session ran with); `cacheTtlMinutes` applies to every scenario. */
	settings: ContextSettings;
	prices?: Partial<ReplayPrices>;
}

export interface ScenarioResult {
	/** Cache-read tokens. */
	reads: number;
	/** Cache-write tokens. */
	writes: number;
	costUsd: number;
	/** Cuts taken (engine) or applied from the session (recorded). */
	cuts: number;
	/** Of `cuts`, those taken because the cache was cold. */
	coldCuts: number;
	/** Requests that read nothing from the cache. */
	cold: number;
	/** Warm requests that could not read all the previous request sent (part of it written again). */
	breaks: number;
	finalContext: number;
	maxContext: number;
}

export interface ReplayReport {
	/** Provider requests found (assistant messages with usage). */
	requests: number;
	compactions: number;
	/** `omp-bots/cut` entries in the session. */
	recordedCuts: number;
	/** What the size fit was computed on. */
	fittedOn: "recorded view" | "untrimmed messages";
	/** Fitted characters per token. */
	charsPerToken: number;
	/** Fitted fixed overhead (system prompt and tools) in tokens. */
	overheadTokens: number;
	prices: ReplayPrices;
	/** Sums of the usage the provider reported; writes include uncached input. */
	actual: { reads: number; writes: number; costUsd: number; finalContext: number; maxContext: number };
	/** What was really sent, when the session recorded cuts. */
	recorded?: ScenarioResult;
	baseline: ScenarioResult;
	engine: ScenarioResult;
}

/** Parse a session JSONL file; blank lines are skipped and malformed lines counted (a crash can leave a torn last line). */
export function parseSessionJsonl(text: string): { entries: SessionEntryLike[]; malformed: number } {
	const entries: SessionEntryLike[] = [];
	let malformed = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (value && typeof value === "object" && "type" in value && typeof value.type === "string") entries.push(value as SessionEntryLike);
			else malformed++;
		} catch {
			malformed++;
		}
	}
	return { entries, malformed };
}

/** Simulate the scenarios over `entries` (one session file, in file order). */
export function replaySession(entries: readonly SessionEntryLike[], opts: ReplayOptions): ReplayReport {
	const prices: ReplayPrices = { ...DEFAULT_REPLAY_PRICES, ...opts.prices };
	const measure = new Measure();
	let recordedCuts = 0;
	let compactions = 0;
	for (const e of entries) {
		if (e.type === "compaction") compactions++;
		else if (e.type === "custom" && e.customType === CUT_ENTRY_TYPE) recordedCuts++;
	}

	// Pass 1: actual usage and the characters that were sent, for the fit.
	const points: { chars: number; tokens: number }[] = [];
	const actual = { reads: 0, writes: 0, costUsd: 0, finalContext: 0, maxContext: 0 };
	for (const r of requestsOf(entries)) {
		const u = r.usage;
		const tokens = u.input + u.cacheRead + u.cacheWrite;
		const sent = recordedCuts > 0 ? projectView(r.messages, r.cut, opts.settings).messages : r.messages;
		let chars = 0;
		for (const m of sent) chars += measure.chars(m);
		points.push({ chars, tokens });
		actual.reads += u.cacheRead;
		actual.writes += u.cacheWrite + u.input;
		actual.finalContext = tokens;
		actual.maxContext = Math.max(actual.maxContext, tokens);
	}
	actual.costUsd = cost(actual.reads, actual.writes, prices);
	const fit = fitSizes(points, opts.settings.charsPerToken);
	const run = (mode: Mode) => simulate(entries, opts.settings, fit, prices, measure, mode);

	return {
		requests: points.length,
		compactions,
		recordedCuts,
		fittedOn: recordedCuts > 0 ? "recorded view" : "untrimmed messages",
		charsPerToken: fit.charsPerToken,
		overheadTokens: fit.overhead,
		prices,
		actual,
		...(recordedCuts > 0 ? { recorded: run("recorded") } : {}),
		baseline: run("baseline"),
		engine: run("engine"),
	};
}

interface Fit {
	charsPerToken: number;
	overhead: number;
}

/** Least-squares fit of tokens = overhead + chars / charsPerToken; falls back to `defaultCpt` when the data cannot determine a slope. */
function fitSizes(points: readonly { chars: number; tokens: number }[], defaultCpt: number): Fit {
	const n = points.length;
	const first = points[0];
	if (!first) return { charsPerToken: defaultCpt, overhead: 0 };
	let sc = 0;
	let st = 0;
	for (const p of points) {
		sc += p.chars;
		st += p.tokens;
	}
	const mc = sc / n;
	const mt = st / n;
	let cov = 0;
	let varc = 0;
	for (const p of points) {
		cov += (p.chars - mc) * (p.tokens - mt);
		varc += (p.chars - mc) ** 2;
	}
	const slope = varc > 0 ? cov / varc : 0;
	if (slope > 0) return { charsPerToken: 1 / slope, overhead: Math.max(0, mt - slope * mc) };
	return { charsPerToken: defaultCpt, overhead: Math.max(0, first.tokens - first.chars / defaultCpt) };
}

function cost(reads: number, writes: number, p: ReplayPrices): number {
	return (reads * p.readPerM + writes * p.writePerM) / 1e6;
}

/** Per-message measurements, cached by message object (unchanged messages are the same object in every view). */
class Measure {
	#chars = new WeakMap<Msg, number>();
	#json = new WeakMap<Msg, string>();
	#hash = new WeakMap<Msg, string>();

	chars(m: Msg): number {
		let n = this.#chars.get(m);
		if (n === undefined) {
			n = messageChars(m);
			this.#chars.set(m, n);
		}
		return n;
	}

	json(m: Msg): string {
		let s = this.#json.get(m);
		if (s === undefined) {
			s = JSON.stringify(m);
			this.#json.set(m, s);
		}
		return s;
	}

	/** Hash of the message's serialized form, as a string ready to chain into a prefix hash. */
	hash(m: Msg): string {
		let h = this.#hash.get(m);
		if (h === undefined) {
			h = Bun.hash.wyhash(this.json(m)).toString(36);
			this.#hash.set(m, h);
		}
		return h;
	}
}

/** Content blocks of a message on the wire (the provider's lookback counts blocks). */
function blocksOf(m: Msg): number {
	if (m.role === "toolResult") return 1;
	const content = m.content;
	return Array.isArray(content) ? Math.max(1, content.length) : 1;
}

/** How far back (content blocks) the provider looks from a breakpoint for an earlier cache entry. */
const LOOKBACK_BLOCKS = 20;
/** omp puts a checkpoint breakpoint on every 15th owner message. */
const CHECKPOINT_TURNS = 15;

/**
 * Prefix lengths (in messages) where a request's message breakpoints sit: the
 * newest message, and one more: the newest checkpoint (every 15th owner
 * message, counted before the first rewritten message), else the end of the
 * wire message before the first message rewritten since the previous request,
 * else the end of the second-newest wire message.
 */
function breakpoints(view: readonly Msg[], changedAt: number | undefined): number[] {
	const n = view.length;
	if (n === 0) return [];
	const wireStart = (i: number): number => {
		let k = i;
		if (view[k]?.role === "assistant") return k;
		while (k > 0 && view[k - 1]?.role !== "assistant") k--;
		return k;
	};
	const wireEnd = (i: number): number => {
		let k = i + 1;
		if (view[i]?.role === "assistant") return k;
		while (k < n && view[k]?.role !== "assistant") k++;
		return k;
	};
	const stableEnd = changedAt === undefined ? n : wireStart(changedAt);
	let owner = 0;
	let checkpoint = 0;
	for (let i = 0; i < stableEnd; i++) {
		const m = view[i] as Msg;
		if (m.role === "user" && !m.synthetic && m.attribution !== "agent" && ++owner % CHECKPOINT_TURNS === 0) checkpoint = Math.min(wireEnd(i), stableEnd);
	}
	const second = checkpoint > 0 ? checkpoint : changedAt !== undefined ? stableEnd : wireStart(n - 1);
	return second > 0 && second < n ? [n, second] : [n];
}

type Mode = "baseline" | "engine" | "recorded";

function simulate(
	entries: readonly SessionEntryLike[],
	settings: ContextSettings,
	fit: Fit,
	prices: ReplayPrices,
	measure: Measure,
	mode: Mode,
): ScenarioResult {
	const res: ScenarioResult = { reads: 0, writes: 0, costUsd: 0, cuts: 0, coldCuts: 0, cold: 0, breaks: 0, finalContext: 0, maxContext: 0 };
	const ttlMs = settings.cacheTtlMinutes * 60_000;
	/** Cache entries: prefix hash -> when last written or read (ms). */
	const cache = new Map<bigint, number>();
	let head: { touched: number; digest?: string; model?: string } | undefined;
	let prev: readonly Msg[] | undefined;
	let cut: CutRecord | undefined;
	let applied: string | undefined;
	for (const r of requestsOf(entries)) {
		let view: readonly Msg[] = r.messages;
		if (mode === "engine") {
			const next = decideCut({ messages: r.messages, cut, settings, now: r.at });
			if (next) {
				cut = next;
				res.cuts++;
				if (next.reason === "cold") res.coldCuts++;
			}
			view = projectView(r.messages, cut, settings).messages;
		} else if (mode === "recorded" && r.cut) {
			const key = `${r.cut.throughTs}/${r.cut.at}`;
			if (key !== applied) {
				applied = key;
				res.cuts++;
				if (r.cut.reason === "cold") res.coldCuts++;
			}
			view = projectView(r.messages, r.cut, settings).messages;
		}

		const n = view.length;
		const prefix: bigint[] = [0n];
		const chars: number[] = [0];
		const blocks: number[] = [0];
		for (let i = 0; i < n; i++) {
			const m = view[i] as Msg;
			prefix.push(Bun.hash.wyhash(measure.hash(m), prefix[i] as bigint));
			chars.push((chars[i] as number) + measure.chars(m));
			blocks.push((blocks[i] as number) + blocksOf(m));
		}
		let same = 0;
		if (prev) {
			const limit = Math.min(prev.length, n);
			while (same < limit && (prev[same] === view[same] || measure.json(prev[same] as Msg) === measure.json(view[same] as Msg))) same++;
		}
		const changedAt = prev && same < prev.length && same < n ? same : undefined;

		if (head && (head.digest !== r.digest || head.model !== r.model)) cache.clear();
		const warm = head !== undefined && head.digest === r.digest && head.model === r.model && r.at - head.touched <= ttlMs;
		const marks = breakpoints(view, changedAt);
		let readLen = warm ? 0 : -1;
		if (warm) {
			for (const b of marks) {
				for (let j = b; j > readLen && (blocks[b] as number) - (blocks[j] as number) <= LOOKBACK_BLOCKS; j--) {
					const touched = cache.get(prefix[j] as bigint);
					if (touched !== undefined && r.at - touched <= ttlMs) {
						readLen = j;
						break;
					}
				}
			}
		}

		const context = fit.overhead + (chars[n] as number) / fit.charsPerToken;
		// Cold here, but the system prompt and tools may still be cached by another session of the
		// same profile: the provider's own read on this request tells, up to the overhead.
		const read =
			readLen < 0 ? Math.min(r.usage.cacheRead, fit.overhead) : fit.overhead + (chars[readLen] as number) / fit.charsPerToken;
		if (readLen < 0) res.cold++;
		else if (prev && readLen < prev.length) res.breaks++;
		res.reads += read;
		res.writes += context - read;
		res.finalContext = context;
		res.maxContext = Math.max(res.maxContext, context);

		head = { touched: r.at, digest: r.digest, model: r.model };
		if (readLen > 0) cache.set(prefix[readLen] as bigint, r.at);
		for (const b of marks) cache.set(prefix[b] as bigint, r.at);
		prev = view;
	}
	res.costUsd = cost(res.reads, res.writes, prices);
	return res;
}

interface Usage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
}

interface Request {
	/** Request time (ms): the assistant message's own timestamp, set when its stream started. */
	at: number;
	/** What omp built: the messages on the path before the response, after compactions. */
	messages: Msg[];
	usage: Usage;
	digest?: string;
	model?: string;
	/** Latest cut recorded on the path before the response (the extension records it before the request). */
	cut?: CutRecord;
}

/** Context being built along one path of the session tree. */
interface PathState {
	leaf: string | undefined;
	messages: Msg[];
	/** Entries since the latest compaction with the message count before each: compactions keep messages from `firstKeptEntryId` on. */
	trail: { id: string; at: number }[];
	digest?: string;
	cut?: CutRecord;
}

function emptyState(): PathState {
	return { leaf: undefined, messages: [], trail: [] };
}

/**
 * Provider requests in file order, each with the context omp would have built
 * for it. Follows the session tree: an entry whose parent is not the current
 * leaf (a branch, a side entry) rebuilds the context along its own path.
 */
function* requestsOf(entries: readonly SessionEntryLike[]): Generator<Request> {
	const byId = new Map<string, SessionEntryLike>();
	let st = emptyState();
	for (const e of entries) {
		if (e.type === "session") continue;
		const parent = typeof e.parentId === "string" ? e.parentId : undefined;
		if (parent !== st.leaf) st = rebuild(parent, byId);
		const msg = e.type === "message" ? e.message : undefined;
		if (msg?.role === "assistant" && msg.usage) {
			const u = msg.usage;
			const usage = { input: num(u.input), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite) };
			if (usage.input + usage.cacheRead + usage.cacheWrite > 0) {
				const at = Number.isFinite(msg.timestamp) ? msg.timestamp : Date.parse(e.timestamp);
				yield { at, messages: st.messages.slice(), usage, digest: st.digest, model: msg.model, cut: st.cut };
			}
		}
		if (typeof e.id === "string") byId.set(e.id, e);
		apply(st, e);
	}
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function rebuild(leaf: string | undefined, byId: ReadonlyMap<string, SessionEntryLike>): PathState {
	const path: SessionEntryLike[] = [];
	const seen = new Set<string>();
	for (let id = leaf; id !== undefined && !seen.has(id); ) {
		seen.add(id);
		const e = byId.get(id);
		if (!e) break;
		path.push(e);
		id = typeof e.parentId === "string" ? e.parentId : undefined;
	}
	const st = emptyState();
	for (let i = path.length - 1; i >= 0; i--) apply(st, path[i] as SessionEntryLike);
	st.leaf = leaf;
	return st;
}

/** Add one entry to the context, the way omp's session context builder treats it. */
function apply(st: PathState, e: SessionEntryLike): void {
	st.leaf = typeof e.id === "string" ? e.id : st.leaf;
	st.trail.push({ id: e.id, at: st.messages.length });
	const at = Date.parse(e.timestamp);
	switch (e.type) {
		case "message": {
			const m = e.message;
			if (!m || (m.role === "assistant" && droppedAssistant(m))) return;
			st.messages.push(m);
			return;
		}
		case "custom_message": {
			if (e.excludeFromContext === true || (typeof e.content !== "string" && !Array.isArray(e.content))) return;
			// Checked above to be a string or an array; blocks are passed through as omp would.
			const content = e.content as CustomMsg["content"];
			st.messages.push({ role: "custom", customType: e.customType ?? "custom", content, display: e.display === true, timestamp: at });
			return;
		}
		case "branch_summary":
			if (typeof e.summary === "string" && e.summary) st.messages.push({ role: "branchSummary", summary: e.summary, fromId: e.fromId, timestamp: at });
			return;
		case "compaction": {
			const kept = st.trail.find(t => t.id === e.firstKeptEntryId);
			const from = kept ? kept.at : st.messages.length;
			const tail = st.messages.slice(from);
			st.messages = [{ role: "compactionSummary", summary: e.summary ?? "", tokensBefore: e.tokensBefore, timestamp: at }, ...tail];
			st.trail = st.trail.filter(t => kept !== undefined && t.at >= from).map(t => ({ id: t.id, at: t.at - from + 1 }));
			return;
		}
		case "custom":
			if (e.customType === "system-prompt-digest") st.digest = String(e.data);
			else if (e.customType === CUT_ENTRY_TYPE) st.cut = latestCut([e]) ?? st.cut;
			return;
		default:
			return;
	}
}

/** Assistant messages omp leaves out of the context: retry-recovery turns and empty error turns. */
function droppedAssistant(m: AssistantMsg): boolean {
	if ("retryRecovery" in m && m.retryRecovery === true) return true;
	if (m.stopReason !== "error") return false;
	return !m.content.some(b => {
		if (b.type === "text") return "text" in b && typeof b.text === "string" && b.text.trim().length > 0;
		if (b.type === "thinking") return "thinking" in b && typeof b.thinking === "string" && b.thinking.trim().length > 0;
		return true;
	});
}

function pct(a: number, b: number): string {
	if (b === 0) return "n/a";
	const d = ((a - b) / b) * 100;
	return `${d >= 0 ? "+" : ""}${d.toFixed(1)}%`;
}

/** Plain-text table of a report. */
export function formatReplay(r: ReplayReport): string {
	const head = ["scenario", "reads (tok)", "writes (tok)", "cost ($)", "cuts", "cold req", "breaks", "final ctx", "max ctx"];
	const rows: string[][] = [
		["actual", formatCount(r.actual.reads), formatCount(r.actual.writes), r.actual.costUsd.toFixed(2), "-", "-", "-", formatCount(r.actual.finalContext), formatCount(r.actual.maxContext)],
	];
	const scenarios: [string, ScenarioResult][] = [...(r.recorded ? [["recorded", r.recorded] as [string, ScenarioResult]] : []), ["baseline", r.baseline], ["engine", r.engine]];
	for (const [name, s] of scenarios) {
		rows.push([
			name,
			formatCount(s.reads),
			formatCount(s.writes),
			s.costUsd.toFixed(2),
			name === "baseline" ? "-" : `${s.cuts} (${s.coldCuts} cold)`,
			String(s.cold),
			String(s.breaks),
			formatCount(s.finalContext),
			formatCount(s.maxContext),
		]);
	}
	const widths = head.map((h, i) => Math.max(h.length, ...rows.map(row => (row[i] as string).length)));
	const line = (cells: readonly string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number))).join("  ");
	const [checkName, check] = r.recorded ? ["recorded", r.recorded] : ["baseline", r.baseline];
	return [
		`requests ${r.requests} · compactions ${r.compactions} · recorded cuts ${r.recordedCuts} · fitted on the ${r.fittedOn}: ${r.charsPerToken.toFixed(2)} chars/token, overhead ${formatCount(r.overheadTokens)} tokens · prices $${r.prices.readPerM}/M read, $${r.prices.writePerM}/M write`,
		"",
		line(head),
		...rows.map(line),
		"",
		`${checkName} vs actual: reads ${pct(check.reads, r.actual.reads)}, writes ${pct(check.writes, r.actual.writes)}, cost ${pct(check.costUsd, r.actual.costUsd)}`,
		`engine vs baseline: reads ${pct(r.engine.reads, r.baseline.reads)}, writes ${pct(r.engine.writes, r.baseline.writes)}, cost ${pct(r.engine.costUsd, r.baseline.costUsd)}, final context ${pct(r.engine.finalContext, r.baseline.finalContext)}`,
	].join("\n");
}
