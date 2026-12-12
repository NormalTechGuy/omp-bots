/**
 * Redaction before private text reaches a model (design v2 §1.7) and the
 * private deny list shared with `inspect-staged.ts`.
 *
 * Deny list `P/privacy/deny.txt` (never committed): one entry per line,
 * `#` starts a comment line, blank lines ignored.
 *   `host:<name>`  a host name: denied in commits and replaced by
 *                  `gitlab.example` by `redact`;
 *   `re:<regex>`   a JavaScript regular expression (case-insensitive);
 *   anything else  a literal string (case-insensitive).
 */

import * as fs from "node:fs";
import { privatePath } from "./paths";

export interface DenyEntry {
	/** The entry as written (without prefix), for reports. */
	raw: string;
	host: boolean;
	re: RegExp;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Parse deny-list text. Throws on an invalid regex (fail closed). */
export function parseDenyList(text: string): DenyEntry[] {
	const out: DenyEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		const t = line.trim();
		if (!t || t.startsWith("#")) continue;
		if (t.startsWith("re:")) out.push({ raw: t, host: false, re: new RegExp(t.slice(3), "gi") });
		else if (t.startsWith("host:")) out.push({ raw: t.slice(5), host: true, re: new RegExp(escapeRe(t.slice(5)), "gi") });
		else out.push({ raw: t, host: false, re: new RegExp(escapeRe(t), "gi") });
	}
	return out;
}

/** The deny list from `file` (default `P/privacy/deny.txt`). Missing or empty → throws (fail closed). */
export function loadDenyList(file = privatePath("privacy", "deny.txt")): DenyEntry[] {
	const entries = parseDenyList(fs.readFileSync(file, "utf8"));
	if (entries.length === 0) throw new Error(`deny list is empty: ${file}`);
	return entries;
}

/** Deny-list entries found in `text` (each entry once). */
export function denyHits(text: string, deny: readonly DenyEntry[]): DenyEntry[] {
	return deny.filter(d => {
		d.re.lastIndex = 0;
		return d.re.test(text);
	});
}

export interface RedactResult {
	text: string;
	/** Replacements per rule name. */
	counts: Record<string, number>;
}

const SECRET = "[REDACTED]";

/** Secret patterns, applied in order. Each replacement keeps any non-secret prefix. */
const RULES: { name: string; re: RegExp; replace: (m: string, ...g: string[]) => string }[] = [
	{
		name: "private-key",
		re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
		replace: () => `[REDACTED PRIVATE KEY]`,
	},
	{ name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => SECRET },
	{
		name: "token",
		re: /\b(?:glpat-[A-Za-z0-9_-]{16,}|glrt-[A-Za-z0-9_-]{16,}|gldt-[A-Za-z0-9_-]{16,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|hf_[A-Za-z0-9]{30,}|tskey-[A-Za-z0-9-]{16,})/g,
		replace: () => SECRET,
	},
	{
		name: "url-password",
		re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi,
		replace: (_m, pre) => `${pre}:${SECRET}@`,
	},
	{
		name: "env-secret",
		re: /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_]*)(\s*[=:]\s*)(["']?)([^\s"']{4,})\3/gi,
		replace: (_m, key, sep, q) => `${key}${sep}${q}${SECRET}${q}`,
	},
	{
		name: "bearer",
		re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g,
		replace: (_m, kind) => `${kind} ${SECRET}`,
	},
];

/**
 * `text` with secrets replaced by `[REDACTED]` and deny-list host names by
 * `gitlab.example`. Deterministic; idempotent.
 */
export function redact(text: string, deny: readonly DenyEntry[] = loadDenyList()): RedactResult {
	const counts: Record<string, number> = {};
	let out = text;
	for (const rule of RULES) {
		out = out.replace(rule.re, (m: string, ...g: unknown[]) => {
			counts[rule.name] = (counts[rule.name] ?? 0) + 1;
			return rule.replace(m, ...(g.filter(x => typeof x === "string" || x === undefined) as string[]));
		});
	}
	// Longest host names first so "a.b.example" wins over "a".
	for (const d of [...deny].filter(e => e.host).sort((a, b) => b.raw.length - a.raw.length)) {
		out = out.replace(d.re, () => {
			counts.host = (counts.host ?? 0) + 1;
			return "gitlab.example";
		});
	}
	return { text: out, counts };
}
