/**
 * Renderer (design v2 §3.3 step 7, §3.4, §5): resolved candidates → the
 * exact bundle text with production `excerpt`, `fitBudget` and `formatBundle`
 * (reused from src/brain/service.ts, not reimplemented), plus one
 * `RenderedItem` per item that survived the budget with its rendered key.
 *
 * Labels: inferred items carry `[inferred · unconfirmed]` and manual-mode
 * conflicts `[conflicts with owner decision <ref>]` in front of the title, so
 * the production label line stays byte-identical for owner and record items.
 */

import { excerpt, fitBudget, formatBundle, label } from "../../../src/brain/service";
import { queryTerms } from "../../../src/brain/tokenize";
import type { BundleItem, MemoryBasis, MemoryKind, MemoryState } from "../../../src/core/types";
import type { ResolvedCandidate } from "./authority";
import type { RecallQuery, RenderedItem } from "./types";

/** Production's query cut (src/extension/index.ts: `event.prompt.slice(0, 2000)`). */
export const QUERY_CHARS = 2000;
/** Production excerpt size (service.ts EXCERPT_CHARS); `A.x1600` uses 1,600. */
export const EXCERPT_CHARS = 400;

export const INFERRED_LABEL = "[inferred · unconfirmed]";

/** sha256(queryId | asOf | rendered item text | role); role = query mode. */
export function renderedKey(queryId: string, asOf: string, text: string, role: string): string {
	return new Bun.CryptoHasher("sha256").update(`${queryId}|${asOf}|${text}|${role}`).digest("hex");
}

/** Production's block text for one item (service.ts `render`). */
export function itemBlock(i: BundleItem): string {
	return `${label(i)} ${i.title}\n${i.excerpt}\nref: ${i.ref}`;
}

/** A resolved candidate as a production BundleItem (excerpt around the query terms). */
export function toBundleItem(c: ResolvedCandidate, terms: readonly string[], excerptChars = EXCERPT_CHARS, labels = true): BundleItem {
	const tags: string[] = [];
	if (labels && c.cls === "inferred") tags.push(INFERRED_LABEL);
	if (labels && c.conflictLabel) tags.push(`[${c.conflictLabel}]`);
	const item: BundleItem = {
		// Derived types (fact, observation) render their own type word in the label line.
		type: (c.type ?? "note") as BundleItem["type"],
		ref: c.ref,
		title: tags.length ? `${tags.join(" ")} ${c.label}` : c.label,
		excerpt: excerpt(c.text, terms, excerptChars),
		fresh: true,
		via: c.via as BundleItem["via"],
	};
	if (c.when) item.when = c.when;
	if (c.project) item.project = c.project;
	if (c.type === "memory" && c.memory) {
		item.memory = { kind: c.memory.kind as MemoryKind, basis: c.memory.basis as MemoryBasis, state: c.memory.state as MemoryState, scope: c.memory.scope };
	}
	if (c.stale || c.memory?.state === "unsupported") item.stale = true;
	return item;
}

export interface Rendered {
	bundle: string;
	bundleBytes: number;
	items: RenderedItem[];
	/** Items within the limit that the byte budget dropped. */
	budgetCut: number;
}

/**
 * Render like production (`labels: false` for arms without the resolver):
 * the first `q.limit` items, `fitBudget` (as
 * `ContextService.search(q, budget)` does), then `formatBundle` (which fits
 * again). Deterministic for the same input.
 */
export function renderBundle(q: RecallQuery, resolved: readonly ResolvedCandidate[], opts: { excerptChars?: number; labels?: boolean } = {}): Rendered {
	const { words, idents } = queryTerms(q.text.slice(0, QUERY_CHARS));
	const terms = [...idents, ...words];
	const head = resolved.slice(0, Math.max(1, Math.floor(q.limit)));
	const items = head.map(c => toBundleItem(c, terms, opts.excerptChars, opts.labels ?? true));
	const fitted = fitBudget(items, q.budgetBytes);
	const bundle = fitted.length ? formatBundle(fitted, q.budgetBytes) : "";
	const final = fitBudget(fitted, q.budgetBytes);
	const blocks = final.map(itemBlock);
	if (bundle && !bundle.endsWith(blocks.join("\n\n"))) throw new Error("renderer out of step with production formatBundle");
	const rendered: RenderedItem[] = final.map((i, n) => {
		const c = head[n];
		if (!c || c.ref !== i.ref) throw new Error("renderer lost item order");
		const text = blocks[n] ?? "";
		return { ref: i.ref, cls: c.cls, text, key: renderedKey(q.queryId, q.now, text, q.mode), lineage: c.lineage, via: c.via };
	});
	return { bundle, bundleBytes: Buffer.byteLength(bundle, "utf8"), items: rendered, budgetCut: head.length - final.length };
}
