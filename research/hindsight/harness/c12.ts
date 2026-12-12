/**
 * C12 flags-off check (design v2 §6): the research branch without experiments
 * behaves as omp-bots 6216bae. Judged by behaviour (batch-2 experiment code
 * changes src/ behind BrainExperiments flags, so a source diff alone cannot
 * show identity):
 *
 *   1. Source: the `src/` and `tests/` diff since 6216bae is listed as
 *      information only (files, added/removed lines).
 *   2. Unit tests: `bun test tests/unit` here and in a checkout of 6216bae
 *      (`ovnfs new --rev 6216bae`, path given as argument): every base test
 *      must have the same outcome here; tests that exist only on the research
 *      branch are listed and must not fail (skips allowed).
 *   3. Search path with no BrainExperiments: arm `A.prod` replays the frozen
 *      D2 timeline twice in step, once on this checkout's BrainIndex and once
 *      on 6216bae's (imported from the base checkout), and at C11's six as-of
 *      times answers every D2 auto query in auto and manual mode with C11's
 *      exclusions. The raw index results (ids, scores, via, in order, limit +
 *      4) and the rendered bundles must be identical.
 *   4. C11: the research replay's bundles against C11's harness index
 *      (`datasets/pm.c11.ts`, shown byte-identical to production's
 *      ContextService on the frozen files by package 1d). A bundle either is
 *      byte-identical or, when it holds the same items with the same multiset
 *      of fused scores in another order, counts as a history-order swap
 *      (keyword-ranked units whose bm25 values differ by the drift that index
 *      history causes: the replay indexes block by block, as production does
 *      live; C11 builds each as-of in one pass). Package 1d's own C11 result
 *      is reported beside it. Local only: cached bge-base vectors, no model
 *      call.
 *
 *   bun research/hindsight/harness/c12.ts <6216bae checkout>   → P/batch1/1g/c12.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex } from "../../../src/brain/index";
import { formatBundle } from "../../../src/brain/service";
import type { Embedder, SearchQuery } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { HarnessIndex } from "../datasets/pm.c11";
import type { AutoQuery, D2Item } from "../datasets/pm.corpus";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import { loadSources } from "../datasets/pm.freeze";
import { assertPrivate, ensurePrivateDir, privatePath, repoRoot, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import { ProductionArm } from "./arm-a";
import { Replay, TimelineIndex } from "./replay";
import { answerQuery } from "./run";
import type { RecallQuery, Removal, Timeline } from "./types";

const BASE = "6216bae";

function sh(cmd: string[], cwd: string): { code: number; out: string } {
	const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
	return { code: p.exitCode ?? -1, out: `${p.stdout.toString()}${p.stderr.toString()}` };
}

/** Part 1 (information only): the src/ and tests/ diff since the base, per file (worktree, uncommitted edits included). */
export function sourceDiff(root: string): { files: { file: string; added: number; removed: number }[] } {
	const files = sh(["git", "diff", "--numstat", BASE, "--", "src", "tests"], root)
		.out.split("\n")
		.filter(Boolean)
		.map(l => {
			const [a, r, file] = l.split("\t");
			return { file: file ?? "", added: Number(a), removed: Number(r) };
		});
	const untracked = sh(["git", "ls-files", "--others", "--exclude-standard", "--", "src", "tests"], root).out.split("\n").filter(Boolean);
	for (const f of untracked) files.push({ file: `${f} (untracked)`, added: fs.readFileSync(path.join(root, f), "utf8").split("\n").length, removed: 0 });
	return { files };
}

