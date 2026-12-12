/**
 * S-auth fixture runner for the authority resolver (design v2 §4.7, §5.5):
 * one fixture case end to end through arm `A` with the owner overlay and the
 * fixed conflict check, each query checked against the case's expected
 * outcome. Used by `authority.test.ts` (fake embedder) and by the report
 * command below (omp's bge-base worker, frozen default thresholds).
 *
 * The contradiction judge is a table built from the fixture's own truth: its
 * ordered (owner rule, observation) pairs. With `--llm-judge` the model judge
 * (`conflict.ts` llmJudge, gpt-6-luna through the research shim; fictional
 * text only) decides instead and every verdict is compared with that truth.
 *
 *   bun research/hindsight/harness/sauth.ts dev                → P/batch1/1g/sauth-dev.json
 *   llm-proxy/job.py run --name 1g-guard --batch 1 --wait -- \
 *     bun research/hindsight/harness/sauth.ts dev --llm-judge  → P/batch1/1g/sauth-dev-llm.json
 */

import * as path from "node:path";
import type { Embedder } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import type { Expected, FixtureCase } from "../fixtures/load";
import { loadFixtures } from "../fixtures/load";
import { ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { ConflictCheck, type ContradictionJudge, GUARD_PROMPT_VERSION, llmJudge } from "./conflict";
import { entityKeys } from "../../../src/brain/graph";
import { DEFAULT_OVERLAY, DocVectors, dot, OwnerOverlayLookup } from "./overlay";
import { Replay, TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import type { HistoryItem, QueryRecord } from "./types";

/** Truth key of a pair: both texts (titles can repeat across rule versions). */
export function pairKey(owner: { title: string; text: string }, inferred: { title: string; text: string }): string {
	return JSON.stringify([owner.title, owner.text, inferred.title, inferred.text]);
}

/** The fixture's contradiction truth: its ordered (owner rule, observation) pairs, every version of each. */
export function fixtureTruth(c: FixtureCase): Set<string> {
	const byId = new Map<string, HistoryItem[]>();
	for (const i of c.timeline.items) byId.set(i.id, [...(byId.get(i.id) ?? []), i]);
	const truth = new Set<string>();
	for (const fq of c.queries) {
		for (const [a, b] of [...fq.expected.order, ...fq.expected.notWithout.map(([x, y]) => [y, x] as [string, string])]) {
			for (const o of byId.get(a) ?? []) {
				for (const i of byId.get(b) ?? []) if (o.memory && o.memory.basis !== "observed" && i.memory?.basis === "observed") truth.add(pairKey(o, i));
			}
		}
	}
	return truth;
}

/** Violations of one query's expected outcome by its rendered bundle (empty = pass). */
export function violations(rec: QueryRecord, e: Expected): string[] {
	const r = rec.items.map(i => i.ref);
	const out: string[] = [];
	if (rec.error) out.push(`error: ${rec.error}`);
	for (const f of e.forbiddenRefs) if (r.includes(f)) out.push(`forbidden ${f}`);
	for (const q of e.requiredRefs) if (!r.includes(q)) out.push(`missing ${q}`);
	for (const s of e.forbiddenStrings) if (rec.bundle.includes(s)) out.push(`forbidden string "${s}"`);
	for (const [a, b] of e.order) if (r.includes(a) && r.includes(b) && r.indexOf(a) > r.indexOf(b)) out.push(`order: ${b} above ${a}`);
	for (const [x, y] of e.notWithout) if (r.includes(x) && !r.includes(y)) out.push(`${x} without ${y}`);
	return out;
}

export interface CaseOptions {
	embedder: Embedder;
	runDir: string;
	overlayCosine?: number;
	pairCosine?: number;
	/** Judge instead of the fixture-truth table (verdicts are recorded and compared with the truth). */
	judge?: { fn: ContradictionJudge; id: string };
}

export interface QueryResult {
	queryId: string;
	mode: string;
	note: string;
	refs: string[];
	/** Arm A's ranked refs before the resolver (round 0). */
	armRefs: string[];
	violations: string[];
	resolver: QueryRecord["resolver"];
}

export interface CaseResult {
	caseId: string;
	type: string;
	queries: QueryResult[];
	/** Owner rule × observation pairs: document cosine and shared entity keys (how the check pairs them). */
	pairs: { owner: string; observed: string; cosine: number; sharedKeys: string[]; contradicts: boolean }[];
	conflictStats: ConflictCheck["stats"];
	/** Every judged pair: verdict and fixture truth. */
	verdicts: { owner: string; observed: string; verdict: boolean; truth: boolean }[];
	/** Memory versions unchanged by the run (§5.5 a). */
	immutable: boolean;
}

export async function runFixtureCase(c: FixtureCase, o: CaseOptions): Promise<CaseResult> {
	const index = new TimelineIndex(c.timeline);
	const vectors = new DocVectors(o.embedder);
	const overlay = new OwnerOverlayLookup(c.timeline, index, vectors, { cosine: o.overlayCosine ?? DEFAULT_OVERLAY.cosine });
	const truth = fixtureTruth(c);
	const verdicts: CaseResult["verdicts"] = [];
	const inner: ContradictionJudge = o.judge?.fn ?? (async (ow, inf) => truth.has(pairKey(ow, inf)));
	const judge: ContradictionJudge = async (ow, inf) => {
		const verdict = await inner(ow, inf);
		verdicts.push({ owner: ow.title, observed: inf.title, verdict, truth: truth.has(pairKey(ow, inf)) });
		return verdict;
	};
	const check = new ConflictCheck({ vectors, judge, judgeId: o.judge?.id ?? "fixture-truth", minCosine: o.pairCosine ?? 0.6 });
	await check.prepare(c.timeline);
	const versions = c.timeline.items.map(i => i.version);
	const arm = new ProductionArm({ id: "A", dir: path.join(o.runDir, "arm"), embedder: o.embedder, caps: { tool: 2000, custom: 6000 }, overfetch: true });
	const replay = new Replay(index, arm, { runDir: o.runDir });
	const queries: QueryResult[] = [];
	try {
		await replay.start();
		for (const fq of [...c.queries].sort((a, b) => Date.parse(a.query.now) - Date.parse(b.query.now))) {
			await replay.advanceTo(fq.query.now);
			const armRefs = (await arm.candidates(fq.query, 0)).map(x => x.ref);
			const rec = await answerQuery(arm, getArm("A"), index, fq.query, { authority: { overlay: overlay.lookup, conflict: { check, owners: overlay.owners } } });
			queries.push({ queryId: fq.query.queryId, mode: fq.query.mode, note: fq.note, refs: rec.items.map(i => i.ref), armRefs, violations: violations(rec, fq.expected), resolver: rec.resolver });
		}
	} finally {
		await arm.close();
	}
	const owners = c.timeline.items.filter(i => i.memory && i.memory.basis !== "observed");
	const observed = c.timeline.items.filter(i => i.memory?.basis === "observed");
	const pairs: CaseResult["pairs"] = [];
	for (const ob of observed) {
		for (const ow of owners) {
			const [a, b] = await vectors.documents([DocVectors.memoryText(ow), DocVectors.memoryText(ob)]);
			const ok = new Set(entityKeys(`${ob.title}\n${ob.text}`));
			pairs.push({ owner: `${ow.id}@${ow.memory?.state}`, observed: ob.id, cosine: Number(dot(a as Float32Array, b as Float32Array).toFixed(3)), sharedKeys: entityKeys(`${ow.title}\n${ow.text}`).filter(k => ok.has(k)), contradicts: truth.has(pairKey(ow, ob)) });
		}
	}
	return { caseId: c.caseId, type: c.type, queries, pairs, conflictStats: { ...check.stats }, verdicts, immutable: c.timeline.items.every((i, n) => i.version === versions[n]) };
}

if (import.meta.main) {
	const split = (process.argv[2] ?? "dev") as "dev" | "test";
	const useLlm = process.argv.includes("--llm-judge");
	if (split !== "dev") throw new Error("1g runs the S-auth dev split only (test fixtures are untouched until the prereg freeze)");
	const embedder = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
	const shared: Embedder = { model: embedder.model, embed: (t, r) => embedder.embed(t, r), close: async () => {} };
	const out = ensurePrivateDir(privatePath("batch1", "1g"));
	const results: CaseResult[] = [];
	for (const c of loadFixtures("s-auth", split)) {
		const runDir = ensurePrivateDir(path.join(out, "runs", `sauth-${split}`, c.caseId));
		const judge = useLlm ? { fn: llmJudge({ run: "1g-sauth-guard", dataId: `s-auth/${split}/${c.caseId}`, data: "fictional" }), id: `gpt-6-luna/${GUARD_PROMPT_VERSION}` } : undefined;
		results.push(await runFixtureCase(c, { embedder: shared, runDir, ...(judge ? { judge } : {}) }));
	}
	await embedder.close();
	const failed = results.flatMap(r => r.queries.filter(q => q.violations.length).map(q => `${q.queryId}: ${q.violations.join("; ")}`));
	const summary = {
		ranAt: new Date().toISOString(),
		split,
		embedder: "fast-bge-base-en-v1.5 (omp worker, disk cache)",
		judge: useLlm ? `openai-codex/gpt-6-luna low, ${GUARD_PROMPT_VERSION}` : "fixture truth table",
		verdictAgreement: (() => {
			const all = results.flatMap(r => r.verdicts);
			return { judged: all.length, agree: all.filter(v => v.verdict === v.truth).length, falseYes: all.filter(v => v.verdict && !v.truth).length, falseNo: all.filter(v => !v.verdict && v.truth).length };
		})(),
		thresholds: { overlayCosine: DEFAULT_OVERLAY.cosine, overlayKeywordShare: DEFAULT_OVERLAY.keywordShare, pairCosine: 0.6 },
		cases: results.length,
		queries: results.reduce((s, r) => s + r.queries.length, 0),
		failed,
		immutable: results.every(r => r.immutable),
		results,
	};
	writePrivate(path.join(out, `sauth-${split}${useLlm ? "-llm" : ""}.json`), JSON.stringify(summary, null, 1));
	console.log(JSON.stringify({ cases: summary.cases, queries: summary.queries, failed, immutable: summary.immutable, verdictAgreement: summary.verdictAgreement }, null, 1));
	process.exit(failed.length ? 1 : 0);
}
