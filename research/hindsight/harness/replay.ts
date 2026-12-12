/**
 * Replay engine (design v2 §9.3): feeds a frozen timeline to one arm strictly
 * in availability order, so that before a query at `now` exactly the events
 * available before `now` have been delivered and `settle()` returned ok.
 *
 * Rules (each is a C13 sentinel, tested in replay.test.ts):
 *   - a block is delivered at its availability time = the latest
 *     `availableAt` of its items (a partial exchange is never visible);
 *   - an event is delivered for a query only when its time < `now` (future
 *     items are never ingested);
 *   - copies of one entry (same canonical key and version) are delivered
 *     once; their ids become aliases;
 *   - an edit is a later item with the same id and a new version;
 *   - deletions, library removals and branch rewinds are `Removal`s
 *     delivered at their time;
 *   - a physical copy (`unit.copies`) that becomes available after its block
 *     re-delivers the item at the copy's time (arms index copies with
 *     availableAt ≤ asOf);
 *   - queries out of time order restore the latest snapshot taken before
 *     their `now` (an empty snapshot is taken first) and replay from there.
 *
 * State: `snapshot()` after every `snapshotEvery` blocks (default 50) once
 * `settle()` is ok; the list is kept in `<runDir>/snapshots.json`, so a
 * restarted run resumes from the latest snapshot whose watermark precedes
 * the next query.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, writePrivate } from "../tools/paths";
import type { SourceAt, SourceView } from "./authority";
import { type HistoryItem, itemVersion, type MemoryArm, type Removal, type Timeline } from "./types";

const ms = (t: string): number => {
	const v = Date.parse(t);
	if (Number.isNaN(v)) throw new Error(`invalid time: ${t}`);
	return v;
};

export type ReplayEvent =
	| { kind: "block"; at: number; atIso: string; blockId: string; items: HistoryItem[] }
	| { kind: "copy"; at: number; atIso: string; item: HistoryItem; copyId: string }
	| { kind: "remove"; at: number; atIso: string; removal: Removal };

interface VersionRec {
	version: string;
	at: number;
	item: HistoryItem;
}

/** Events and the as-of source view built from one timeline. */
export class TimelineIndex implements SourceView {
	readonly events: ReplayEvent[];
	/** Copies dropped because an identical (canonical key, version) was already delivered. */
	readonly deduplicated: number;
	readonly #alias = new Map<string, string>();
	readonly #versions = new Map<string, VersionRec[]>();
	readonly #removals = new Map<string, number[]>();
	readonly #copyIds = new Set<string>();

