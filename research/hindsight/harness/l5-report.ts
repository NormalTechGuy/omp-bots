/**
 * Lean step L5 scorer: retrieval presence and isolation (no model), answer accuracy per arm and category from the
 * Haiku grades, paired comparisons against A, recall latency, and tokens per arm from the ledger.
 *
 *   bun l5-report.ts   → P/batchL/L5/cells.json (+ tables on stdout)
 *
 * Retrieval presence (private, non-abstaining probes): a gold source is present when a bundle item's lineage holds
 * it or one of its physical copies (canonical key). Isolation: bundle items whose lineage includes an item of another
 * project (unprojected library notes are shared by every project and do not count).
 * Answer score: correct 1, partial 0.5, wrong 0; accuracy = share correct (partial reported apart). Paired comparison
 * vs A per item: better / worse / tie on that score, two-sided exact sign test over the discordant items.
 * n is small (38 private probes, 60 LongMemEval questions): every comparison is descriptive.
 */

import * as path from "node:path";
import type { SidecarRow } from "../datasets/lme.common";
import { readJsonl } from "../datasets/pm.window";
import { privatePath, writePrivate } from "../tools/paths";
import { privateWindow } from "./l4";
import { lmeSample } from "./l5";
import { TimelineIndex } from "./replay";

interface Bundle {
	dataset: string;
	arm: string;
	queryId: string;
	mode: string;
	project: string;
	bytes: number;
	items: { ref: string; cls: string; sources: string[] }[];
	candidatesMs: number;
	error?: string;
}
interface Probe {
	probeId: string;
	category: string;
	expect: string;
	project: string;
	goldSources: string[];
	forbiddenSources?: string[];
}
interface Grade {
	dataset: string;
	arm: string;
	queryId: string;
	verdict: "correct" | "partial" | "wrong";
}

const L5 = privatePath("batchL", "L5");
const score = (v: string | undefined) => (v === "correct" ? 1 : v === "partial" ? 0.5 : 0);
const pct = (a: number, n: number) => (n ? Math.round((1000 * a) / n) / 10 : null);

function signTest(better: number, worse: number): number {
	const n = better + worse;
	if (n === 0) return 1;
	const k = Math.min(better, worse);
	let p = 0;
	let c = 1;
	for (let i = 0; i <= k; i++) {
		p += c;
		c = (c * (n - i)) / (i + 1);
	}
	return Math.min(1, (2 * p) / 2 ** n);
}

function quantile(xs: number[], q: number): number | null {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))] as number;
}

