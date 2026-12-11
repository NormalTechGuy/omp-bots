/**
 * Query terms for the brain's keyword search: word pieces for the stemmed
 * FTS5 table, identifier-like tokens for the trigram table, and MATCH
 * expressions built from them that are always valid FTS5 syntax.
 */

/** Function words that match almost every unit and say nothing about the query. */
const STOPWORDS: Record<string, true> = Object.fromEntries(
	(
		"a about all an and any are as at be been but by can could did do does for from had has have he her his how " +
		"i if in into is it its me my no not of on or our she should so some than that the their them then there " +
		"these they this those to up us was we were what when where which who why will with would you your"
	)
		.split(" ")
		.map(w => [w, true]),
);

/** At most this many terms of each kind are used (long prompts are cut, not rejected). */
const MAX_TERMS = 32;
/** Identifier tokens longer than this are ignored (URLs, hashes in prose). */
const MAX_IDENT = 64;

export interface QueryTerms {
	/** Lowercased letter/digit runs, stopwords removed, deduplicated, in query order. */
	words: string[];
	/** Identifier-like tokens as written (3–64 chars), deduplicated, in query order. */
	idents: string[];
}

/**
 * A token is identifier-like when it has a digit, one of `! # _ - .` or an
 * inner lower→upper case change (camelCase): `!36`, `ReviewOps33`,
 * `E_ACCESS`, `acme-api`, `v1.2`.
 */
function isIdentifier(token: string): boolean {
	return /[0-9!#_.-]/.test(token) || /\p{Ll}\p{Lu}/u.test(token);
}

/** Split a query into word and identifier terms. Never throws; may return empty lists. */
export function queryTerms(text: string): QueryTerms {
	const words: string[] = [];
	const seenWords = new Set<string>();
	for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
		const w = m[0].toLowerCase();
		if (seenWords.has(w) || STOPWORDS[w] === true) continue;
		if (w.length < 2 && !/\p{N}/u.test(w)) continue;
		seenWords.add(w);
		words.push(w);
		if (words.length >= MAX_TERMS) break;
	}
	const idents: string[] = [];
	const seenIdents = new Set<string>();
	for (const raw of text.split(/[\s,;:()[\]{}<>"'`|]+/)) {
		const t = raw.replace(/^[.\-_?]+/, "").replace(/[.,;:?!\-_]+$/, "");
		if (t.length < 3 || t.length > MAX_IDENT || !/[\p{L}\p{N}]/u.test(t) || !isIdentifier(t)) continue;
		const key = t.toLowerCase();
		if (seenIdents.has(key)) continue;
		seenIdents.add(key);
		idents.push(t);
		if (idents.length >= MAX_TERMS) break;
	}
	return { words, idents };
}

function quote(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}

/**
 * MATCH expression for the porter/unicode61 table: every word quoted, OR-ed,
 * prefix match for words of 4+ characters. Undefined when there are none.
 */
export function wordsMatch(words: readonly string[]): string | undefined {
	if (words.length === 0) return undefined;
	return words.map(w => (w.length >= 4 ? `${quote(w)}*` : quote(w))).join(" OR ");
}

/** MATCH expression for the trigram table: every identifier quoted (substring match), OR-ed. */
export function trigramMatch(idents: readonly string[]): string | undefined {
	if (idents.length === 0) return undefined;
	return idents.map(quote).join(" OR ");
}