	constructor(timeline: Timeline, opts: { verifyVersions?: boolean } = {}) {
		if (opts.verifyVersions ?? true) {
			for (const it of timeline.items) {
				if (it.version !== itemVersion(it)) throw new Error(`item ${it.id}: version is not itemVersion(item)`);
			}
		}
		// Blocks: availability = latest item availability.
		const blocks = new Map<string, HistoryItem[]>();
		for (const it of timeline.items) {
			const list = blocks.get(it.blockId);
			if (list) list.push(it);
			else blocks.set(it.blockId, [it]);
		}
		const blockEvents: Extract<ReplayEvent, { kind: "block" }>[] = [];
		for (const [blockId, items] of blocks) {
			let at = -Infinity;
			let atIso = "";
			for (const it of items) {
				const t = ms(it.availableAt);
				if (t > at) {
					at = t;
					atIso = it.availableAt;
				}
			}
			items.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			blockEvents.push({ kind: "block", at, atIso, blockId, items });
		}
		const minOrder = (e: ReplayEvent): [number, number] => (e.kind === "block" ? (e.items[0]?.order ?? [0, 0]) : e.kind === "copy" ? e.item.order : [Infinity, Infinity]);
		blockEvents.sort((a, b) => a.at - b.at || cmpOrder(minOrder(a), minOrder(b)) || (a.blockId < b.blockId ? -1 : 1));

		// Dedup copies by (canonical key, version) in delivery order; register versions and aliases.
		const seen = new Map<string, string>();
		let dedup = 0;
		const events: ReplayEvent[] = [];
		for (const ev of blockEvents) {
			const kept: HistoryItem[] = [];
			for (const it of ev.items) {
				const ck = `${it.canonicalKey}\u0000${it.version}`;
				const first = seen.get(ck);
				if (first !== undefined) {
					dedup++;
					const canon = this.#alias.get(first) ?? first;
					this.#alias.set(it.id, canon);
					for (const a of it.aliases ?? []) this.#alias.set(a, canon);
					for (const c of it.unit?.copies ?? []) {
						this.#alias.set(c.id, canon);
						this.#copyIds.add(c.id);
					}
					continue;
				}
				seen.set(ck, it.id);
				const canon = this.#alias.get(it.canonicalKey) ?? it.id;
				this.#alias.set(it.id, canon);
				this.#alias.set(it.canonicalKey, canon);
				for (const a of it.aliases ?? []) this.#alias.set(a, canon);
				for (const c of it.unit?.copies ?? []) {
					this.#alias.set(c.id, canon);
					this.#copyIds.add(c.id);
				}
				const recs = this.#versions.get(canon) ?? [];
				if (!recs.some(r => r.version === it.version)) recs.push({ version: it.version, at: ev.at, item: it });
				this.#versions.set(canon, recs);
				kept.push(it);
				for (const c of it.unit?.copies ?? []) {
					const t = ms(c.availableAt);
					if (t > ev.at) events.push({ kind: "copy", at: t, atIso: c.availableAt, item: it, copyId: c.id });
				}
			}
			if (kept.length) events.push({ ...ev, items: kept });
		}
		for (const r of timeline.removals) {
			const t = ms(r.at);
			events.push({ kind: "remove", at: t, atIso: r.at, removal: r });
			// Removing one physical copy leaves the entry available through its other copies.
			if (this.#copyIds.has(r.id) && r.id !== this.#alias.get(r.id)) continue;
			const canon = this.#alias.get(r.id) ?? r.id;
			const list = this.#removals.get(canon) ?? [];
			list.push(t);
			this.#removals.set(canon, list);
		}
		// Stable: at equal times blocks first, then copies, then removals.
		const rank = { block: 0, copy: 1, remove: 2 } as const;
		events.sort((a, b) => a.at - b.at || rank[a.kind] - rank[b.kind] || cmpOrder(minOrder(a), minOrder(b)));
		for (const recs of this.#versions.values()) recs.sort((a, b) => a.at - b.at);
		this.events = events;
		this.deduplicated = dedup;
	}

	/** Canonical id of an item id, canonical key, alias or copy id. */
	canonical(key: string): string | undefined {
		return this.#alias.get(key) ?? (this.#versions.has(key) ? key : undefined);
	}

	at(key: string, now: string): SourceAt | undefined {
		const id = this.canonical(key);
		if (id === undefined) return undefined;
		const recs = this.#versions.get(id) ?? [];
		const t = ms(now);
		const past = recs.filter(r => r.at < t);
		const last = past[past.length - 1];
		const lastRemoval = Math.max(-Infinity, ...(this.#removals.get(id) ?? []).filter(x => x < t));
		const removed = last === undefined ? lastRemoval > -Infinity : lastRemoval >= last.at;
		const out: SourceAt = {
			id,
			pastVersions: past.map(r => r.version),
			futureVersions: recs.filter(r => r.at >= t).map(r => r.version),
			removed,
		};
		if (last && !removed) out.current = last.item;
		return out;
	}
}

function cmpOrder(a: [number, number], b: [number, number]): number {
	return a[0] - b[0] || a[1] - b[1];
}

export interface SnapshotRec {
	tag: string;
	/** Index of the next event to deliver after restoring. */
	cursor: number;
	/** Time (ms) of the last delivered event; -Infinity for the empty snapshot (stored as null). */
	watermark: number | null;
}

export interface ReplayStats {
	blocks: number;
	copies: number;
	removals: number;
	items: number;
	restores: number;
	ingestMs: number;
	settleMs: number;
}

export class Replay {
	readonly index: TimelineIndex;
	readonly arm: MemoryArm;
	readonly #runDir: string;
	readonly #every: number;
	#cursor = 0;
	#watermark = -Infinity;
	#blocksSinceSnap = 0;
	#snaps: SnapshotRec[] = [];
	readonly stats: ReplayStats = { blocks: 0, copies: 0, removals: 0, items: 0, restores: 0, ingestMs: 0, settleMs: 0 };

	constructor(index: TimelineIndex, arm: MemoryArm, opts: { runDir: string; snapshotEvery?: number }) {
		this.index = index;
		this.arm = arm;
		this.#runDir = assertPrivate(opts.runDir);
		this.#every = opts.snapshotEvery ?? 50;
	}

	get cursor(): number {
		return this.#cursor;
	}
	get snapshots(): readonly SnapshotRec[] {
		return this.#snaps;
	}

	#saveSnaps(): void {
		writePrivate(path.join(this.#runDir, "snapshots.json"), `${JSON.stringify(this.#snaps, null, 1)}\n`);
	}

	async #snapshot(): Promise<void> {
		await this.#settle();
		const tag = `ev${String(this.#cursor).padStart(7, "0")}`;
		await this.arm.snapshot(tag);
		this.#snaps = this.#snaps.filter(s => s.tag !== tag);
		this.#snaps.push({ tag, cursor: this.#cursor, watermark: Number.isFinite(this.#watermark) ? this.#watermark : null });
		this.#snaps.sort((a, b) => a.cursor - b.cursor);
		this.#blocksSinceSnap = 0;
		this.#saveSnaps();
	}

	async #settle(): Promise<void> {
		const t0 = performance.now();
		const s = await this.arm.settle();
		this.stats.settleMs += performance.now() - t0;
		if (!s.ok || s.failed > 0 || s.pending > 0) throw new Error(`settle failed (fail closed): ok=${s.ok} failed=${s.failed} pending=${s.pending} at event ${this.#cursor}`);
	}

	/**
	 * Start the run: resume from `<runDir>/snapshots.json` when it exists
	 * (restoring nothing yet: `advanceTo` picks the snapshot), otherwise take
	 * the empty snapshot.
	 */
	async start(): Promise<void> {
		const file = path.join(this.#runDir, "snapshots.json");
		if (fs.existsSync(file)) {
			this.#snaps = JSON.parse(fs.readFileSync(file, "utf8")) as SnapshotRec[];
			this.#cursor = -1; // unknown arm state: the next advanceTo restores
			return;
		}
		await this.#snapshot();
	}

	async #restoreBefore(t: number): Promise<void> {
		const usable = this.#snaps.filter(s => (s.watermark ?? -Infinity) < t);
		const snap = usable[usable.length - 1];
		if (!snap) throw new Error("no snapshot precedes this query (the empty snapshot is missing)");
		await this.arm.restore(snap.tag);
		this.#cursor = snap.cursor;
		this.#watermark = snap.watermark ?? -Infinity;
		this.#blocksSinceSnap = 0;
		this.stats.restores++;
	}

	/** Deliver every event with time < now (restoring first when needed), then settle (fail closed). */
	async advanceTo(now: string): Promise<void> {
		const t = ms(now);
		const events = this.index.events;
		if (this.#cursor < 0 || this.#watermark >= t) await this.#restoreBefore(t);
		else {
			// Resume: a later snapshot that is still before `now` saves replay work.
			const ahead = this.#snaps.filter(s => s.cursor > this.#cursor && (s.watermark ?? -Infinity) < t);
			if (ahead.length) await this.#restoreBefore(t);
		}
		while (this.#cursor < events.length) {
			const ev = events[this.#cursor];
			if (!ev || ev.at >= t) break;
			const t0 = performance.now();
			if (ev.kind === "block") {
				await this.arm.ingest(ev.items, [], ev.atIso);
				this.stats.blocks++;
				this.stats.items += ev.items.length;
				this.#blocksSinceSnap++;
			} else if (ev.kind === "copy") {
				await this.arm.ingest([ev.item], [], ev.atIso);
				this.stats.copies++;
			} else {
				await this.arm.ingest([], [ev.removal.id], ev.atIso);
				this.stats.removals++;
			}
			this.stats.ingestMs += performance.now() - t0;
			this.#cursor++;
			this.#watermark = ev.at;
			if (this.#blocksSinceSnap >= this.#every) await this.#snapshot();
		}
		await this.#settle();
	}
}
