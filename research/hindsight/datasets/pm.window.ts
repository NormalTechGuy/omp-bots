/**
 * The private window W for the lean plan's steps L3-L5 (design Delta 4): a
 * contiguous slice [T0, T1) of the frozen D2 PM history plus the library/doc
 * carry-in, as one `Timeline` every private arm (A, A+best, C) replays.
 *
 * - Session blocks: D2 blocks whose availability lies in [T0, T1). A block
 *   straddling T0 is in whole (same rule as `pm.clusters.ts --window`); T1 is
 *   chosen at a block boundary, so no block straddles it.
 * - Carry-in: every library/doc version current just before T0 (with its own
 *   original availability, so the replay delivers it first), as in
 *   `pm.clusters.ts --window`. Library/doc versions and removals inside
 *   [T0, T1) follow at their own times.
 * - D3 worker transcripts are not in W (deviation D-005): production indexes
 *   the PM profile's sessions only (worker transcripts run in checkouts
 *   production does not map), and their capped size (≈ 26M characters after
 *   the test split) is far beyond the lean budget. Worker results reach the
 *   PM history as custom messages, which are in W.
 * - Every item keeps its frozen cluster (`episodeId`) and split (D-004);
 *   probes may cite only items whose cluster is in the test split.
 *
 *   bun research/hindsight/datasets/pm.window.ts <T0> <T1>   → P/batchL/L3/window.json (counts, sizes)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { HistoryItem, Removal, Timeline } from "../harness/types";
import { assertPrivate, privateRoot, writePrivate } from "../tools/paths";
import type { D2Item } from "./pm.corpus";

/** Paired caps for every private arm on W (1d's proposed caps, Measured grid in batch1/1d/REPORT.md). */
export const WINDOW_CAPS = { tool: 2000, custom: 6000 } as const;

export interface WindowSpec {
	T0: string;
	T1: string;
}

export interface PrivateWindow {
	spec: WindowSpec;
	timeline: Timeline;
	/** D2 session block ids in W, in availability order. */
	blocks: string[];
	/** Library/doc item ids carried in (current before T0). */
	carryIn: string[];
	/** cluster → split, for every cluster (frozen in clusters.json). */
	splitOf: Map<string, "dev" | "test">;
	/** session block id → its primary cluster. */
	blockCluster: Map<string, string>;
}

const ms = (s: string) => Date.parse(s);

export function readJsonl<T>(file: string): T[] {
	return fs
		.readFileSync(assertPrivate(file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);
}

/** Item text after the paired caps (what every private arm indexes or retains). */
export function cappedText(item: HistoryItem): string {
	const cap = (item as D2Item).cap;
	return cap === "tool" || cap === "custom" ? item.text.slice(0, WINDOW_CAPS[cap]) : item.text;
}

export function loadWindow(spec: WindowSpec): PrivateWindow {
	const P = privateRoot();
	const t0 = ms(spec.T0);
	const t1 = ms(spec.T1);
	if (!(t0 < t1)) throw new Error(`window: T0 ${spec.T0} must precede T1 ${spec.T1}`);
	const corpus = path.join(P, "d2-pm", "corpus");
	const items = readJsonl<D2Item>(path.join(corpus, "items.jsonl"));
	const removals = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "removals.json")), "utf8")) as Removal[];
	const blocks = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "blocks.json")), "utf8")) as { id: string; start: string; availableAt: string }[];
	const clusters = JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, "clusters.json")), "utf8")) as {
		split: { dev: string[]; test: string[] };
		assignment: { blocks: Record<string, { cluster: string }> };
	};
	const splitOf = new Map<string, "dev" | "test">([...clusters.split.dev.map(c => [c, "dev"] as const), ...clusters.split.test.map(c => [c, "test"] as const)]);
	const blockCluster = new Map(Object.entries(clusters.assignment.blocks).map(([b, a]) => [b, a.cluster]));

	const inW = blocks.filter(b => ms(b.availableAt) >= t0 && ms(b.availableAt) < t1).sort((a, b) => ms(a.availableAt) - ms(b.availableAt));
	const later = blocks.find(b => ms(b.availableAt) >= t1 && ms(b.start) < t1);
	if (later) throw new Error(`window: T1 ${spec.T1} cuts block ${later.id} (${later.start} → ${later.availableAt}); choose a block boundary`);
	const wBlocks = new Set(inW.map(b => b.id));

	const versioned = (i: D2Item) => i.unit?.source === "library" || i.unit?.source === "doc";
	const current = new Map<string, D2Item>();
	for (const it of items.filter(versioned).sort((a, b) => ms(a.availableAt) - ms(b.availableAt))) if (ms(it.availableAt) < t0) current.set(it.id, it);
	for (const r of removals) if (ms(r.at) < t0) current.delete(r.id);
	const carry = new Set([...current.values()]);
	const selected = items.filter(i => (versioned(i) ? carry.has(i) || (ms(i.availableAt) >= t0 && ms(i.availableAt) < t1) : wBlocks.has(i.blockId)));
	const wRemovals = removals.filter(r => ms(r.at) >= t0 && ms(r.at) < t1);
	return {
		spec,
		timeline: { datasetId: `d2-pm-w-${spec.T0}-${spec.T1}`, items: selected, removals: wRemovals },
		blocks: inW.map(b => b.id),
		carryIn: [...carry].map(i => i.id),
		splitOf,
		blockCluster,
	};
}