/** Part 2: per-test outcomes of `bun test tests/unit`. */
export function unitOutcomes(root: string, junit: string): { code: number; pass: number; fail: number; outcomes: Record<string, string> } {
	fs.rmSync(junit, { force: true });
	const r = sh(["bun", "test", "tests/unit", "--reporter=junit", `--reporter-outfile=${junit}`], root);
	const outcomes: Record<string, string> = {};
	const xml = fs.readFileSync(assertPrivate(junit), "utf8");
	// <testcase name=".." classname=".." ...> (/> | > <failure|skipped ... </testcase>)
	for (const m of xml.matchAll(/<testcase name="([^"]*)" classname="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) {
		const body = m[4] ?? "";
		outcomes[`${m[2]} > ${m[1]}`] = /<failure/.test(body) ? "fail" : /<skipped/.test(body) ? "skip" : "pass";
	}
	const count = (k: string) => Object.values(outcomes).filter(v => v === k).length;
	return { code: r.code, pass: count("pass"), fail: count("fail"), outcomes };
}

function keepOpen(e: Embedder): Embedder {
	return { model: e.model, embed: (t, r) => e.embed(t, r), close: async () => {} };
}

type IndexClass = NonNullable<ConstructorParameters<typeof ProductionArm>[0]["indexClass"]>;

