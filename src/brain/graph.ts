/**
 * M4 graph relations (design v2 §2 M4), research experiment `graph`.
 */

/**
 * Deterministic entity keys of a text (design v2 §2 M4 G-ent, §3.3 step 6).
 * The authority resolver's conflict check pairs an inferred item with an
 * owner memory when they share a key; the graph arm's G-ent adds the
 * per-scope document-frequency cut and the fan-out cap.
 *
 * Keys, lowercased and deduplicated in text order:
 *   - GitLab refs: `#12`, `!34`, `group/project#12`, `group/project!34`;
 *   - commit SHAs: 7-40 hex characters holding a digit and a letter;
 *   - file paths: a `/`-separated token with a file extension, or a bare
 *     name with an extension of 1-5 letters (`service.ts`);
 *   - identifiers: CamelCase (inner lower→upper change), snake_case,
 *     kebab-case (letters on both sides of each `-`), each ≥ 3 characters;
 *   - quoted titles: 3-80 characters between straight or curly double quotes;
 *   - capitalised multi-word names: two or more consecutive capitalised words
 *     (`Release Board`), excluding the sentence's first word when it stands
 *     alone with one other.
 */

const REF = /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+)?[#!]\d+\b/g;
const SHA = /\b[0-9a-f]{7,40}\b/g;
const PATH = /(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6}\b|\b[\w-]+\.(?:[a-z]{1,5})\b/g;
const IDENT = /\b(?:[A-Za-z][A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+|[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)+)\b/g;
const QUOTED = /["“]([^"“”\n]{3,80})["”]/g;
const NAME = /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g;

/** Words that are capitalised for grammar, not as names; a name made only of them is no key. */
const FUNCTION_CAPS: Record<string, true> = Object.fromEntries(["the", "a", "an", "this", "that", "we", "i", "it", "our", "and", "but", "or", "if", "when", "then"].map(w => [w, true]));

export function entityKeys(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (k: string) => {
		const key = k.trim().toLowerCase();
		if (key.length < 2 || seen.has(key)) return;
		seen.add(key);
		out.push(key);
	};
	for (const m of text.matchAll(REF)) add(m[0]);
	for (const m of text.matchAll(SHA)) if (/\d/.test(m[0]) && /[a-f]/.test(m[0])) add(m[0]);
	for (const m of text.matchAll(PATH)) if (!/^\d+(\.\d+)*$/.test(m[0]) && !/\.(?:e\.g|i\.e)$/i.test(m[0])) add(m[0]);
	for (const m of text.matchAll(IDENT)) if (m[0].length >= 3) add(m[0]);
	for (const m of text.matchAll(QUOTED)) add(m[1] ?? "");
	for (const m of text.matchAll(NAME)) {
		const words = m[0].split(/\s+/).filter(w => FUNCTION_CAPS[w.toLowerCase()] !== true);
		if (words.length >= 2) add(words.join(" "));
	}
	return out;
}
