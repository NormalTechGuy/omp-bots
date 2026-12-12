#!/usr/bin/env bun
/**
 * Scorer for lean step L2 (l2-retrieval.ts records), design §5.1/§5.2 and S-time.
 * Gold comes only from the private sidecar (LME) and the fixtures' expected
 * outcomes (S-time); arms never read either.
 *
 *   bun research/hindsight/harness/l2-score.ts --dataset lme|stime --runs label[,label…] --out file.json [--base arm]   (paired base, default A)
 *   LME subsets: all, headline (headlineExcluded false), headline-W / headline-nonW (independent window annotation)
 *
 * LME, per mode, over R = non-abstention questions with has_answer turns:
 *   deAll (every has_answer turn rendered), deAny, srAll (every gold session slot has a rendered turn).
 * LME automatic recall over all questions (need = non-abstention; relevant = a has_answer turn, or any
 *   turn of a gold slot when the question has none): clean-outcome rate, hit rate, false recall,
 *   wrong, miss, coverage, strict precision (pooled), mean bytes. Reported for manual mode too.
 * S-time, per mode: hit (the in-window event rendered), aboveDistr (it ranks above both dated
 *   distractors of its category), distrRate (a distractor rendered above it, or rendered while it is missing).
 * Paired comparison of every arm with arm A on each binary metric: per-history differences,
 * 95 % cluster bootstrap CI (10,000 resamples, seed 20261212; cluster = history) and exact McNemar p.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { D1, SIDECAR, type SidecarRow } from "../datasets/lme.common";
import { loadFixtures } from "../fixtures/load";
import { assertPrivate, privatePath, writePrivate } from "../tools/paths";
import type { L2Record } from "./l2-retrieval";

function arg(name: string, def?: string): string {
	const i = process.argv.indexOf(`--${name}`);
	const v = i >= 0 ? process.argv[i + 1] : def;
	if (v === undefined) throw new Error(`--${name} is required`);
	return v;
}

const jsonl = <T>(file: string): T[] =>
	fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

/** One scored query: binary metrics (0/1, or null when the metric does not apply) plus numbers. */
interface Scored {
	tl: string;
	qid: string;
	type: string;
	bin: Record<string, number | null>;
	num: Record<string, number>;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Two-sided exact McNemar p from the discordant counts. */
function mcnemar(b: number, c: number): number {
	const n = b + c;
	if (n === 0) return 1;
	const k = Math.min(b, c);
	let logC = 0;
	let tail = 0;
	for (let i = 0; i <= n; i++) {
		if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
		if (i <= k) tail += Math.exp(logC - n * Math.LN2);
	}
	return Math.min(1, 2 * tail);
}

/** Paired difference (arm − A) of one binary metric with a cluster bootstrap CI. */
function paired(a: Scored[], b: Scored[], metric: string): { n: number; diff: number; ci: [number, number]; b: number; c: number; p: number } | null {
	const byQ = new Map(a.map(s => [s.qid, s]));
	const pairs: { tl: string; x: number; y: number }[] = [];
	for (const s of b) {
		const base = byQ.get(s.qid);
		const y = s.bin[metric];
		const x = base?.bin[metric];
		if (x === null || x === undefined || y === null || y === undefined) continue;
		pairs.push({ tl: s.tl, x, y });
	}
	if (!pairs.length) return null;
	const clusters = new Map<string, { d: number; n: number }>();
	for (const p of pairs) {
		const c = clusters.get(p.tl) ?? { d: 0, n: 0 };
		c.d += p.y - p.x;
		c.n++;
		clusters.set(p.tl, c);
	}
	const cl = [...clusters.values()];
	const diff = cl.reduce((s, c) => s + c.d, 0) / pairs.length;
	const rnd = mulberry32(20261212);
	const boots: number[] = [];
	for (let r = 0; r < 10_000; r++) {
		let d = 0;
		let n = 0;
		for (let i = 0; i < cl.length; i++) {
			const c = cl[Math.floor(rnd() * cl.length)] as { d: number; n: number };
			d += c.d;
			n += c.n;
		}
		boots.push(d / n);
	}
	boots.sort((x, y) => x - y);
	const bc = pairs.filter(p => p.x === 1 && p.y === 0).length;
	const cb = pairs.filter(p => p.x === 0 && p.y === 1).length;
	return { n: pairs.length, diff, ci: [boots[249] as number, boots[9749] as number], b: bc, c: cb, p: mcnemar(bc, cb) };
}

function summarise(rows: Scored[]): Record<string, { n: number; value: number }> {
	const out: Record<string, { n: number; value: number }> = {};
	const keys = new Set(rows.flatMap(r => [...Object.keys(r.bin), ...Object.keys(r.num)]));
	for (const k of keys) {
		const vs = rows.map(r => (k in r.bin ? r.bin[k] : r.num[k])).filter((v): v is number => v !== null && v !== undefined);
		if (vs.length) out[k] = { n: vs.length, value: vs.reduce((s, v) => s + v, 0) / vs.length };
	}
	return out;
}

function scoreLme(recs: L2Record[], sidecar: Map<string, SidecarRow>): Scored[] {
	return recs.map(r => {
		const s = sidecar.get(r.queryId) as SidecarRow;
		const slotOf = (ref: string) => Number(/\/s(\d{3})\//.exec(ref)?.[1] ?? -1);
		const has = new Set(s.hasAnswerItems);
		const gold = new Set(s.goldSlots);
		const refs = new Set(r.refs);
		const retrieval = !s.abstention && has.size > 0;
		const rel = (ref: string) => (has.size ? has.has(ref) : gold.has(slotOf(ref)));
		const relevant = r.refs.filter(rel).length;
		const need = !s.abstention;
		const empty = r.refs.length === 0;
		const precision = empty ? null : relevant / r.refs.length;
		return {
			tl: r.queryId,
			qid: r.queryId,
			type: s.type,
			bin: {
				deAll: retrieval ? +[...has].every(id => refs.has(id)) : null,
				deAny: retrieval ? +[...has].some(id => refs.has(id)) : null,
				srAll: retrieval ? +[...gold].every(sl => r.refs.some(ref => slotOf(ref) === sl)) : null,
				clean: +(need ? relevant > 0 && (precision ?? 0) >= 0.5 : empty),
				hit: need ? +(relevant > 0) : null,
				falseRecall: need ? null : +!empty,
				wrong: need ? +(!empty && relevant === 0) : null,
				miss: need ? +empty : null,
				coverage: +!empty,
			},
			num: { bytes: r.bytes, items: r.refs.length, relevantItems: relevant, rounds: r.rounds },
		};
	});
}

/** Window phrase kind: digits and month/day names abstracted. */
function windowKind(phrase: string): string {
	return phrase
		.replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/g, "<Month>")
		.replace(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/g, "<Day>")
		.replace(/\d+/g, "<N>");
}

function scoreStime(recs: L2Record[], split: string): Scored[] {
	const exp = new Map<string, { req: string; distr: string[]; kind: string }>();
	for (const c of loadFixtures("s-time", split as never))
		for (const fq of c.queries)
			exp.set(fq.query.queryId, {
				req: fq.expected.requiredRefs[0] as string,
				distr: (/distractors (.*)$/.exec(fq.note)?.[1] ?? "").split(", ").filter(Boolean),
				kind: windowKind(fq.expected.window?.phrase ?? "?"),
			});
	return recs.map(r => {
		const e = exp.get(r.queryId);
		if (!e) throw new Error(`no fixture for ${r.queryId}`);
		const rank = r.refs.indexOf(e.req);
		const dRanks = e.distr.map(d => r.refs.indexOf(d)).filter(i => i >= 0);
		return {
			tl: r.tl,
			qid: r.queryId,
			type: e.kind,
			bin: {
				hit: +(rank >= 0),
				aboveDistr: +(rank >= 0 && dRanks.every(d => d > rank)),
				distrRate: +dRanks.some(d => rank < 0 || d < rank),
				top1: +(rank === 0),
			},
			num: { rr: rank >= 0 ? 1 / (rank + 1) : 0, items: r.refs.length, bytes: r.bytes },
		};
	});
}

async function main(): Promise<void> {
	const dataset = arg("dataset");
	const labels = arg("runs").split(",");
	const baseArm = arg("base", "A");
	const recs: L2Record[] = [];
	const manifests: unknown[] = [];
	let split = "";
	for (const l of labels) {
		const dir = privatePath("batchL", "L2", "runs", l);
		for (const f of fs.readdirSync(dir).sort()) {
			if (f.startsWith("shard-")) recs.push(...jsonl<L2Record>(path.join(dir, f)));
			if (f.startsWith("manifest-")) {
				const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { split: string; arms: unknown; [k: string]: unknown };
				split = m.split;
				const { arms: _arms, ...rest } = m;
				manifests.push(rest);
			}
		}
	}
	const errors = recs.filter(r => r.error).length;
	const fallbacks = recs.reduce((s, r) => s + r.fallbacks, 0);
	const sidecar = dataset === "lme" ? new Map(jsonl<SidecarRow>(SIDECAR).map(s => [s.qtok, s])) : undefined;
	// W = window questions by the independent annotation (design §4.2, P/d1-lme/windows.json), Q3's set.
	const windowQ =
		dataset === "lme"
			? new Set((JSON.parse(fs.readFileSync(assertPrivate(`${D1}/windows.json`), "utf8")) as { questions: { qtok: string; window: boolean }[] }).questions.filter(q => q.window).map(q => q.qtok))
			: undefined;
	const headline = (r: L2Record) => !(sidecar?.get(r.queryId) as SidecarRow).headlineExcluded;
	const subsets: Record<string, (r: L2Record) => boolean> =
		dataset === "lme"
			? { all: () => true, headline, "headline-W": r => headline(r) && !!windowQ?.has(r.queryId), "headline-nonW": r => headline(r) && !windowQ?.has(r.queryId) }
			: { all: () => true };
	const arms = [...new Set(recs.map(r => r.arm))];
	const cells: unknown[] = [];
	const pairedOut: unknown[] = [];
	const byType: unknown[] = [];
	for (const [subset, keep] of Object.entries(subsets)) {
		for (const mode of ["manual", "auto"]) {
			const scored = new Map<string, Scored[]>();
			for (const a of arms) {
				const rs = recs.filter(r => r.arm === a && r.mode === mode && keep(r));
				scored.set(a, dataset === "lme" ? scoreLme(rs, sidecar as Map<string, SidecarRow>) : scoreStime(rs, split));
			}
			const base = scored.get(baseArm);
			for (const a of arms) {
				const rows = scored.get(a) as Scored[];
				cells.push({ subset, mode, arm: a, n: rows.length, metrics: summarise(rows) });
				const types = [...new Set(rows.map(r => r.type))].sort();
				for (const t of types) byType.push({ subset, mode, arm: a, type: t, metrics: summarise(rows.filter(r => r.type === t)) });
				if (!base || a === baseArm) continue;
				for (const m of Object.keys(rows[0]?.bin ?? {})) {
					const p = paired(base, rows, m);
					if (p) pairedOut.push({ subset, mode, arm: a, metric: m, ...p });
				}
			}
		}
	}
	const out = { dataset, split, base: baseArm, runs: labels, records: recs.length, errors, fallbacks, manifests, cells, paired: pairedOut, byType };
	writePrivate(assertPrivate(arg("out")), JSON.stringify(out, null, 1));
	console.log(JSON.stringify({ dataset, split, records: recs.length, errors, fallbacks, arms: arms.length }));
}

await main();