/** Parts 3 and 4: A.prod on this checkout's and on 6216bae's BrainIndex, and against the C11 harness index, at C11's as-of times. */
async function armVsC11(out: string, BaseIndex: IndexClass) {
	const D2 = privatePath("d2-pm");
	const corpus = path.join(D2, "corpus");
	const read = <T>(f: string): T => JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, f)), "utf8")) as T;
	const items = fs
		.readFileSync(assertPrivate(path.join(corpus, "items.jsonl")), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D2Item);
	const removals = read<Removal[]>("removals.json");
	const queries = read<AutoQuery[]>("auto-queries.json");
	const sessions = read<{ role: string; sessionId: string }[]>("sessions.json");
	const c11 = JSON.parse(fs.readFileSync(assertPrivate(path.join(D2, "c11", "c11-c13.json")), "utf8")) as {
		results: { asOf: string; asking: string; excludeSessionSince: string | null }[];
	};
	const sessionOf = Object.fromEntries(sessions.map(s => [s.role, s.sessionId]));
	const PROJECT = loadSources().currentProject;
	const work = path.join(out, "c12-arm");
	fs.rmSync(work, { recursive: true, force: true });
	ensurePrivateDir(work);
	const embedder = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), privatePath("cache", "embed", "bge-base-omp-worker.sqlite"));
	const timeline: Timeline = { datasetId: "d2-pm", items, removals };
	const index = new TimelineIndex(timeline);
	const arm = new ProductionArm({ id: "A.prod", dir: path.join(work, "arm"), embedder: keepOpen(embedder), overfetch: false });
	const replay = new Replay(index, arm, { runDir: work, snapshotEvery: 1_000_000 });
	const baseWork = ensurePrivateDir(path.join(work, "base"));
	const baseArm = new ProductionArm({ id: "A.prod", dir: path.join(baseWork, "arm"), embedder: keepOpen(embedder), overfetch: false, indexClass: BaseIndex });
	const baseReplay = new Replay(index, baseArm, { runDir: baseWork, snapshotEvery: 1_000_000 });
	const vsBase = { comparisons: 0, identical: 0, differ: 0, diffs: [] as unknown[] };
	const harness = new HarnessIndex(new BrainIndex({ dbPath: path.join(work, "harness.sqlite"), embedder: keepOpen(embedder), queryEmbedMs: 600_000 }), items, removals);
	const spec = getArm("A.prod");
	const rows: Record<string, unknown>[] = [];
	let identical = 0;
	let differ = 0;
	let historyOrder = 0;
	const diffs: unknown[] = [];
	try {
		await replay.start();
		await baseReplay.start();
		for (const r of c11.results) {
			await replay.advanceTo(r.asOf);
			await baseReplay.advanceTo(r.asOf);
			await harness.advance(r.asOf);
			let same = 0;
			let diff = 0;
			for (const q of queries) {
				for (const mode of ["auto", "manual"] as const) {
					const limit = mode === "auto" ? 8 : 12;
					const budget = mode === "auto" ? 2400 : 12_000;
					const text = q.text.slice(0, 2000);
					const rq: RecallQuery = { queryId: `${q.queryId}:${mode}`, text, project: PROJECT, now: r.asOf, mode, budgetBytes: budget, limit };
					const sq: SearchQuery = { text, project: PROJECT, limit };
					if (mode === "auto") {
						rq.exclude = { sessionId: sessionOf[r.asking] ?? "" };
						sq.auto = true;
						sq.excludeSessionId = sessionOf[r.asking] ?? "";
						if (r.excludeSessionSince) {
							rq.exclude.since = r.excludeSessionSince;
							sq.excludeSessionSince = r.excludeSessionSince;
						}
					}
					const rec = await answerQuery(arm, spec, index, rq, { timeoutMs: 600_000 });
					// Part 3: research vs 6216bae, raw index results and bundles.
					const baseRec = await answerQuery(baseArm, spec, index, rq, { timeoutMs: 600_000 });
					const raw = async (x: ProductionArm) => JSON.stringify((await x.candidates(rq, 0)).map(c => [c.ref, c.score, c.via]));
					const [rawR, rawB] = [await raw(arm), await raw(baseArm)];
					vsBase.comparisons++;
					if (rawR === rawB && rec.bundle === baseRec.bundle && !rec.error && !baseRec.error) vsBase.identical++;
					else {
						vsBase.differ++;
						if (vsBase.diffs.length < 20) vsBase.diffs.push({ asOf: r.asOf, q: rq.queryId, rawResearch: rawR.slice(0, 2000), rawBase: rawB.slice(0, 2000), bundleSame: rec.bundle === baseRec.bundle });
					}
					const hItems = await harness.search(sq);
					const want = formatBundle(hItems, budget);
					if (rec.bundle === want && !rec.error) same++;
					else {
						diff++;
						// Same items and the same multiset of fused scores, only assigned in another order: a rank swap
						// among keyword-ranked units whose bm25 values are within the drift that index history (rowids,
						// FTS5 statistics after replaced rows) causes; production's own live index has such a history.
						const armScore = new Map((await arm.candidates(rq, 0)).map(c => [c.ref, c.score]));
						const hScore = new Map((await harness.index.search({ ...sq, limit: limit + 4 })).map(h => [h.unit.id, h.score]));
						const a = rec.items.map(i => i.ref);
						const h = hItems.slice(0, limit).map(i => i.ref);
						const sameSet = a.length === h.length && a.every(x => h.includes(x));
						const sorted = (m: Map<string, number>) => a.map(x => m.get(x) ?? Number.NaN).sort((p, q) => p - q).join(",");
						const history = sameSet && !rec.error && sorted(armScore) === sorted(hScore);
						if (history) historyOrder++;
						const swapped = sameSet ? a.flatMap((x, i) => a.slice(i + 1).filter(y => h.indexOf(y) < h.indexOf(x)).map(y => [x, y, armScore.get(x), armScore.get(y), hScore.get(x), hScore.get(y)])) : [];
						if (diffs.length < 20) diffs.push({ asOf: r.asOf, q: rq.queryId, error: rec.error ?? null, historyOrder: history, swapped, arm: a, harness: h, ...(diffs.length < 3 ? { armBundle: rec.bundle, harnessBundle: want } : {}) });
					}
				}
			}
			identical += same;
			differ += diff;
			rows.push({ asOf: r.asOf, asking: r.asking, excludeSessionSince: r.excludeSessionSince, identical: same, differ: diff });
			console.log(`${r.asOf}: identical ${same}, differ ${diff}`);
		}
	} finally {
		await arm.close();
		await baseArm.close();
		harness.index.close();
		await embedder.close();
	}
	return { vsBase, vsC11: { comparisons: identical + differ, identical, differ, historyOrder, rows, diffs }, embedCache: { hits: embedder.hits, misses: embedder.misses } };
}

