/**
 * Replay engine (design v2 §9.3): feeds a frozen timeline to one arm strictly
 * in availability order, so that before a query with availability cut `t`
 * exactly the events available before `t` have been delivered and `settle()`
 * returned ok. The cut is the query's `now`, or its `historyAsOf` in D1
 * complete-history mode (run.ts `availabilityCut`).
 *
 * Rules (each is a C13 sentinel, tested in replay.test.ts):
 *   - a block is delivered at its availability time = the latest
 *     `availableAt` of its items (a partial exchange is never visible);
 *   - an event is delivered only when its time < the cut (future items are
 *     never ingested);
 *   - copies of one entry (same canonical key and version, different ids) are
 *     delivered once; their ids become aliases;
 *   - every occurrence of an id is kept: an edit (new version), a re-dated
 *     occurrence of the same version (new metadata, e.g. a doc whose commit
 *     time moved) and a re-add after a removal are delivered again, and the
 *     source view's `current` is the latest occurrence; only an exact repeat
 *     of the id's previous occurrence (same bytes, no removal between) is
 *     skipped;
 *   - deletions, library removals and branch rewinds are `Removal`s delivered
 *     at their time; at equal times a removal is delivered before additions
 *     (an add at the same instant wins);
 *   - a physical copy (`unit.copies`) that becomes available after its block
 *     re-delivers the item at the copy's time (arms index copies with
 *     availableAt ≤ asOf);
 *   - queries out of time order restore the latest snapshot taken before
 *     their cut (an empty snapshot is taken first) and replay from there.
 *
 * State: `snapshot()` after every `snapshotEvery` blocks (default 50) once
 * `settle()` is ok; the list is kept in `<runDir>/snapshots.json` together
 * with a binding (hash of timeline, arm config and code): a restarted replay
 * reuses snapshots only when its binding is identical, else it refuses.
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

/** sha256 of an item occurrence: every field, keys sorted (version + metadata + times). */
export function occurrenceHash(item: HistoryItem): string {
	const json = JSON.stringify(item, (_k, x: unknown) =>
		x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
	);
	return new Bun.CryptoHasher("sha256").update(json).digest("hex");
}

export type ReplayEvent =
	| { kind: "block"; at: number; atIso: string; blockId: string; items: HistoryItem[] }
	| { kind: "copy"; at: number; atIso: string; item: HistoryItem; copyId: string }
	| { kind: "remove"; at: number; atIso: string; removal: Removal };

interface Occurrence {
	version: string;
	at: number;
	item: HistoryItem;
}

const RANK = { remove: 0, block: 1, copy: 2 } as const;

function cmpOrder(a: [number, number], b: [number, number]): number {
	return a[0] - b[0] || a[1] - b[1];
}

function minOrder(e: ReplayEvent): [number, number] {
	if (e.kind === "block") return e.items[0]?.order ?? [0, 0];
	if (e.kind === "copy") return e.item.order;
	return [Infinity, Infinity];
}

/** Events and the as-of source view built from one timeline. */
export class TimelineIndex implements SourceView {
	readonly datasetId: string;
	readonly events: ReplayEvent[];
	/** Copies dropped because an identical (canonical key, version) was already delivered under another id. */
	readonly deduplicated: number;
	/** Exact repeats of an id's previous occurrence that were skipped. */
	readonly repeats: number;
	/** Latest availability of any item (ms). */
	readonly lastAvailable: number;
	readonly #alias = new Map<string, string>();
	readonly #occ = new Map<string, Occurrence[]>();
	readonly #removals = new Map<string, number[]>();
	readonly #copyIds = new Set<string>();

