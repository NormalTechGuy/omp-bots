/**
 * Lean step L4 (design Delta 4): Hindsight 1.3.2 (arm C) ingests the private
 * window W, with and without consolidation, and answers recall queries
 * through the common authority setup. Run inside `hindsight-unit.sh exec`
 * (which runs inside `llm-proxy/job.py run` with the three Hindsight shim
 * listeners), so every model call is booked in the ledger.
 *
 *   bun l4.ts pilot <bank> <blockId,...> [off]    retain only these D2 blocks (cost pilot on dev blocks), settle, print
 *   bun l4.ts run <bank> <on|off> [probeId,...]   replay W into the bank (runArm), answer the listed probes (default: none)
 *
 * Step L5 uses the same `runArm` call with every probe (`privateQueries()`)
 * and arm C/C.native or A: a bank already holding W re-sends nothing (the arm
 * skips documents whose content hash is unchanged), so only recall runs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Embedder } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { CachedEmbedder } from "../datasets/pm.embedcache";
import { loadWindow, readJsonl, WINDOW_CAPS } from "../datasets/pm.window";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import { getArm } from "./arm";
import "./arm-a";
import { HindsightArm } from "./arm-c";
import { buildAuthority } from "./authority-setup";
import { llmJudge, verdictCachePath } from "./conflict";
import { exitOnStop } from "./llm";
import { Replay, TimelineIndex } from "./replay";
import { runArm } from "./run";
import type { RecallQuery, Timeline } from "./types";

const L4 = () => ensurePrivateDir(path.join(privateRoot(), "batchL", "L4"));

/** W as frozen by step L3 (P/batchL/L3/window.json). */
export function privateWindow() {
	const w = JSON.parse(fs.readFileSync(assertPrivate(path.join(privateRoot(), "batchL", "L3", "window.json")), "utf8")) as { window: { T0: string; T1: string } };
	return loadWindow(w.window);
}

/** The L3 probes as manual recall queries (production's manual budget: 12 items, 12,000 bytes). */
export function privateQueries(ids?: readonly string[]): RecallQuery[] {
	const probes = readJsonl<{ probeId: string; question: string; now: string; project: string }>(path.join(privateRoot(), "batchL", "L3", "probes.jsonl"));
	return probes.filter(p => !ids || ids.includes(p.probeId)).map(p => ({ queryId: p.probeId, text: p.question, project: p.project, now: p.now, mode: "manual", budgetBytes: 12_000, limit: 12 }));
}

/** Embedder for the overlay and conflict lookups: omp's bge-base worker behind the shared disk cache. */
export function cachedEmbedder(): Embedder {
	return new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp", initTimeoutMs: 120_000, embedTimeoutMs: 120_000 }), path.join(privateRoot(), "cache", "embed", "bge-base-omp-worker.sqlite"));
}

async function stats(url: string, bank: string): Promise<unknown> {
	const r = await fetch(`${url}/v1/default/banks/${bank}/stats`);
	return r.json();
}

async function pilot(bank: string, blocks: string[], observations: boolean): Promise<void> {
	const url = process.env.HSR_HINDSIGHT_URL;
	if (!url) throw new Error("HSR_HINDSIGHT_URL unset: run inside hindsight-unit.sh exec");
	const items = readJsonl<Timeline["items"][number]>(path.join(privateRoot(), "d2-pm", "corpus", "items.jsonl")).filter(i => blocks.includes(i.blockId));
	const timeline: Timeline = { datasetId: `pilot-${blocks.join("-")}`, items, removals: [] };
	const arm = new HindsightArm({ id: "C", url, bank, caps: WINDOW_CAPS, observations, log: m => console.error(m) });
	await arm.init();
	const runDir = ensurePrivateDir(path.join(L4(), `pilot-${bank}`));
	const replay = new Replay(new TimelineIndex(timeline), arm, { runDir, snapshotEvery: 1_000_000 });
	const t0 = Date.now();
	await replay.start();
	const end = new Date(Math.max(...items.map(i => Date.parse(i.availableAt))) + 1000).toISOString();
	await replay.advanceTo(end);
	const out = { bank, observations, blocks, items: items.length, wallMs: Date.now() - t0, arm: arm.stats, bank_stats: await stats(url, bank) };
	writePrivate(path.join(runDir, "pilot.json"), JSON.stringify(out, null, 1));
	console.log(JSON.stringify(out));
}

async function run(bank: string, observations: boolean, ids: string[]): Promise<void> {
	const url = process.env.HSR_HINDSIGHT_URL;
	if (!url) throw new Error("HSR_HINDSIGHT_URL unset: run inside hindsight-unit.sh exec");
	const w = privateWindow();
	const index = new TimelineIndex(w.timeline);
	const embedder = cachedEmbedder();
	const authority = await buildAuthority(w.timeline, index, embedder, {
		judge: llmJudge({ run: "L4", dataId: w.timeline.datasetId, data: "private" }),
		judgeId: "gpt-6-luna-low|a8-guard-v1",
		cacheFile: verdictCachePath(privateRoot(), w.timeline.datasetId),
	});
	const queries = privateQueries(ids);
	const t0 = Date.now();
	const manifest = await runArm({
		spec: getArm("C"),
		config: { bank, observations, caps: WINDOW_CAPS },
		timeline: w.timeline,
		queries,
		split: "test",
		variant: observations ? "consolidation-on" : "consolidation-off",
		authority,
		timeoutMs: 120_000,
		snapshotEvery: 1_000_000,
	});
	const out = {
		bank,
		observations,
		wallMs: Date.now() - t0,
		runId: manifest.runId,
		status: manifest.status,
		authority: "check" in authority ? authority.check?.stats : authority,
		bank_stats: await stats(url, bank),
	};
	writePrivate(path.join(L4(), `run-${bank}.json`), JSON.stringify(out, null, 1));
	console.log(JSON.stringify(out));
}

if (import.meta.main) {
	const [cmd, bank, arg, extra] = process.argv.slice(2);
	if (!bank) throw new Error("usage: l4.ts pilot <bank> <blocks> [off] | run <bank> <on|off> [probeIds]");
	await exitOnStop(async () => {
		if (cmd === "pilot") await pilot(bank, (arg ?? "").split(",").filter(Boolean), extra !== "off");
		else if (cmd === "run") await run(bank, arg !== "off", (extra ?? "").split(",").filter(Boolean));
		else throw new Error(`unknown command ${cmd}`);
	});
	process.exit(0);
}
