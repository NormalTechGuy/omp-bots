/**
 * The fold: our own compaction result for omp's `session_before_compact`.
 * No model call. The summary is a fixed lead-in, the folded span and a digest
 * the library already holds (open threads, recent log entries), capped at a
 * line boundary. Deterministic in its arguments.
 */
import { formatCount } from "./view";

/** Largest digest (characters, truncation marker included) placed in a fold summary. */
export const FOLD_DIGEST_MAX_CHARS = 24_000;

/** Fixed first paragraph of every fold summary. */
export const FOLD_LEAD =
	"Earlier parts of this conversation were folded. What happened is kept in the library notes below and in the full transcript; brain_search finds anything, brain_recall loads exact words.";

/** Compaction result handed back to omp (the shape `session_before_compact` accepts). */
export interface Fold {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	details: { omp_bots: { v: 1; digestChars: number } };
}

/**
 * Build the fold. `spanFrom`/`spanTo` are timestamps (ISO strings are shown as
 * `YYYY-MM-DD HH:MM UTC`, anything else as given). `details.omp_bots.digestChars`
 * counts the digest characters actually included.
 */
export function buildFold(args: {
	firstKeptEntryId: string;
	tokensBefore: number;
	digest: string;
	spanFrom?: string;
	spanTo?: string;
}): Fold {
	const digest = capDigest(args.digest.trim(), FOLD_DIGEST_MAX_CHARS);
	const from = args.spanFrom ? spanTime(args.spanFrom) : undefined;
	const to = args.spanTo ? spanTime(args.spanTo) : undefined;
	const span = from && to ? `Folded span: ${from} to ${to}.` : from ? `Folded span: from ${from}.` : to ? `Folded span: until ${to}.` : "";
	const summary = [FOLD_LEAD, span, digest.text].filter(Boolean).join("\n\n");
	return {
		summary,
		firstKeptEntryId: args.firstKeptEntryId,
		tokensBefore: args.tokensBefore,
		details: { omp_bots: { v: 1, digestChars: digest.kept } },
	};
}

function spanTime(value: string): string {
	const ms = /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : value;
}

/** `text` cut to at most `max` characters at a line boundary, with a marker saying how much was left out. */
function capDigest(text: string, max: number): { text: string; kept: number } {
	if (text.length <= max) return { text, kept: text.length };
	const room = max - 120;
	let end = text.lastIndexOf("\n", room);
	if (end <= 0) {
		const code = text.charCodeAt(room - 1);
		end = code >= 0xd800 && code <= 0xdbff ? room - 1 : room;
	}
	const kept = text.slice(0, end).trimEnd();
	const marker = `[… ${formatCount(text.length - kept.length)} more characters of library notes not shown; brain_search finds them]`;
	return { text: `${kept}\n${marker}`, kept: kept.length };
}
