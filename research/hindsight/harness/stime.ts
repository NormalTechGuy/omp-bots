#!/usr/bin/env bun
/**
 * S-time functional run (design v2 §4.7, package 2b): every S-time case of one
 * split end to end through arm `A` and arm `B.temp` (resolver on, paired caps,
 * renderer), manual and automatic mode, with omp's bge-base worker (vectors
 * disk-cached under P). Per window probe: is the in-window event rendered, its
 * rank in the bundle, and whether it ranks above both dated distractors of the
 * same category (outside the window). Also the parser's window against the
 * fixture's window.
 *
 * A functional check with fixed expected outcomes, not a parameter search:
 * B.temp runs one configuration fixed before the run (`--temporal` JSON;
 * default Hindsight's own values: T-arm minCos 0.1, T-prox, T-rec linear 365 d).
 *
 *   bun research/hindsight/harness/stime.ts dev [--temporal '{"arm":true,"minCos":0.1,"prox":true,"recency":"linear-365d"}']
 *     → P/batch2/2b/stime-<split>.json
 *   … --c7   B.temp scores with C7-shuffled times (ShuffledTimeArm, seed 20261212; shown dates true; A unchanged)
 *     → P/batch2/2b/stime-<split>-c7.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseWindow } from "../../../src/brain/temporal";
import type { Embedder, TemporalExperiment } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import { loadFixtures, type Split } from "../fixtures/load";
import { ensurePrivateDir, privatePath, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { Replay, TimelineIndex } from "./replay";
import { ShuffledTimeArm, shufflePermutation } from "./c7-shuffle";
import { answerQuery } from "./run";
import type { RecallMode, RecallQuery } from "./types";

const CAPS = { tool: 2000, custom: 6000 };
/** S-time timelines hold owner session messages only (checked below): no owner memory for the overlay, no inferred item for the conflict check. */
const AUTHORITY = { notApplicable: "S-time timelines hold only owner session messages: no owner memory notes for the overlay and no inferred items for the conflict check" };

interface ProbeResult {
	queryId: string;
	mode: RecallMode;
	arm: string;
	rendered: boolean;
	rank: number | null;
	aboveDistractors: boolean;
	items: number;
}

async function main(): Promise<void> {
	const split = (process.argv[2] ?? "dev") as Split;
	// Design Delta 2: pre-freeze checks use dev fixtures only.
	if (split !== "dev" && !fs.existsSync(privatePath("prereg", "SHA256"))) throw new Error(`stime: split ${split} only after the prereg freeze (P/prereg/SHA256)`);
	const ti = process.argv.indexOf("--temporal");
	const temporal: TemporalExperiment = ti >= 0 ? JSON.parse(process.argv[ti + 1] as string) : { arm: true, minCos: 0.1, prox: true, recency: "linear-365d" };
	const inner = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
	const emb: Embedder = { model: inner.model, embed: (t, r) => inner.embed(t, r), close: async () => {} };
	const c7 = process.argv.includes("--c7");
	const tag = `stime-${split}${c7 ? "-c7" : ""}`;
	// A fresh run directory: arms must start from empty indexes.
	fs.rmSync(privatePath("batch2", "2b", `${tag}-run`), { recursive: true, force: true });
	const root = ensurePrivateDir(privatePath("batch2", "2b", `${tag}-run`));
	const cases = loadFixtures("s-time", split);
	const results: ProbeResult[] = [];
	const parser: { queryId: string; expected: [string, string]; parsed: [string, string] | null }[] = [];
	const arms = [
		{ id: "A", make: (dir: string) => new ProductionArm({ id: "A", dir, embedder: emb, caps: CAPS, overfetch: true }) },
		{ id: "B.temp", make: (dir: string) => new ProductionArm({ id: "B.temp", dir, embedder: emb, caps: CAPS, overfetch: true, experiments: { temporal } }) },
	];
	for (const c of cases) {
		if (c.timeline.items.some(i => i.kind !== "owner" || i.memory)) throw new Error(`stime: ${c.caseId} holds items other than owner messages; the authority setup must apply`);
		for (const fq of c.queries) {
			const w = parseWindow(fq.query.text, fq.query.now);
			parser.push({ queryId: fq.query.queryId, expected: [fq.expected.window!.start, fq.expected.window!.end], parsed: w ? [w.start, w.end] : null });
		}
		for (const a of arms) {
			const index = new TimelineIndex(c.timeline);
			const dir = ensurePrivateDir(path.join(root, c.caseId, a.id));
			const inner = a.make(path.join(dir, "arm"));
			const arm = c7 && a.id === "B.temp" ? new ShuffledTimeArm(inner, c.timeline.items, shufflePermutation(c.timeline.items, "20261212"), "20261212") : inner;
			const replay = new Replay(index, arm, { runDir: dir });
			await replay.start();
			const spec = getArm(a.id);
			for (const fq of [...c.queries].sort((x, y) => Date.parse(x.query.now) - Date.parse(y.query.now))) {
				await replay.advanceTo(fq.query.now);
				const distractors = (/distractors (.*)$/.exec(fq.note)?.[1] ?? "").split(", ").filter(Boolean);
				for (const mode of ["manual", "auto"] as RecallMode[]) {
					const q: RecallQuery = { ...fq.query, mode, budgetBytes: mode === "auto" ? 2400 : 12_000, limit: mode === "auto" ? 8 : 12, queryId: `${fq.query.queryId}:${mode}` };
					const rec = await answerQuery(arm, spec, index, q, { authority: AUTHORITY });
					if (rec.error) throw new Error(`${q.queryId} ${a.id}: ${rec.error}`);
					const refs = rec.items.map(i => i.ref);
					const req = fq.expected.requiredRefs[0] as string;
					const rank = refs.indexOf(req);
					const above = rank >= 0 && distractors.every(d => !refs.includes(d) || refs.indexOf(d) > rank);
					results.push({ queryId: q.queryId, mode, arm: a.id, rendered: rank >= 0, rank: rank >= 0 ? rank + 1 : null, aboveDistractors: above, items: refs.length });
				}
			}
			await arm.close();
		}
	}
	const summary: Record<string, unknown> = {};
	for (const a of arms) {
		for (const mode of ["manual", "auto"] as RecallMode[]) {
			const rs = results.filter(r => r.arm === a.id && r.mode === mode);
			summary[`${a.id}/${mode}`] = {
				n: rs.length,
				rendered: rs.filter(r => r.rendered).length,
				aboveDistractors: rs.filter(r => r.aboveDistractors).length,
				top1: rs.filter(r => r.rank === 1).length,
				mrr: Number((rs.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / rs.length).toFixed(4)),
				meanItems: Number((rs.reduce((s, r) => s + r.items, 0) / rs.length).toFixed(2)),
			};
		}
	}
	const exact = parser.filter(p => p.parsed && p.parsed[0] === p.expected[0] && p.parsed[1] === p.expected[1]).length;
	const out = { split, c7, temporal, embedder: emb.model, cache: { hits: inner.hits, misses: inner.misses }, parser: { n: parser.length, exact }, summary, results, parserDetail: parser };
	writePrivate(privatePath("batch2", "2b", `${tag}.json`), JSON.stringify(out, null, 1));
	console.log(JSON.stringify({ parser: out.parser, summary }, null, 1));
	await inner.close();
}

await main();
