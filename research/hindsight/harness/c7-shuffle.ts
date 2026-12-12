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
 *       with counts; runners wrap the arm with `ShuffledTimeArm` (haystacks are not copied).
 *
 * What moves is only what the time features read: the index time of each unit (`mentionedAt`, and
 * `unit.ts` where the item carries a production time). `ShuffledTimeArm` hands the arm shuffled items
 * and puts each candidate's shown time (`when`) back to the unshuffled one, so the rendered bundle shows
 * the true dates, the replay and the resolver keep the true timeline (availability untouched), and
 * only scoring sees the permuted dates (R1: scoring dates isolated from shown dates).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ARM } from "../datasets/lme.common";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import type { Candidate, HistoryItem, MemoryArm, RecallQuery, SettleResult } from "./types";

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
 * Items with shuffled times: each item moves by its block's shift (new block
 * time − old block time), its `mentionedAt` and, when set, its `unit.ts`.
 * Items of histories or blocks the permutation does not name are unchanged;
 * nothing else changes. Pass every item of the histories (block times are the
 * earliest mention time of each block among `items`).
 */
export function applyShuffle(items: readonly HistoryItem[], perm: Permutation): HistoryItem[] {
	const times = blockTimes(items);
	return items.map(it => {
		const to = perm[it.project]?.[it.blockId];
		if (to === undefined) return it;
		const shift = Date.parse(to) - (times.get(it.project)?.get(it.blockId) as number);
		if (shift === 0) return it;
		const move = (iso: string) => new Date(Date.parse(iso) + shift).toISOString();
		const out: HistoryItem = { ...it, mentionedAt: move(it.mentionedAt) };
		if (it.unit?.ts) out.unit = { ...it.unit, ts: move(it.unit.ts) };
		return out;
	});
}

/**
 * C7 wrapper: `inner` ingests the shuffled version of every item of
 * `timeline` (looked up by id and version, so the replay feeds the true
 * timeline), and every candidate's shown time `when` is put back to the
 * unshuffled string, so only the arm's scoring sees the permuted times and
 * the rendered bytes equal an unshuffled run's for the same items.
 */
export class ShuffledTimeArm implements MemoryArm {
	readonly id: string;
	readonly config: Record<string, unknown>;
	readonly #inner: MemoryArm;
	readonly #shuffled = new Map<string, HistoryItem>();
	/** Unit ref (item id or copy id) → shuffled time string → the unshuffled one. */
	readonly #shown = new Map<string, Map<string, string>>();

	constructor(inner: MemoryArm, timeline: readonly HistoryItem[], perm: Permutation, seed: string) {
		this.#inner = inner;
		this.id = inner.id;
		this.config = { ...inner.config, c7: { seed } };
		const moved = applyShuffle(timeline, perm);
		timeline.forEach((it, i) => {
			const s = moved[i] as HistoryItem;
			this.#shuffled.set(`${it.id}\u0000${it.version}`, s);
			// The time a unit shows: its production time, else its mention time (ProductionArm draftOf).
			const from = s.unit?.ts ?? s.mentionedAt;
			const to = it.unit?.ts ?? it.mentionedAt;
			if (from === to) return;
			for (const ref of [it.id, ...(it.unit?.copies?.map(c => c.id) ?? [])]) {
				const m = this.#shown.get(ref) ?? new Map<string, string>();
				m.set(from, to);
				this.#shown.set(ref, m);
			}
		});
	}

	ingest(items: HistoryItem[], removed?: string[], asOf?: string): Promise<void> {
		return this.#inner.ingest(
			items.map(it => this.#shuffled.get(`${it.id}\u0000${it.version}`) ?? it),
			removed,
			asOf,
		);
	}

	settle(): Promise<SettleResult> {
		return this.#inner.settle();
	}

	async candidates(q: RecallQuery, overfetchRound: number): Promise<Candidate[]> {
		const out = await this.#inner.candidates(q, overfetchRound);
		for (const c of out) {
			const back = c.when === undefined ? undefined : this.#shown.get(c.ref)?.get(c.when);
			if (back !== undefined) c.when = back;
		}
		return out;
	}

	snapshot(tag: string): Promise<void> {
		return this.#inner.snapshot(tag);
	}

	restore(tag: string): Promise<void> {
		return this.#inner.restore(tag);
	}

	close(): Promise<void> {
		return this.#inner.close();
	}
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
