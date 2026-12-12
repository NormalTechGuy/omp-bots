/**
 * M3 temporal retrieval (research, design v2 §2 M3), adapted from Hindsight
 * (MIT, `hindsight_api/engine/memories/pg/recall.py` and
 * `engine/search/reranking.py`):
 *
 * - T-parse: the calendar window a query restricts to, relative to its `now`
 *   (`parseWindow`, chrono-node plus calendar rules: weeks run Monday–Sunday,
 *   UTC days, windows never reach past today).
 * - T-arm: units mentioned inside the window, similarity-gated and spread over
 *   the window (`temporalEntries`: pool 60, 10 entry points over 8 buckets).
 * - T-prox: a unit's closeness to the window (`windowProximity`).
 * - T-rec: a unit's freshness (`recency`, linear 365 d or exponential with a
 *   30-day half-life).
 * Both boosts multiply a score by `1 + 0.2·(signal − 0.5)` (`boost`).
 *
 * Nothing here runs unless `BrainExperiments.temporal` is set.
 */

import * as chrono from "chrono-node";
import type { TemporalExperiment } from "../core/types";

const DAY_MS = 86_400_000;
/** Hindsight `_TEMPORAL_POOL_SIZE`, `_TEMPORAL_ENTRY_POINTS`, `_TEMPORAL_COVERAGE_BUCKETS`. */
export const TEMPORAL_POOL = 60;
export const TEMPORAL_ENTRY_POINTS = 10;
export const TEMPORAL_BUCKETS = 8;
/** Hindsight's temporal-retrieval similarity threshold (`semantic_threshold`). */
export const DEFAULT_MIN_COS = 0.1;
/** Hindsight `_TEMPORAL_ALPHA` and its default recency alpha. */
export const BOOST_ALPHA = 0.2;
const LINEAR_WINDOW_DAYS = 365;
const LINEAR_FLOOR = 0.1;
const HALF_LIFE_DAYS = 30;

/** An inclusive window of whole UTC days. */
export interface TimeWindow {
	/** First day, `YYYY-MM-DD`. */
	start: string;
	/** Last day, `YYYY-MM-DD`. */
	end: string;
	/** Midnight starting `start` (ms). */
	startMs: number;
	/** Last millisecond of `end`. */
	endMs: number;
	/** The query text the window came from. */
	phrase: string;
}

/** Day span: UTC midnights of the first and last day (ms). */
interface Span {
	from: number;
	to: number;
}

const dayOf = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const monthSpan = (y: number, m0: number): Span => ({ from: Date.UTC(y, m0, 1), to: Date.UTC(y, m0 + 1, 1) - DAY_MS });
const yearSpan = (y: number): Span => ({ from: Date.UTC(y, 0, 1), to: Date.UTC(y + 1, 0, 1) - DAY_MS });

/** Monday (UTC midnight) of the week holding `dayMs`. */
function mondayOf(dayMs: number): number {
	return dayMs - ((new Date(dayMs).getUTCDay() + 6) % 7) * DAY_MS;
}

/** Words that name "now" rather than a period: never a window. */
const NOT_A_WINDOW = /^(right now|now|currently|current)$/i;
/** Rolling ranges: "in the last two weeks", "past three days", "the past month". */
const ROLLING = /\b(?:last|past)\s+(?:(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|few|couple(?: of)?)\s+)?(day|week|month|year)s?\b/i;
/** A bare year chrono leaves alone: "in 2023", "during 2024". */
const BARE_YEAR = /\b(?:in|during|throughout|since)\s+((?:19|20)\d\d)\b/gi;

/**
 * The calendar window `text` restricts its events to, relative to `now`
 * (UTC days), or undefined when it names none. Arithmetic over dates ("how
 * many days ago did I …") is not a window; neither is "now", a time of day
 * alone, or a window entirely after today (mention times are never later than
 * `now`). Several dates give their hull; "<month> last year" and "between X
 * and Y" combine; "since/after X" runs to today; "before X" is not a window.
 * Windows end at today at the latest ("this month" = the 1st through today;
 * "earlier this week/month" ends yesterday).
 */
export function parseWindow(text: string, now: string | number | Date): TimeWindow | undefined {
	const nowMs = typeof now === "number" ? now : typeof now === "string" ? Date.parse(now) : now.getTime();
	if (!Number.isFinite(nowMs)) return undefined;
	const today = dayOf(nowMs);
	const results = chrono.casual.parse(text, { instant: new Date(nowMs), timezone: 0 });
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
	if (yearOnly.length === 1) {
		const y = yearOnly[0]!.yearOnly!;
		const dated = spans.filter(s => s.noYear);
		if (dated.length > 0) {
			for (const s of dated) s.span = shiftToYear(s.span, y);
			spans.splice(spans.indexOf(yearOnly[0]!), 1);
		}
	}
	let from = Math.min(...spans.map(s => s.span.from));
	let to = Math.max(...spans.map(s => s.span.to));
	const first = spans[0]!;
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
	return { start: isoDay(from), end: isoDay(to), startMs: from, endMs: to + DAY_MS - 1, phrase: spans.map(s => text.slice(s.index, s.index + s.length)).join(" … ") };
}