function main(): void {
	const bundles = [...readJsonl<Bundle>(path.join(L5, "bundles-private.jsonl")), ...readJsonl<Bundle>(path.join(L5, "bundles-lme.jsonl"))];
	const grades = readJsonl<Grade>(path.join(L5, "grades.jsonl"));
	const probes = readJsonl<Probe>(privatePath("batchL", "L3", "probes.jsonl"));
	const w = privateWindow();
	const index = new TimelineIndex(w.timeline);
	const byId = new Map(w.timeline.items.map(i => [i.id, i]));
	const canon = (id: string) => index.canonical(id) ?? id;
	const cells: Record<string, unknown> = {};

	// Retrieval presence and isolation, private.
	const privArms = [...new Set(bundles.filter(b => b.dataset === "private").map(b => b.arm))];
	const retrieval: Record<string, unknown> = {};
	for (const arm of privArms) {
		for (const mode of ["manual", "auto"]) {
			let any = 0;
			let all = 0;
			let n = 0;
			let leakItems = 0;
			let leakItemsIso = 0;
			let forbidden = 0;
			let items = 0;
			let errors = 0;
			const ms: number[] = [];
			for (const p of probes) {
				const b = bundles.find(x => x.dataset === "private" && x.arm === arm && x.mode === mode && x.queryId === p.probeId);
				if (!b) continue;
				if (b.error) errors++;
				ms.push(b.candidatesMs);
				items += b.items.length;
				const srcs = new Set(b.items.flatMap(i => i.sources.map(canon)));
				if (p.goldSources.length) {
					n++;
					const hit = p.goldSources.map(g => srcs.has(canon(g)));
					if (hit.some(Boolean)) any++;
					if (hit.every(Boolean)) all++;
				}
				for (const it of b.items) {
					const other = it.sources.some(s => {
						const proj = byId.get(s)?.project ?? "";
						return proj !== "" && proj !== p.project;
					});
					if (other) {
						leakItems++;
						if (p.category === "isolation") leakItemsIso++;
					}
				}
				if (p.forbiddenSources?.some(f => srcs.has(canon(f)))) forbidden++;
			}
			retrieval[`${arm}|${mode}`] = {
				answerable: n,
				anyGold: any,
				anyGoldPct: pct(any, n),
				allGold: all,
				allGoldPct: pct(all, n),
				itemsMean: Math.round((10 * items) / probes.length) / 10,
				otherProjectItems: leakItems,
				otherProjectItemsOnIsolationProbes: leakItemsIso,
				isolationProbesWithForbiddenSource: forbidden,
				recallErrors: errors,
				candidatesMsP50: quantile(ms, 0.5),
				candidatesMsP95: quantile(ms, 0.95),
			};
		}
	}
	cells.retrievalPrivate = retrieval;

	// Accuracy, private.
	const g = (dataset: string, arm: string, id: string) => grades.find(x => x.dataset === dataset && x.arm === arm && x.queryId === id)?.verdict;
	const categories = [...new Set(probes.map(p => p.category))];
	const accPriv: Record<string, unknown> = {};
	for (const arm of privArms) {
		const row: Record<string, unknown> = {};
		for (const cat of ["all", ...categories]) {
			const ps = probes.filter(p => cat === "all" || p.category === cat);
			const vs = ps.map(p => g("private", arm, p.probeId));
			row[cat] = { n: ps.length, graded: vs.filter(Boolean).length, correct: vs.filter(v => v === "correct").length, partial: vs.filter(v => v === "partial").length, wrong: vs.filter(v => v === "wrong").length, correctPct: pct(vs.filter(v => v === "correct").length, ps.length), scorePct: pct(vs.reduce((s, v) => s + score(v), 0), ps.length) };
		}
		if (arm !== "A") {
			let better = 0;
			let worse = 0;
			for (const p of probes) {
				const d = score(g("private", arm, p.probeId)) - score(g("private", "A", p.probeId));
				if (d > 0) better++;
				else if (d < 0) worse++;
			}
			row.vsA = { better, worse, ties: probes.length - better - worse, signTestP: Math.round(signTest(better, worse) * 1000) / 1000 };
		}
		accPriv[arm] = row;
	}
	cells.accuracyPrivate = accPriv;

	// Accuracy, LongMemEval.
	const sample = lmeSample();
	const lmeArms = [...new Set(bundles.filter(b => b.dataset === "lme").map(b => b.arm))];
	const types = [...new Set(sample.map(s => (s.side as SidecarRow).type))];
	const accLme: Record<string, unknown> = {};
	for (const arm of lmeArms) {
		const row: Record<string, unknown> = {};
		for (const t of ["all", "abstention", ...types]) {
			const qs = sample.filter(s => t === "all" || (t === "abstention" ? s.side.abstention : s.side.type === t && !s.side.abstention));
			const vs = qs.map(s => g("lme", arm, s.tok));
			row[t] = { n: qs.length, graded: vs.filter(Boolean).length, correct: vs.filter(v => v === "correct").length, correctPct: pct(vs.filter(v => v === "correct").length, qs.length) };
		}
		if (arm !== "A") {
			let better = 0;
			let worse = 0;
			for (const s of sample) {
				const d = score(g("lme", arm, s.tok)) - score(g("lme", "A", s.tok));
				if (d > 0) better++;
				else if (d < 0) worse++;
			}
			row.vsA = { better, worse, ties: sample.length - better - worse, signTestP: Math.round(signTest(better, worse) * 1000) / 1000 };
		}
		accLme[arm] = row;
	}
	cells.accuracyLme = accLme;
	cells.lmeSample = { n: sample.length, rule: "first 60 headline (headlineExcluded false) questions of P/d1-lme/qa-list.json in list order", types: Object.fromEntries(["abstention", ...types].map(t => [t, sample.filter(s => (t === "abstention" ? s.side.abstention : s.side.type === t && !s.side.abstention)).length])) };

	writePrivate(path.join(L5, "cells.json"), JSON.stringify(cells, null, 1));
	console.log(JSON.stringify(cells, null, 1));
}

if (import.meta.main) main();
