/**
 * The one way to build the common authority configuration (Delta 2 item 6)
 * for a dataset: the frozen owner overlay and the fixed conflict check, with
 * every eligible pair judged before the first recall (ingest time). Every
 * private A/B/C run passes the result to the runner; a dataset without owner
 * memories gets `{ notApplicable }` with its reason.
 */

import type { Embedder } from "../../../src/core/types";
import type { AuthoritySetup } from "./authority";
import { ConflictCheck, type ContradictionJudge } from "./conflict";
import { DocVectors, type OverlayParams, OwnerOverlayLookup } from "./overlay";
import type { TimelineIndex } from "./replay";
import type { Timeline } from "./types";

export interface AuthorityParams {
	/** Overlay thresholds (frozen on dev, Appendix B). */
	overlay?: Partial<OverlayParams>;
	/** Conflict pair cosine (default 0.6). */
	pairCosine?: number;
	judge: ContradictionJudge;
	/** Model and prompt version of the judge (cache identity). */
	judgeId: string;
	/** Verdict cache (JSONL under P). */
	cacheFile?: string;
	/** Judge only pairs current together inside this window (a dev slice). */
	window?: { from?: string; to?: string };
}

export async function buildAuthority(timeline: Timeline, index: TimelineIndex, embedder: Embedder, p: AuthorityParams): Promise<AuthoritySetup & { check?: ConflictCheck; lookup?: OwnerOverlayLookup }> {
	if (!timeline.items.some(i => i.memory)) return { notApplicable: `dataset ${timeline.datasetId} has no memory notes (no owner rule to put first or to protect)` };
	const vectors = new DocVectors(embedder);
	const lookup = new OwnerOverlayLookup(timeline, index, vectors, p.overlay ?? {});
	const check = new ConflictCheck({ vectors, judge: p.judge, judgeId: p.judgeId, ...(p.pairCosine !== undefined ? { minCosine: p.pairCosine } : {}), ...(p.cacheFile ? { cacheFile: p.cacheFile } : {}) });
	await check.prepare(timeline, { canonical: id => index.canonical(id) ?? id, ...(p.window ? { window: p.window } : {}) });
	return { overlay: lookup.lookup, conflict: { check, owners: lookup.owners }, check, lookup };
}