	constructor(timeline: Timeline, opts: { verifyVersions?: boolean } = {}) {
		this.datasetId = timeline.datasetId;
		if (opts.verifyVersions ?? true) {
			for (const it of timeline.items) {
				if (it.version !== itemVersion(it)) throw new Error(`item ${it.id}: version is not itemVersion(item)`);
			}
		}
		// Blocks: availability = latest item availability.
		const blocks = new Map<string, HistoryItem[]>();
		let lastAvailable = -Infinity;
		for (const it of timeline.items) {
			lastAvailable = Math.max(lastAvailable, ms(it.availableAt));
			const list = blocks.get(it.blockId);
			if (list) list.push(it);
			else blocks.set(it.blockId, [it]);
		}
		this.lastAvailable = lastAvailable;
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
			items.sort((a, b) => cmpOrder(a.order, b.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			blockEvents.push({ kind: "block", at, atIso, blockId, items });
		}
		blockEvents.sort((a, b) => a.at - b.at || cmpOrder(minOrder(a), minOrder(b)) || (a.blockId < b.blockId ? -1 : 1));

		// Removal times by raw id (copy-id removals do not end the canonical entry).
		const removalTimes = new Map<string, number[]>();
		for (const r of timeline.removals) {
			const list = removalTimes.get(r.id) ?? [];
			list.push(ms(r.at));
			removalTimes.set(r.id, list);
		}

		const firstIdOf = new Map<string, string>(); // (canonicalKey, version) → first id delivered
		const lastOcc = new Map<string, { hash: string; at: number }>(); // id → previous delivered occurrence
		let dedup = 0;
		let repeats = 0;
		const events: ReplayEvent[] = [];
		for (const ev of blockEvents) {
			const kept: HistoryItem[] = [];
			for (const it of ev.items) {
				const ck = `${it.canonicalKey}\u0000${it.version}`;
				const first = firstIdOf.get(ck);
				if (first !== undefined && first !== it.id) {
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
				firstIdOf.set(ck, it.id);
				const hash = occurrenceHash(it);
				const prev = lastOcc.get(it.id);
				if (prev && prev.hash === hash && !(removalTimes.get(it.id) ?? []).some(t => t > prev.at && t <= ev.at)) {
					repeats++;
					continue;
				}
				lastOcc.set(it.id, { hash, at: ev.at });
				const canon = this.#alias.get(it.id) ?? this.#alias.get(it.canonicalKey) ?? it.id;
				this.#alias.set(it.id, canon);
				this.#alias.set(it.canonicalKey, canon);
				for (const a of it.aliases ?? []) this.#alias.set(a, canon);
				for (const c of it.unit?.copies ?? []) {
					this.#alias.set(c.id, canon);
					this.#copyIds.add(c.id);
				}
				const occ = this.#occ.get(canon) ?? [];
				occ.push({ version: it.version, at: ev.at, item: it });
				this.#occ.set(canon, occ);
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
		events.sort((a, b) => a.at - b.at || RANK[a.kind] - RANK[b.kind] || cmpOrder(minOrder(a), minOrder(b)));
		for (const occ of this.#occ.values()) occ.sort((a, b) => a.at - b.at);
		this.events = events;
		this.deduplicated = dedup;
		this.repeats = repeats;
	}

	/** Canonical id of an item id, canonical key, alias or copy id. */
	canonical(key: string): string | undefined {
		return this.#alias.get(key) ?? (this.#occ.has(key) ? key : undefined);
	}

	/** The source as of the availability cut `cut` (strict: occurrences with time < cut). */
	at(key: string, cut: string): SourceAt | undefined {
		const id = this.canonical(key);
		if (id === undefined) return undefined;
		const occ = this.#occ.get(id) ?? [];
		const t = ms(cut);
		const past = occ.filter(r => r.at < t);
		const last = past[past.length - 1];
		const lastRemoval = Math.max(-Infinity, ...(this.#removals.get(id) ?? []).filter(x => x < t));
		// At equal times the addition wins (removals are delivered first).
		const removed = last === undefined ? lastRemoval > -Infinity : lastRemoval > last.at;
		const out: SourceAt = {
			id,
			pastVersions: [...new Set(past.map(r => r.version))],
			futureVersions: [...new Set(occ.filter(r => r.at >= t).map(r => r.version))],
			removed,
		};
		if (last && !removed) out.current = last.item;
		return out;
	}
}

export interface SnapshotRec {
	tag: string;
	/** Index of the next event to deliver after restoring. */
	cursor: number;
	/** Time (ms) of the last delivered event; null for the empty snapshot. */
	watermark: number | null;
}

interface SnapshotFile {
	binding: string;
	snapshots: SnapshotRec[];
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

export interface ReplayOptions {
	runDir: string;
	snapshotEvery?: number;
	/**
	 * Identity of what the snapshots hold (timeline, arm id/config, code). A
	 * snapshots.json with another binding is refused. Default: the timeline
	 * events' hash only (callers that resume across processes pass the run
	 * manifest's binding).
	 */
	binding?: string;
}

export class Replay {
	readonly index: TimelineIndex;
	readonly arm: MemoryArm;
	readonly #runDir: string;
	readonly #every: number;
	readonly #binding: string;
	#cursor = 0;
	#watermark = -Infinity;
	#blocksSinceSnap = 0;
	#snaps: SnapshotRec[] = [];
	readonly stats: ReplayStats = { blocks: 0, copies: 0, removals: 0, items: 0, restores: 0, ingestMs: 0, settleMs: 0 };

	constructor(index: TimelineIndex, arm: MemoryArm, opts: ReplayOptions) {
		this.index = index;
		this.arm = arm;
		this.#runDir = assertPrivate(opts.runDir);
		this.#every = opts.snapshotEvery ?? 50;
		this.#binding =
			opts.binding ??
			new Bun.CryptoHasher("sha256")
				.update(`${arm.id}\u0000${index.datasetId}\u0000${index.events.length}\u0000`)
				.update(JSON.stringify(index.events.map(e => (e.kind === "block" ? [e.at, e.items.map(i => i.id + i.version)] : e.kind === "copy" ? [e.at, e.copyId] : [e.at, e.removal.id]))))
				.digest("hex");
	}

	get cursor(): number {
		return this.#cursor;
	}
	get snapshots(): readonly SnapshotRec[] {
		return this.#snaps;
	}

	#file(): string {
		return path.join(this.#runDir, "snapshots.json");
	}

	#saveSnaps(): void {
		const f: SnapshotFile = { binding: this.#binding, snapshots: this.#snaps };
		writePrivate(this.#file(), `${JSON.stringify(f, null, 1)}\n`);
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
	 * Start the replay: reuse `<runDir>/snapshots.json` when its binding equals
	 * this replay's (restoring nothing yet: `advanceTo` picks the snapshot);
	 * refuse a file with another or no binding; otherwise take the empty
	 * snapshot.
	 */
	async start(): Promise<void> {
		const file = this.#file();
		if (fs.existsSync(file)) {
			const f = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SnapshotFile>;
			if (f.binding !== this.#binding || !Array.isArray(f.snapshots)) throw new Error(`snapshots in ${this.#runDir} were taken for other inputs, arm config or code (binding mismatch); refusing to resume`);
			this.#snaps = f.snapshots;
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

	/** Deliver every event with time < cut (restoring first when needed), then settle (fail closed). */
	async advanceTo(cut: string): Promise<void> {
		const t = ms(cut);
		const events = this.index.events;
		if (this.#cursor < 0 || this.#watermark >= t) await this.#restoreBefore(t);
		else if (this.#snaps.some(s => s.cursor > this.#cursor && (s.watermark ?? -Infinity) < t)) await this.#restoreBefore(t);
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
