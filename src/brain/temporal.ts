/**
 * Time-aware search (`brain.temporal`), adapted from Hindsight (MIT,
 * `hindsight_api/engine/memories/pg/recall.py` and `engine/search/reranking.py`):
 *
 * - The calendar window a query names, relative to its `now`, in the owner's
 *   local days (`parseWindow`: chrono-node plus calendar rules; weeks run
 *   Monday–Sunday, windows never reach past today).
 * - Units dated inside the window, similarity-gated and spread over the
 *   window, as one more ranked list (`temporalEntries`: pool 60, 10 entry
 *   points over 8 time buckets).
 * - Every result's score × `1 + 0.2·(proximity − 0.5)`, its closeness to the
 *   window (`windowProximity`, `proximityFactor`).
 *
 * All comparisons are in local wall-clock time ("wall ms": the local date and
 * time read as if they were UTC). A window is whole local days; a unit's time
 * is converted with the zone offset at that very instant (`wallTime`), so
 * daylight-saving changes inside or between window and unit are exact; a
 * bare date ("2025-06-10", a dated note) is that calendar day, not UTC midnight.
 *
 * chrono-node is loaded on first use, so a missing dependency turns the
 * feature off (`loadWindowParser` resolves undefined) instead of breaking
 * the extension.
 */

import type * as Chrono from "chrono-node";

const DAY_MS = 86_400_000;
/** Hindsight `_TEMPORAL_POOL_SIZE`, `_TEMPORAL_ENTRY_POINTS`, `_TEMPORAL_COVERAGE_BUCKETS`. */
export const TEMPORAL_POOL = 60;
export const TEMPORAL_ENTRY_POINTS = 10;
export const TEMPORAL_BUCKETS = 8;
/** Hindsight's temporal-retrieval similarity threshold (`semantic_threshold`). */
export const TEMPORAL_MIN_COS = 0.1;
/** Hindsight `_TEMPORAL_ALPHA`. */
const BOOST_ALPHA = 0.2;

/** An inclusive window of whole local days, in wall ms. */
export interface TimeWindow {
	/** First day, `YYYY-MM-DD` (local). */
	start: string;
	/** Last day, `YYYY-MM-DD` (local). */
	end: string;
	/** Midnight starting `start`, wall ms. */
	startMs: number;
	/** Last millisecond of `end`, wall ms. */
	endMs: number;
	/** The phrases the window came from. */
	phrase: string;
}

/**
 * The window `text` names, seen at `nowMs` (epoch ms). `utcOffsetMinutes`
 * fixes the owner's zone offset; default: this host's zone, DST included.
 */
export type WindowParser = (text: string, nowMs: number, utcOffsetMinutes?: number) => TimeWindow | undefined;

let parser: Promise<WindowParser | undefined> | undefined;

/** The window parser, or undefined when chrono-node cannot be loaded. Loaded once. */
export function loadWindowParser(): Promise<WindowParser | undefined> {
	// Dynamic on purpose: an installed copy without its node_modules must still load the extension;
	// a static import would fail the whole extension instead of turning this feature off.
	parser ??= import("chrono-node").then(
		chrono => (text: string, nowMs: number, off?: number) => parseWindow(chrono, text, toWall(nowMs, off)),
		() => undefined,
	);
	return parser;
}

/** Epoch ms → wall ms with a fixed offset, or this host's offset at that instant. */
function toWall(ms: number, utcOffsetMinutes?: number): number {
	return ms + (utcOffsetMinutes ?? -new Date(ms).getTimezoneOffset()) * 60_000;
}

/** A date, optionally with a time of day, and no zone: its fields are local wall time as written. */
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?$/;

/**
 * A unit's time (`ts`) in wall ms: a bare date is that local calendar day
 * (its midnight) and a date-time without a zone is that local time, both
 * read field by field; a time with a zone is converted with the offset at
 * that instant (`utcOffsetMinutes` fixed, or this host's zone). Undefined
 * when it does not parse.
 */
export function wallTime(ts: string, utcOffsetMinutes?: number): number | undefined {
	const m = LOCAL_TIME.exec(ts);
	if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), Number((m[7] ?? "0").padEnd(3, "0")));
	const ms = Date.parse(ts);
	return Number.isFinite(ms) ? toWall(ms, utcOffsetMinutes) : undefined;
}

/** Day span: midnights (wall ms) of the first and last day. */
interface Span {
	from: number;
	to: number;
}

