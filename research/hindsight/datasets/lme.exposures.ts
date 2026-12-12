/**
 * LongMemEval questions the feasibility probe touched before the freeze
 * (review R1 blocking 3, design Delta 2 item 2, deviation D-002).
 *
 * Derived from the probe's saved outputs under P/feasibility and the
 * selection rules of its scripts (P/feasibility/scripts), not typed in:
 *   gold-scored  the question was run with its gold labels in view:
 *                reranker/embedder sanity runs (rerank_sanity.json,
 *                rerank_embed.json `.sanity[].qid`), the omp-bots baseline
 *                (baseline/result-<qid>.json) and the Hindsight probe
 *                (hindsight/run-<qid>/summary.json). Excluded from every
 *                LongMemEval test headline; reported with them for sensitivity.
 *   text-only    only its text was used, without labels: question text as a
 *                latency query (rerank_bench.py: the first 20 questions;
 *                lme_index.ts and hs_probe.py: the first 19 other questions of
 *                the probed question's type) or haystack turns as reranker
 *                latency candidates (rerank_bench.py: the first 60
 *                haystacks). Recorded, not excluded.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { assertPrivate } from "../tools/paths";
import { type LmeQuestion, P } from "./lme.common";

export type ExposureLevel = "gold-scored" | "text-only";
export interface Exposure {
	level: ExposureLevel;
	sources: string[];
}

const FEAS = `${P}/feasibility`;

function json(path: string): unknown {
	return JSON.parse(readFileSync(assertPrivate(path), "utf8"));
}

function sanityQids(file: string): string[] {
	const data = json(`${FEAS}/${file}`);
	if (!data || typeof data !== "object" || !("sanity" in data) || !Array.isArray(data.sanity)) throw new Error(`${file}: no sanity list`);
	return data.sanity.map((row: unknown) => {
		if (!row || typeof row !== "object" || !("qid" in row) || typeof row.qid !== "string") throw new Error(`${file}: row without qid`);
		return row.qid;
	});
}

function qidOf(path: string): string {
	const data = json(path);
	if (!data || typeof data !== "object" || !("qid" in data) || typeof data.qid !== "string") throw new Error(`${path}: no qid`);
	return data.qid;
}

/** Feasibility exposures by original question id (questions in source-file order). */
export function feasibilityExposures(questions: LmeQuestion[]): Map<string, Exposure> {
	const out = new Map<string, Exposure>();
	const add = (qid: string, level: ExposureLevel, source: string): void => {
		const e = out.get(qid) ?? { level, sources: [] };
		if (level === "gold-scored") e.level = level;
		if (!e.sources.includes(source)) e.sources.push(source);
		out.set(qid, e);
	};
	for (const f of ["rerank_sanity.json", "rerank_embed.json"]) for (const qid of sanityQids(f)) add(qid, "gold-scored", f);
	const probed: { qid: string; source: string }[] = [];
	for (const f of readdirSync(assertPrivate(`${FEAS}/baseline`))) {
		const m = /^result-(.+)\.json$/.exec(f);
		if (m) probed.push({ qid: qidOf(`${FEAS}/baseline/${f}`), source: `baseline/${f}` });
	}
	for (const d of readdirSync(assertPrivate(`${FEAS}/hindsight`))) {
		const summary = `${FEAS}/hindsight/${d}/summary.json`;
		if (d.startsWith("run-") && existsSync(summary)) probed.push({ qid: qidOf(summary), source: `hindsight/${d}/summary.json` });
	}
	for (const { qid, source } of probed) {
		add(qid, "gold-scored", source);
		const q = questions.find(x => x.question_id === qid);
		if (!q) throw new Error(`${source}: unknown question`);
		// lme_index.ts and hs_probe.py time 19 other questions of the same type (text only).
		for (const o of questions.filter(x => x.question_type === q.question_type && x.question_id !== qid).slice(0, 19))
			add(o.question_id, "text-only", `${source}: latency query`);
	}
	if (existsSync(`${FEAS}/rerank_cpu.json`)) {
		for (const q of questions.slice(0, 20)) add(q.question_id, "text-only", "rerank_bench.py: latency query");
		for (const q of questions.slice(0, 60)) add(q.question_id, "text-only", "rerank_bench.py: haystack turns as latency candidates");
	}
	return out;
}
