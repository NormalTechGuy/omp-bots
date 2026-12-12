#!/usr/bin/env bun
/**
 * C7 time-feature shuffle (design v2 §6 C7): within each history, the session
 * blocks' mention times are permuted (seeded Fisher-Yates per history), so the
 * time features (T-arm, T-prox, T-rec, M1's date prefix) read another block's
 * date while text, ids, versions, availability and ingest order stay as they
 * are. A turn keeps its offset inside its block. Expected (§6): B.temp's
 * advantage over A on W falls to ≤ 25 % of the unshuffled value.
 *
 *   bun research/hindsight/harness/c7-shuffle.ts [--seed 20261212] [--out P/batch2/2b/c7]
 *     → <out>/permutation.json: per LME history (question token), block id → shuffled block time,
 *       with counts; runners apply it in memory with `applyShuffle` (haystacks are not copied).
 *
 * Session units take their time from `mentionedAt` (ProductionArm `draftOf`), so applying the
 * shuffle to the items before ingest is the whole control; `availableAt` is never touched. The
 * shuffled dates are also what the shuffled run renders in its labels.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ARM } from "../datasets/lme.common";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import type { HistoryItem } from "./types";

/** Per history (project): block id → the block time it takes. */
export type Permutation = Record<string, Record<string, string>>;

/** Block time = the earliest mention time of the block's items (ms). */
function blockTimes(items: readonly HistoryItem[]): Map<string, Map<string, number>> {
	const out = new Map<string, Map<string, number>>();
	for (const it of items) {
		const blocks = out.get(it.project) ?? new Map<string, number>();
		out.set(it.project, blocks);
		const t = Date.parse(it.mentionedAt);
		const prev = blocks.get(it.blockId);
		if (prev === undefined || t < prev) blocks.set(it.blockId, t);
	}
	return out;
}

/** mulberry32 seeded from sha256(seed | history). */
function rngFor(seed: string, history: string): () => number {
	let a = createHash("sha256").update(`${seed}|${history}`).digest().readUInt32BE(0);
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * The seeded permutation of block times within each history of `items`
 * (blocks in id order, then Fisher-Yates over their times).
 */
export function shufflePermutation(items: readonly HistoryItem[], seed: string): Permutation {
	const out: Permutation = {};
	for (const [history, blocks] of [...blockTimes(items)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		const ids = [...blocks.keys()].sort();
		const times = ids.map(id => blocks.get(id) as number);
		const r = rngFor(seed, history);
		for (let i = times.length - 1; i > 0; i--) {
			const j = Math.floor(r() * (i + 1));
			[times[i], times[j]] = [times[j] as number, times[i] as number];
		}
		out[history] = Object.fromEntries(ids.map((id, i) => [id, new Date(times[i] as number).toISOString()]));
	}
	return out;
}

/**
 * Items with shuffled mention times: each item moves by its block's shift
 * (new block time − old block time). Items of histories or blocks the
 * permutation does not name are unchanged; nothing else changes.
 */
export function applyShuffle(items: readonly HistoryItem[], perm: Permutation): HistoryItem[] {
	const times = blockTimes(items);
	return items.map(it => {
		const to = perm[it.project]?.[it.blockId];
		if (to === undefined) return it;
		const shift = Date.parse(to) - (times.get(it.project)?.get(it.blockId) as number);
		return shift === 0 ? it : { ...it, mentionedAt: new Date(Date.parse(it.mentionedAt) + shift).toISOString() };
	});
}

if (import.meta.main) {
	const arg = (name: string, def: string) => {
		const i = process.argv.indexOf(name);
		return i >= 0 ? (process.argv[i + 1] ?? def) : def;
	};
	const seed = arg("--seed", "20261212");
	const outDir = ensurePrivateDir(arg("--out", path.join(privateRoot(), "batch2", "2b", "c7")));
	const dir = assertPrivate(`${ARM}/haystacks`);
	const perm: Permutation = {};
	const stats = { histories: 0, blocks: 0, moved: 0, distinctDates: 0 };
	for (const f of fs.readdirSync(dir).filter(n => n.endsWith(".jsonl")).sort()) {
		const items = fs
			.readFileSync(path.join(dir, f), "utf8")
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l) as HistoryItem);
		const p = shufflePermutation(items, seed);
		const before = blockTimes(items);
		for (const [h, blocks] of Object.entries(p)) {
			perm[h] = blocks;
			stats.histories++;
			const old = before.get(h) as Map<string, number>;
			stats.distinctDates += new Set(old.values()).size;
			for (const [b, t] of Object.entries(blocks)) {
				stats.blocks++;
				if (Date.parse(t) !== old.get(b)) stats.moved++;
			}
		}
	}
	const body = JSON.stringify({ seed, generator: "research/hindsight/harness/c7-shuffle.ts", stats, permutation: perm });
	writePrivate(path.join(outDir, "permutation.json"), body);
	console.log(JSON.stringify({ out: path.join(outDir, "permutation.json"), sha256: createHash("sha256").update(body).digest("hex"), ...stats }));
}