const dayOf = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const monthSpan = (y: number, m0: number): Span => ({ from: Date.UTC(y, m0, 1), to: Date.UTC(y, m0 + 1, 1) - DAY_MS });
const yearSpan = (y: number): Span => ({ from: Date.UTC(y, 0, 1), to: Date.UTC(y + 1, 0, 1) - DAY_MS });

/** Monday (midnight) of the week holding `dayMs`. */
function mondayOf(dayMs: number): number {
	return dayMs - ((new Date(dayMs).getUTCDay() + 6) % 7) * DAY_MS;
}

/** Words that name "now" rather than a period: never a window. */
const NOT_A_WINDOW = /^(right now|now|currently|current)$/i;
/** Rolling ranges: "in the last two weeks", "past three days", "the past month". */
const ROLLING = /\b(?:last|past)\s+(?:(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|few|couple(?: of)?)\s+)?(day|week|month|year)s?\b/i;
/** A bare year chrono leaves alone: "in 2023", "during 2024". */
const BARE_YEAR = /\b(?:in|during|throughout|since)\s+((?:19|20)\d\d)\b/gi;
/** Words that place a phrase on the calendar when chrono certifies no date part (relative days, periods). */
const CALENDAR_WORDS = /\b(today|tonight|yesterday|tomorrow|morning|afternoon|evening|night|ago|day|days|week|weeks|weekend|month|months|year|years)\b/;
/** Units below a day: "after 3 seconds", "in 2 hours" are not periods. */
const SUB_DAY = /\b(sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours)\b/;
/** Numbers with a slash and no year read like fractions or ratios ("3/5 tests"), not dates. */
const SLASH_PAIR = /^\d{1,2}\/\d{1,2}$/;
/** Words that put a weekday ahead, in the match or just before it ("next Monday", "this coming Friday", "upcoming Tuesday"). */
const FUTURE = /\b(next|coming|upcoming|following)\b/;
const FUTURE_BEFORE = /\b(next|coming|upcoming|following)\s+(the\s+)?$/;

/**
 * The calendar window `text` restricts its events to, or undefined when it
 * names none. Only phrases with calendar evidence count: a certain day,
 * month, year or weekday, or a day-level word ("yesterday", "3 days ago");
 * a clock time alone ("at 10:30", "the 9:16 layout"), a duration below a day
 * ("after 3 seconds") and a slash pair without a year ("3/5 tests") do not.
 * Arithmetic over dates ("how many days ago did I …") is not a window;
 * neither is "now" or a window entirely after today (nothing is dated later
 * than now). Several dates give their hull; "<month> last year" and
 * "between X and Y" combine; "since/after X" runs to today; "before X" is
 * not a window. Windows end at today at the latest ("this month" = the 1st
 * through today; "earlier this week/month" ends yesterday). `nowWall` is the
 * query time in wall ms; the window is in wall ms too.
 */
export function parseWindow(chrono: typeof Chrono, text: string, nowWall: number): TimeWindow | undefined {
	if (!Number.isFinite(nowWall)) return undefined;
	const today = dayOf(nowWall);
	const results = chrono.casual.parse(text, { instant: new Date(nowWall), timezone: 0 });
	const spans: { span: Span; index: number; length: number; yearOnly?: number; noYear?: boolean }[] = [];
	for (const r of results) {
		if (NOT_A_WINDOW.test(r.text.trim())) continue;
		const s = resultSpan(r, text, today);
		if (!s) continue;
		spans.push({ ...s, index: r.index, length: r.text.length });
	}
	for (const m of text.matchAll(BARE_YEAR)) {
		const y = Number(m[1]);
		const index = (m.index ?? 0) + m[0].length - 4;
		if (!spans.some(s => index >= s.index && index < s.index + s.length)) spans.push({ span: yearSpan(y), index, length: 4 });
	}
	if (spans.length === 0) return undefined;
	spans.sort((a, b) => a.index - b.index);
	// "<month or day> last year": a date without a year takes the year another result names alone.
	const yearOnly = spans.filter(s => s.yearOnly !== undefined);
	const single = yearOnly.length === 1 ? yearOnly[0] : undefined;
	if (single?.yearOnly !== undefined) {
		const dated = spans.filter(s => s.noYear);
		if (dated.length > 0) {
			for (const s of dated) s.span = shiftToYear(s.span, single.yearOnly);
			spans.splice(spans.indexOf(single), 1);
		}
	}
	const first = spans[0];
	if (!first) return undefined;
	let from = Math.min(...spans.map(s => s.span.from));
	let to = Math.max(...spans.map(s => s.span.to));
	const lead = text.slice(Math.max(0, first.index - 12), first.index).toLowerCase();
	if (/\b(?:since|after)\s+(?:the\s+)?$/.test(lead)) {
		if (/\bafter\s+(?:the\s+)?$/.test(lead)) from = first.span.to + DAY_MS;
		to = today;
	} else if (/\b(?:before|until|till)\s+(?:the\s+)?$/.test(lead) && spans.length === 1) {
		return undefined;
	}
	if (from > today) return undefined;
	to = Math.min(to, today);
	if (to < from) return undefined;
	return {
		start: isoDay(from),
		end: isoDay(to),
		startMs: from,
		endMs: to + DAY_MS - 1,
		phrase: spans.map(s => text.slice(s.index, s.index + s.length)).join(" … "),
	};
}