/** Same month/day in year `y` (a day span keeps its length). */
function shiftToYear(span: Span, y: number): Span {
	const a = new Date(span.from);
	const b = new Date(span.to);
	return { from: Date.UTC(y, a.getUTCMonth(), a.getUTCDate()), to: Date.UTC(y + (b.getUTCFullYear() - a.getUTCFullYear()), b.getUTCMonth(), b.getUTCDate()) };
}

type Components = chrono.ParsedComponents;

function dateOf(c: Components): number {
	return Date.UTC(c.get("year") ?? 1970, (c.get("month") ?? 1) - 1, c.get("day") ?? 1);
}

/** One chrono result's day span, by what the phrase names. */
function resultSpan(r: chrono.ParsedResult, text: string, today: number): { span: Span; yearOnly?: number; noYear?: boolean } | undefined {
	const t = r.text.toLowerCase();
	const c = r.start;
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
	const known = (k: chrono.Component) => c.isCertain(k);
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
	if (known("day") || known("weekday") || !known("month")) {
		// A day: explicit, relative ("3 days ago", "yesterday", "last Tuesday") or implied ("this morning").
		let d = dateOf(c);
		if (!known("year") && d > today) d = Date.UTC(new Date(d).getUTCFullYear() - 1, new Date(d).getUTCMonth(), new Date(d).getUTCDate());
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

/**
 * Freshness of a unit mentioned at `whenMs`, seen at `nowMs`, in [0, 1]
 * (0.5 neutral; Hindsight `compute_recency_decay`): linear from 1 (today)
 * to a 0.1 floor at 365 days, or 0.5^(days/30). Future times count as fresh.
 */
export function recency(whenMs: number, nowMs: number, decay: NonNullable<TemporalExperiment["recency"]>): number {
	const days = (nowMs - whenMs) / DAY_MS;
	if (decay === "exp-30d") return days <= 0 ? 1 : 0.5 ** (days / HALF_LIFE_DAYS);
	return Math.max(LINEAR_FLOOR, Math.min(1, 1 - days / LINEAR_WINDOW_DAYS));
}

/** Multiplicative boost of a signal in [0, 1]: `1 + 0.2·(signal − 0.5)`, 1 at neutral 0.5. */
export function boost(signal: number): number {
	return 1 + BOOST_ALPHA * (signal - 0.5);
}

/** A T-arm candidate: a unit mentioned at `whenMs` with query cosine `cos`; `id` breaks ties. */
export interface TemporalCandidate {
	key: number;
	id: string;
	whenMs: number;
	cos: number;
}

/**
 * T-arm entry points: candidates inside the window with cosine ≥ `minCos`,
 * the TEMPORAL_POOL most similar (ties by id), then TEMPORAL_ENTRY_POINTS of
 * them picked round-robin over TEMPORAL_BUCKETS equal time buckets of the
 * window (each populated bucket's best first, strongest bucket first per tier;
 * Hindsight `_select_with_temporal_coverage`). Returned in pick order, which
 * is the list's rank order.
 */
export function temporalEntries(candidates: Iterable<TemporalCandidate>, w: Pick<TimeWindow, "startMs" | "endMs">, minCos = DEFAULT_MIN_COS): TemporalCandidate[] {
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
		const row = [...buckets.values()].flatMap(list => (list.length > tier ? [list[tier]!] : []));
		if (row.length === 0) break;
		row.sort(bySim);
		for (const c of row) if (out.length < TEMPORAL_ENTRY_POINTS) out.push(c);
	}
	return out;
}

/**
 * Score factor of T-prox and T-rec for a unit mentioned at `whenMs`
 * (undefined: no time, both signals neutral). T-prox needs a window; when the
 * query has none it is neutral, as in Hindsight.
 */
export function temporalFactor(ex: TemporalExperiment, whenMs: number | undefined, nowMs: number, w: TimeWindow | undefined): number {
	let f = 1;
	if (ex.prox && w) f *= boost(whenMs === undefined ? 0.5 : windowProximity(whenMs, w));
	if (ex.recency) f *= boost(whenMs === undefined ? 0.5 : recency(whenMs, nowMs, ex.recency));
	return f;
}