/** Split of an item's frozen cluster (episodeId, written by pm.clusters.ts). */
export function itemSplit(w: PrivateWindow, item: HistoryItem): "dev" | "test" | undefined {
	return item.episodeId ? w.splitOf.get(item.episodeId) : undefined;
}

if (import.meta.main) {
	const [T0, T1] = process.argv.slice(2);
	if (!T0 || !T1) throw new Error("usage: pm.window.ts <T0> <T1>");
	const w = loadWindow({ T0, T1 });
	const sessions = w.timeline.items.filter(i => i.unit?.source === "session");
	const lib = w.timeline.items.filter(i => i.unit?.source !== "session");
	const chars = (xs: HistoryItem[]) => xs.reduce((s, i) => s + cappedText(i).length, 0);
	const byKind: Record<string, { items: number; chars: number }> = {};
	for (const i of sessions) {
		const k = `${i.kind}/${(i as D2Item).cap}`;
		byKind[k] ??= { items: 0, chars: 0 };
		byKind[k].items++;
		byKind[k].chars += cappedText(i).length;
	}
	const perBlock = w.blocks.map(b => {
		const xs = sessions.filter(i => i.blockId === b);
		return { block: b, cluster: w.blockCluster.get(b), split: w.splitOf.get(w.blockCluster.get(b) ?? ""), items: xs.length, owner: xs.filter(i => i.kind === "owner").length, chars: chars(xs) };
	});
	const libBlocks = new Set(lib.map(i => i.blockId));
	const summary = {
		builtAt: new Date().toISOString(),
		window: w.spec,
		caps: WINDOW_CAPS,
		datasetId: w.timeline.datasetId,
		sessionBlocks: w.blocks.length,
		sessionItems: sessions.length,
		sessionChars: chars(sessions),
		sessionByKind: byKind,
		ownerMessages: { total: perBlock.reduce((s, b) => s + b.owner, 0), test: perBlock.filter(b => b.split === "test").reduce((s, b) => s + b.owner, 0) },
		clusters: {
			test: [...new Set(perBlock.filter(b => b.split === "test").map(b => b.cluster))],
			dev: [...new Set(perBlock.filter(b => b.split === "dev").map(b => b.cluster))],
		},
		library: { items: lib.length, blocks: libBlocks.size, chars: chars(lib), carryIn: w.carryIn.length, inWindow: lib.length - w.carryIn.length, projects: [...new Set(lib.map(i => i.project))] },
		removalsInWindow: w.timeline.removals.length,
		perBlock,
	};
	const out = path.join(privateRoot(), "batchL", "L3", "window.json");
	writePrivate(out, JSON.stringify(summary, null, 1));
	console.log(JSON.stringify({ ...summary, perBlock: undefined, clusters: { test: summary.clusters.test.length, dev: summary.clusters.dev.length } }, null, 1));
}