/** Same month/day in year `y` (a day span keeps its length). */
function shiftToYear(span: Span, y: number): Span {
	const a = new Date(span.from);
	const b = new Date(span.to);
	return { from: Date.UTC(y, a.getUTCMonth(), a.getUTCDate()), to: Date.UTC(y + (b.getUTCFullYear() - a.getUTCFullYear()), b.getUTCMonth(), b.getUTCDate()) };
}

function dateOf(c: Chrono.ParsedComponents): number {
	return Date.UTC(c.get("year") ?? 1970, (c.get("month") ?? 1) - 1, c.get("day") ?? 1);
}

/** One chrono result's day span, by what the phrase names; undefined when it is no calendar period. */
function resultSpan(r: Chrono.ParsedResult, text: string, today: number): { span: Span; yearOnly?: number; noYear?: boolean } | undefined {
	const t = r.text.toLowerCase();
	const c = r.start;
	const known = (k: Chrono.Component) => c.isCertain(k);
	// Calendar evidence: a clock time, a duration below a day or a slash pair without a year is not a period.
	if (SUB_DAY.test(t) || SLASH_PAIR.test(t.trim())) return undefined;
	if (!known("day") && !known("month") && !known("year") && !known("weekday") && !CALENDAR_WORDS.test(t)) return undefined;
	const monday = mondayOf(today);
	const before = text.slice(Math.max(0, r.index - 10), r.index).toLowerCase();
	const earlier = /\bearlier\s+$/.test(before);
	const yesterday = today - DAY_MS;
	// Weeks and weekends (chrono gives a single day).
	if (/\bweekend\b/.test(t)) {
		if (/\b(last|past|previous)\b/.test(t)) return { span: { from: monday - 2 * DAY_MS, to: monday - DAY_MS } };
		return { span: { from: monday + 5 * DAY_MS, to: monday + 6 * DAY_MS } };
	}
	const rolling = ROLLING.exec(t);
	if (rolling && (rolling[1] !== undefined || /^past\b/.test(t) || /\bthe\s+$/.test(before))) {
		// "last two weeks", "past week", "the last month": from chrono's date through today.
		return { span: { from: dateOf(c), to: today } };
	}
	if (/\bweeks?\b/.test(t)) {
		if (/\b(this|current)\b/.test(t)) return { span: { from: monday, to: earlier ? yesterday : monday + 6 * DAY_MS } };
		if (/\b(last|previous)\b/.test(t)) return { span: { from: monday - 7 * DAY_MS, to: monday - DAY_MS } };
		const w = mondayOf(dateOf(c)); // "two weeks ago", "next week"
		return { span: { from: w, to: w + 6 * DAY_MS } };
	}
	if (/\bmonths?\b/.test(t)) {
		const d = new Date(dateOf(c));
		const span = monthSpan(d.getUTCFullYear(), d.getUTCMonth());
		if (/\b(this|current)\b/.test(t) && earlier) span.to = yesterday;
		return { span };
	}
	if (/\byears?\b/.test(t) && !known("month")) {
		const y = c.get("year") ?? new Date(today).getUTCFullYear();
		return { span: yearSpan(y), yearOnly: y };
	}
	if (r.end) {
		const a = dateOf(c);
		const b = dateOf(r.end);
		return { span: { from: Math.min(a, b), to: Math.max(a, b) }, noYear: !known("year") };
	}
	if (known("weekday") && !known("day")) {
		// A weekday alone: one said to be ahead ("next Monday", "coming Tuesday", "this Friday" still to come) is no
		// past period; a bare one is the latest such day.
		let d = dateOf(c);
		if (FUTURE.test(t) || FUTURE_BEFORE.test(before) || (d > today && /\bthis\b/.test(t))) return undefined;
		while (d > today) d -= 7 * DAY_MS;
		return { span: { from: d, to: d } };
	}
	if (known("day") || !known("month")) {
		// A day: explicit or relative ("3 days ago", "yesterday at 8", "tonight", "this morning").
		let d = dateOf(c);
		// A month and day without a year that would lie ahead is last year's.
		if (known("month") && !known("year") && d > today) d = Date.UTC(new Date(d).getUTCFullYear() - 1, new Date(d).getUTCMonth(), new Date(d).getUTCDate());
		return { span: { from: d, to: d }, noYear: !known("year") };
	}
	// A month without a day: the whole month; without a year, the latest one not after today.
	const m0 = (c.get("month") ?? 1) - 1;
	let y = c.get("year") ?? new Date(today).getUTCFullYear();
	if (!known("year") && Date.UTC(y, m0, 1) > today) y--;
	return { span: monthSpan(y, m0), noYear: !known("year") };
}