if (import.meta.main) {
	const base = process.argv[2];
	if (!base || !fs.existsSync(path.join(base, "src"))) throw new Error("usage: bun research/hindsight/harness/c12.ts <checkout of 6216bae>");
	const head = sh(["git", "rev-parse", "HEAD"], base).out.trim();
	if (!head.startsWith(BASE)) throw new Error(`base checkout is at ${head}, not ${BASE}`);
	const root = repoRoot();
	// HSR_C12_OUT: another package's output directory under P (default package 1g's).
	const out = ensurePrivateDir(process.env.HSR_C12_OUT ? assertPrivate(process.env.HSR_C12_OUT) : privatePath("batch1", "1g"));
	const source = sourceDiff(root);
	const research = unitOutcomes(root, path.join(out, "c12-junit-research.xml"));
	const baseline = unitOutcomes(base, path.join(out, "c12-junit-base.xml"));
	const baseNames = Object.keys(baseline.outcomes).sort();
	const unitDiffs = baseNames.filter(n => research.outcomes[n] !== baseline.outcomes[n]).map(n => ({ test: n, research: research.outcomes[n] ?? null, base: baseline.outcomes[n] ?? null }));
	const researchOnly = Object.keys(research.outcomes)
		.filter(n => !(n in baseline.outcomes))
		.sort()
		.map(n => ({ test: n, outcome: research.outcomes[n] }));
	const unitOk = baseNames.length > 0 && unitDiffs.length === 0 && researchOnly.every(t => t.outcome !== "fail") && research.code === 0 && baseline.code === 0;
	console.log(`unit: research ${research.pass} pass / ${research.fail} fail, base ${baseline.pass} / ${baseline.fail}, base tests differing ${unitDiffs.length}, research-only ${researchOnly.length}`);
	const { BrainIndex: BaseIndex } = (await import(path.join(base, "src", "brain", "index.ts"))) as { BrainIndex: IndexClass };
	const c11Report = JSON.parse(fs.readFileSync(assertPrivate(privatePath("d2-pm", "c11", "c11-c13.json")), "utf8")) as { ranAt: string; c11: { comparisons: number; differ: number } };
	const c11Result = { ranAt: c11Report.ranAt, ...c11Report.c11, source: "P/d2-pm/c11/c11-c13.json (datasets/pm.c11.ts, package 1d)" };
	const arm = await armVsC11(out, BaseIndex);
	const report = {
		ranAt: new Date().toISOString(),
		researchHead: sh(["git", "rev-parse", "HEAD"], root).out.trim(),
		base: head,
		source,
		unit: { research: { code: research.code, pass: research.pass, fail: research.fail, tests: Object.keys(research.outcomes).length }, base: { code: baseline.code, pass: baseline.pass, fail: baseline.fail, tests: baseNames.length }, differing: unitDiffs, researchOnly, ok: unitOk },
		searchVsBase: arm.vsBase,
		armVsC11: arm.vsC11,
		embedCache: arm.embedCache,
		c11Package1d: c11Result,
		// C12 by behaviour: unit tests, the flags-off search path vs 6216bae, and the replay vs C11.
		identical: unitOk && arm.vsBase.comparisons > 0 && arm.vsBase.differ === 0 && arm.vsC11.differ === arm.vsC11.historyOrder,
	};
	writePrivate(path.join(out, "c12.json"), JSON.stringify(report, null, 1));
	const { rows: _rows, diffs: _diffs, ...vsC11 } = arm.vsC11;
	console.log(JSON.stringify({ identical: report.identical, source: source.files.map(f => f.file), unit: { ...report.unit, differing: unitDiffs.length, researchOnly: researchOnly.length }, searchVsBase: { comparisons: arm.vsBase.comparisons, differ: arm.vsBase.differ }, vsC11, c11Package1d: c11Result }, null, 1));
	process.exit(report.identical ? 0 : 1);
}
