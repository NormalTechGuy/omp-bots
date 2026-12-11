/**
 * YAML front matter for library notes, using Bun's built-in YAML (no
 * dependency). Notes stay plain Markdown that Obsidian and any editor read.
 */

export interface ParsedNote {
	/** Front matter object, or null when the note has none. */
	fm: Record<string, unknown> | null;
	/** Everything after the closing `---` line (leading blank line removed). */
	body: string;
	/** Set when front matter exists but is not valid YAML (or not a mapping). */
	error?: string;
}

const OPEN = /^---\r?\n/;

/** Split and parse a note. Never throws; malformed front matter is reported in `error`. */
export function parseFrontMatter(text: string): ParsedNote {
	if (!OPEN.test(text)) return { fm: null, body: text };
	const rest = text.replace(OPEN, "");
	const close = rest.search(/^---\s*$/m);
	if (close < 0) return { fm: null, body: text, error: "front matter is not closed with ---" };
	const yaml = rest.slice(0, close);
	let body = rest.slice(close).replace(/^---\s*(\r?\n|$)/, "");
	body = body.replace(/^\r?\n/, "");
	let parsed: unknown;
	try {
		parsed = yaml.trim() === "" ? {} : Bun.YAML.parse(yaml);
	} catch (err) {
		return { fm: null, body, error: `front matter is not valid YAML: ${(err as Error).message}` };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { fm: null, body, error: "front matter is not a mapping" };
	}
	return { fm: parsed as Record<string, unknown>, body };
}

/**
 * Serialize front matter + body. Keys keep insertion order; undefined values
 * are dropped. Output is deterministic for the same input.
 */
export function serializeNote(fm: Record<string, unknown> | null, body: string): string {
	const cleanBody = body.endsWith("\n") ? body : `${body}\n`;
	if (!fm) return cleanBody;
	const clean: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(fm)) {
		if (v === undefined) continue;
		if (Array.isArray(v) && v.length === 0) continue;
		clean[k] = v;
	}
	let yaml = Bun.YAML.stringify(clean, null, 2);
	if (!yaml.endsWith("\n")) yaml += "\n";
	return `---\n${yaml}---\n${cleanBody}`;
}

/** `[[Note name]]` → "Note name"; `[[Note|alias]]` → "Note"; other strings unchanged. */
export function wikiTarget(link: string): string {
	const m = /^\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]\s*$/.exec(link);
	return (m?.[1] ?? link).trim();
}

/** All `[[...]]` link targets in a text, in order, without duplicates. */
export function wikiLinks(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const m of text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
		const t = (m[1] ?? "").trim();
		if (t && !seen.has(t)) {
			seen.add(t);
			out.push(t);
		}
	}
	return out;
}