/**
 * Closeness of `whenMs` to the window, in [0, 1]: 1 inside; outside, linear
 * decay with the distance to the nearer edge, reaching 0 at half the window's
 * length (Hindsight `_window_proximity`).
 */
export function windowProximity(whenMs: number, w: Pick<TimeWindow, "startMs" | "endMs">): number {
	if (whenMs >= w.startMs && whenMs <= w.endMs) return 1;
	const halfDays = (w.endMs - w.startMs) / DAY_MS / 2;
	if (halfDays <= 0) return 0;
	const edge = whenMs < w.startMs ? w.startMs : w.endMs;
	return 1 - Math.min(Math.abs(whenMs - edge) / DAY_MS / halfDays, 1);
}

/** Score factor of a unit dated `whenMs` (undefined: no date, neutral): `1 + 0.2·(proximity − 0.5)`, in [0.9, 1.1]. */
export function proximityFactor(whenMs: number | undefined, w: Pick<TimeWindow, "startMs" | "endMs">): number {
	return 1 + BOOST_ALPHA * ((whenMs === undefined ? 0.5 : windowProximity(whenMs, w)) - 0.5);
}

/** A candidate for the in-window list: a unit dated `whenMs` with query cosine `cos`; `id` breaks ties. */
export interface TemporalCandidate {
	key: number;
	id: string;
	whenMs: number;
	cos: number;
}

/**
 * Entry points of the in-window list: candidates inside the window with
 * cosine ≥ `minCos`, the TEMPORAL_POOL most similar (ties by id), then
 * TEMPORAL_ENTRY_POINTS of them picked round-robin over TEMPORAL_BUCKETS
 * equal time buckets of the window (each populated bucket's best first,
 * strongest first per tier; Hindsight `_select_with_temporal_coverage`).
 * Returned in pick order, which is the list's rank order.
 */
export function temporalEntries(candidates: Iterable<TemporalCandidate>, w: Pick<TimeWindow, "startMs" | "endMs">, minCos = TEMPORAL_MIN_COS): TemporalCandidate[] {
	const bySim = (a: TemporalCandidate, b: TemporalCandidate) => b.cos - a.cos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	const pool: TemporalCandidate[] = [];
	for (const c of candidates) if (c.whenMs >= w.startMs && c.whenMs <= w.endMs && c.cos >= minCos) pool.push(c);
	pool.sort(bySim);
	pool.length = Math.min(pool.length, TEMPORAL_POOL);
	if (pool.length <= TEMPORAL_ENTRY_POINTS) return pool;
	const span = w.endMs - w.startMs;
	const buckets = new Map<number, TemporalCandidate[]>();
	for (const c of pool) {
		const b = span <= 0 ? 0 : Math.max(0, Math.min(Math.floor(((c.whenMs - w.startMs) / span) * TEMPORAL_BUCKETS), TEMPORAL_BUCKETS - 1));
		const list = buckets.get(b);
		if (list) list.push(c);
		else buckets.set(b, [c]);
	}
	const out: TemporalCandidate[] = [];
	for (let tier = 0; out.length < TEMPORAL_ENTRY_POINTS; tier++) {
		const row: TemporalCandidate[] = [];
		for (const list of buckets.values()) {
			const c = list[tier];
			if (c) row.push(c);
		}
		if (row.length === 0) break;
		row.sort(bySim);
		for (const c of row) if (out.length < TEMPORAL_ENTRY_POINTS) out.push(c);
	}
	return out;
}
