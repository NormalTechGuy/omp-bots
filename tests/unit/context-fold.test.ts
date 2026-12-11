import { describe, expect, test } from "bun:test";
import { buildFold, FOLD_DIGEST_MAX_CHARS, FOLD_LEAD } from "../../src/context/fold";

describe("buildFold", () => {
	test("returns omp's compaction shape with the lead-in, the span and the digest", () => {
		const digest = "## Open threads\n- refund totals wrong for partial refunds\n\n## Log 2026-01-05\n- migration 0042 merged";
		const fold = buildFold({
			firstKeptEntryId: "abc12345",
			tokensBefore: 412_000,
			digest: `\n${digest}\n\n`,
			spanFrom: "2026-01-05T09:00:12.345Z",
			spanTo: "2026-01-06T17:45:00.000Z",
		});
		expect(fold).toEqual({
			summary: `${FOLD_LEAD}\n\nFolded span: 2026-01-05 09:00 UTC to 2026-01-06 17:45 UTC.\n\n${digest}`,
			firstKeptEntryId: "abc12345",
			tokensBefore: 412_000,
			details: { omp_bots: { v: 1, digestChars: digest.length } },
		});
	});

	test("leaves out a span it was not given", () => {
		const fold = buildFold({ firstKeptEntryId: "x", tokensBefore: 1, digest: "notes" });
		expect(fold.summary).toBe(`${FOLD_LEAD}\n\nnotes`);
		expect(buildFold({ firstKeptEntryId: "x", tokensBefore: 1, digest: "notes", spanTo: "yesterday" }).summary).toContain("Folded span: until yesterday.");
	});

	test("caps a long digest at a line boundary and says how much was left out", () => {
		const lines = Array.from({ length: 400 }, (_, i) => `- log line ${String(i).padStart(3, "0")} ${"x".repeat(80)}`);
		const digest = lines.join("\n");
		const fold = buildFold({ firstKeptEntryId: "x", tokensBefore: 1, digest });
		const body = fold.summary.slice(FOLD_LEAD.length + 2);
		expect(body.length).toBeLessThanOrEqual(FOLD_DIGEST_MAX_CHARS);
		const kept = fold.details.omp_bots.digestChars;
		expect(kept).toBeGreaterThan(FOLD_DIGEST_MAX_CHARS - 300);
		expect(digest[kept]).toBe("\n");
		expect(body.startsWith(digest.slice(0, kept))).toBe(true);
		const omitted = (digest.length - kept).toLocaleString("en-US");
		expect(body.slice(kept)).toBe(`\n[… ${omitted} more characters of library notes not shown; brain_search finds them]`);
	});
});
