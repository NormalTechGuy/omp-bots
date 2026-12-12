/**
 * Stable subject clusters across D2 and D3 and the chronological dev/test
 * split, fixed before any gold is drawn (design §4.3 "Episodes" and
 * "Chronological split", with R1's fixes; Delta 2 item 10).
 *
 * Subjects. A GitLab issue is a subject; a merge request joins its issue's
 * subject when GitLab links them verifiably (source branch `…issue-N…`, or a
 * `Closes #N` in a never-edited description; `eng.gitlab.ts facts`), else it
 * is its own subject. Union over co-mentions is not used: on this corpus it
 * puts 179 references into one component (4 components in all).
 *
 * Assignment. A D2 block's primary subject is its most mentioned subject in
 * owner and agent text (ties: first mentioned); a worker transcript has one
 * primary subject for all its blocks (summed over the transcript, task prompt
 * included), because a worker serves one task. A session block without
 * references is its own cluster. Every other subject a block mentions is
 * recorded in `also` (spanning block). Library notes and docs take the
 * dominant subject of their text, else their memory supersession chain, else
 * their unit (all versions of one unit together).
 *
 * Split. A cluster starts at the earliest availability of any of its blocks
 * or items in the whole frozen corpus (not of a later window). Ordering the
 * clusters that have session or worker evidence by start, T_split is the
 * start of the ceil(0.35·n)-th; clusters starting before T_split are dev,
 * the rest test; library/doc-only clusters follow the same time rule.
 * Assignments are frozen here: a later window [T0, T_end] (§4.3 slice, §7.3
 * sizing) only drops clusters, it never moves one between dev and test, so
 * pilot (dev) clusters cannot become test after resizing. A spanning block
 * whose `also` subjects lie in the other split is `mixed`: probes of one
 * split must not cite blocks whose primary cluster is in the other split.
 *
 * The frozen cluster of every item is written back as its `episodeId` in both
 * items files (session items by block, library/doc items by unit), replacing
 * the interim block-level episodes of `pm.corpus.ts`/`eng.corpus.ts`. Order:
 * pm.freeze → pm.corpus → eng.gitlab export, facts → eng.corpus → pm.clusters.
 *
 *   bun research/hindsight/datasets/pm.clusters.ts                 → P/d2-pm/corpus/clusters.json
 *   bun research/hindsight/datasets/pm.clusters.ts --window <T0>   → also P/d2-pm/corpus/window-<T0>.json
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Removal } from "../harness/types";
import { assertPrivate, privateRoot, writePrivate } from "../tools/paths";
import type { Fact } from "./eng.gitlab";
import { type D2Item, gitlabRefs } from "./pm.corpus";

export interface BlockRef {
	id: string;
	/** "d2" PM session block, "d3" worker block. */
	source: "d2" | "d3";
	start: string;
	availableAt: string;
	/** Worker name for D3 blocks (one primary subject per transcript). */
	worker?: string;
}

export interface ClusterInput {
	blocks: BlockRef[];
	items: D2Item[];
	/** MR iid → issue iid (verified GitLab links). */
	mrIssue: Map<number, number>;
}

export interface BlockAssignment {
	cluster: string;
	also: string[];
}

export interface ClusterResult {
	blocks: Record<string, BlockAssignment>;
	/** Library/doc unit id → cluster. */
	units: Record<string, string>;
	clusters: Record<string, { start: string; blocks: number; d2Blocks: number; d3Blocks: number; units: number; days: string[] }>;
}

/** Subject key of a reference ("issue:N" / "mr:M"), MRs folded into their linked issue. */
export function subjectOf(ref: string, mrIssue: Map<number, number>): string {
	const [kind, n] = ref.split(":");
	if (kind === "mr") {
		const issue = mrIssue.get(Number(n));
		if (issue !== undefined) return `gl:issue:${issue}`;
	}
	return `gl:${ref}`;
}

/** Subjects mentioned in texts with counts, in first-mention order. */
function subjectCounts(texts: readonly string[], mrIssue: Map<number, number>): Map<string, number> {
	const out = new Map<string, number>();
	for (const t of texts) for (const [ref, n] of gitlabRefs(t)) out.set(subjectOf(ref, mrIssue), (out.get(subjectOf(ref, mrIssue)) ?? 0) + n);
	return out;
}

function primary(counts: Map<string, number>): string | undefined {
	let best: string | undefined;
	for (const [k, n] of counts) if (best === undefined || n > (counts.get(best) ?? 0)) best = k;
	return best;
}

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export function assignClusters(input: ClusterInput): ClusterResult {
	const { blocks, items, mrIssue } = input;
	const textsByBlock = new Map<string, string[]>();
	for (const it of items) {
		if (it.unit?.source !== "session" || !(it.kind === "owner" || it.kind === "agent")) continue;
		const list = textsByBlock.get(it.blockId) ?? [];
		list.push(it.text);
		textsByBlock.set(it.blockId, list);
	}
	const byWorker = new Map<string, BlockRef[]>();
	for (const b of blocks) if (b.worker) byWorker.set(b.worker, [...(byWorker.get(b.worker) ?? []), b]);
	const workerPrimary = new Map<string, string | undefined>();
	for (const [w, bs] of byWorker) workerPrimary.set(w, primary(subjectCounts(bs.flatMap(b => textsByBlock.get(b.id) ?? []), mrIssue)));

	const result: ClusterResult = { blocks: {}, units: {}, clusters: {} };
	const touch = (cluster: string, at: string, kind: "d2" | "d3" | "unit") => {
		const c = (result.clusters[cluster] ??= { start: at, blocks: 0, d2Blocks: 0, d3Blocks: 0, units: 0, days: [] });
		if (Date.parse(at) < Date.parse(c.start)) c.start = at;
		if (kind === "unit") c.units++;
		else {
			c.blocks++;
			if (kind === "d2") c.d2Blocks++;
			else c.d3Blocks++;
			const day = at.slice(0, 10);
			if (!c.days.includes(day)) c.days.push(day);
		}
	};
	for (const b of blocks) {
		const counts = subjectCounts(textsByBlock.get(b.id) ?? [], mrIssue);
		const cluster = (b.worker ? workerPrimary.get(b.worker) : primary(counts)) ?? (b.worker ? `worker:${short(b.worker)}` : `block:${b.id}`);
		result.blocks[b.id] = { cluster, also: [...counts.keys()].filter(k => k !== cluster) };
		touch(cluster, b.start, b.source);
	}
	// Library and docs: dominant subject of the text (over all versions of the unit), else the memory chain, else the unit.
	const unitTexts = new Map<string, D2Item[]>();
	for (const it of items) if (it.unit?.source === "library" || it.unit?.source === "doc") unitTexts.set(it.id, [...(unitTexts.get(it.id) ?? []), it]);
	for (const [id, versions] of unitTexts) {
		const subj = primary(subjectCounts(versions.map(v => v.text), mrIssue));
		const chain = versions.find(v => v.episodeId?.startsWith("mem:"))?.episodeId;
		const cluster = subj ?? chain ?? `unit:${short(id)}`;
		result.units[id] = cluster;
		const first = versions.reduce((m, v) => (Date.parse(v.availableAt) < Date.parse(m) ? v.availableAt : m), versions[0]?.availableAt ?? "");
		touch(cluster, first, "unit");
	}
	return result;
}

export interface Split {
	tSplit: string;
	dev: string[];
	test: string[];
}

/** T_split over clusters with session/worker evidence; every cluster assigned by its start. */
export function splitClusters(clusters: ClusterResult["clusters"]): Split {
	const episodes = Object.entries(clusters)
		.filter(([, c]) => c.blocks > 0)
		.sort((a, b) => Date.parse(a[1].start) - Date.parse(b[1].start) || (a[0] < b[0] ? -1 : 1));
	const k = Math.ceil(0.35 * episodes.length);
	const tSplit = episodes[k - 1]?.[1].start ?? new Date(0).toISOString();
	const dev: string[] = [];
	const test: string[] = [];
	for (const [id, c] of Object.entries(clusters).sort((a, b) => (a[0] < b[0] ? -1 : 1))) (Date.parse(c.start) < Date.parse(tSplit) ? dev : test).push(id);
	return { tSplit, dev, test };
}

// ---------------------------------------------------------------------------

const TIME_WORDS = /\b(today|tonight|yesterday|tomorrow|this (?:morning|afternoon|evening|week)|last (?:night|week)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-\d{2}-\d{2}|\d{1,2}(?::\d{2})?\s?(?:am|pm))\b/i;

if (import.meta.main) {
	const P = privateRoot();
	const read = <T>(f: string): T => JSON.parse(fs.readFileSync(assertPrivate(path.join(P, f)), "utf8")) as T;
	const jsonl = (f: string) =>
		fs
			.readFileSync(assertPrivate(path.join(P, f)), "utf8")
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l) as D2Item);
	const d2 = jsonl("d2-pm/corpus/items.jsonl");
	const d3 = jsonl("d3-eng/corpus/items.jsonl");
	const items = [...d2, ...d3];
	const d2Blocks = read<{ id: string; start: string; availableAt: string }[]>("d2-pm/corpus/blocks.json");
	const d3Blocks = read<{ id: string; start: string; availableAt: string; worker: string }[]>("d3-eng/corpus/blocks.json");
	const links = read<{ mr: number; issue: number; via: string }[]>("d3-eng/gitlab/links.json");
	const mrIssue = new Map<number, number>();
	for (const l of [...links].sort((a, b) => (a.via === b.via ? a.issue - b.issue : a.via === "source-branch" ? -1 : 1))) if (!mrIssue.has(l.mr)) mrIssue.set(l.mr, l.issue);
	const blocks: BlockRef[] = [
		...d2Blocks.map(b => ({ id: b.id, source: "d2" as const, start: b.start, availableAt: b.availableAt })),
		...d3Blocks.map(b => ({ id: b.id, source: "d3" as const, start: b.start, availableAt: b.availableAt, worker: b.worker })),
	];
	const res = assignClusters({ blocks, items, mrIssue });
	const split = splitClusters(res.clusters);
	const splitOf = new Map<string, "dev" | "test">([...split.dev.map(c => [c, "dev"] as const), ...split.test.map(c => [c, "test"] as const)]);
	const mixed = Object.entries(res.blocks).filter(([, a]) => a.also.some(s => splitOf.has(s) && splitOf.get(s) !== splitOf.get(a.cluster))).map(([id]) => id);

	// Seed availability per stratum and split (upper bounds for 1e; not probe counts).
	const facts = fs
		.readFileSync(assertPrivate(path.join(P, "d3-eng/gitlab/facts.jsonl")), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as Fact);
	const factSubjects = new Set(facts.map(f => subjectOf(f.subject, mrIssue)));
	// Session items and worker report sections by their block; library/doc items by unit.
	const clusterOfItem = (it: D2Item) => res.blocks[it.blockId]?.cluster ?? res.units[it.id];
	const strata: Record<string, { dev: number; test: number }> = {};
	const count = (stratum: string, cluster: string | undefined) => {
		const s = cluster ? splitOf.get(cluster) : undefined;
		if (!s) return;
		strata[stratum] ??= { dev: 0, test: 0 };
		strata[stratum][s]++;
	};
	const ownerMsgs = d2.filter(i => i.kind === "owner");
	for (const it of ownerMsgs) count("decision+rationale: owner messages", clusterOfItem(it));
	const latestMemory = new Map<string, D2Item>();
	for (const it of d2) if (it.kind === "memory") latestMemory.set(it.id, it);
	for (const it of latestMemory.values()) if (it.memory?.basis?.startsWith("owner")) count("decision+rationale: owner-basis memory notes", clusterOfItem(it));
	for (const it of latestMemory.values()) if (it.memory?.supersedes?.length || it.memory?.supersededBy) count("current value/supersession: memory notes in chains", clusterOfItem(it));
	for (const it of ownerMsgs) if (TIME_WORDS.test(it.text)) count("temporal: owner messages with a time expression (regex)", clusterOfItem(it));
	for (const [id, c] of Object.entries(res.clusters)) {
		if (c.blocks >= 3) count("recurring: clusters with >= 3 blocks", id);
		if (c.days.length >= 2) count("multi-source: clusters with blocks on >= 2 UTC days", id);
		if (c.d2Blocks > 0 && c.d3Blocks > 0) count("multi-source: clusters with PM and worker blocks", id);
		if (factSubjects.has(id) && c.blocks > 0) count("engineering state at t: clusters with GitLab facts and memory blocks", id);
	}
	const kinds = (pred: (id: string) => boolean) => Object.keys(res.clusters).filter(pred).length;
	const summary = {
		builtAt: new Date().toISOString(),
		rule: "see pm.clusters.ts header",
		subjects: { mrLinkedToIssue: mrIssue.size },
		clusters: {
			total: Object.keys(res.clusters).length,
			withBlocks: kinds(id => (res.clusters[id]?.blocks ?? 0) > 0),
			gitlab: kinds(id => id.startsWith("gl:") && (res.clusters[id]?.blocks ?? 0) > 0),
			blockOnly: kinds(id => id.startsWith("block:")),
			workerOnly: kinds(id => id.startsWith("worker:")),
			libraryDocOnly: kinds(id => (res.clusters[id]?.blocks ?? 0) === 0),
			withD2andD3: kinds(id => (res.clusters[id]?.d2Blocks ?? 0) > 0 && (res.clusters[id]?.d3Blocks ?? 0) > 0),
		},
		blocks: { total: blocks.length, spanning: Object.values(res.blocks).filter(a => a.also.length > 0).length, mixed: mixed.length },
		split: {
			tSplit: split.tSplit,
			dev: split.dev.length,
			test: split.test.length,
			devWithBlocks: split.dev.filter(c => (res.clusters[c]?.blocks ?? 0) > 0).length,
			testWithBlocks: split.test.filter(c => (res.clusters[c]?.blocks ?? 0) > 0).length,
		},
		strata,
	};
	for (const [file, list] of [
		["d2-pm/corpus/items.jsonl", d2],
		["d3-eng/corpus/items.jsonl", d3],
	] as const) {
		for (const it of list) {
			const c = clusterOfItem(it);
			if (!c) throw new Error(`no cluster for ${it.id}`);
			it.episodeId = c;
		}
		writePrivate(path.join(P, file), `${list.map(i => JSON.stringify(i)).join("\n")}\n`);
	}
	const out = { ...summary, split, mixedBlocks: mixed, assignment: res };
	writePrivate(path.join(P, "d2-pm/corpus/clusters.json"), JSON.stringify(out, null, 1));
	console.log(JSON.stringify(summary, null, 1));

	const wi = process.argv.indexOf("--window");
	if (wi > 0) {
		// Window manifest for [T0, end]: blocks available at or after T0 are in (a block straddling T0 is
		// included whole and flagged); library/doc versions current just before T0 are carried in, later
		// versions and removals are replayed in the window; clusters keep their frozen split.
		const T0 = process.argv[wi + 1] ?? "";
		const t0 = Date.parse(T0);
		if (Number.isNaN(t0)) throw new Error("--window needs an ISO time");
		const inWindow = blocks.filter(b => Date.parse(b.availableAt) >= t0);
		const straddle = inWindow.filter(b => Date.parse(b.start) < t0).map(b => b.id);
		const removals = [...read<Removal[]>("d2-pm/corpus/removals.json"), ...read<Removal[]>("d3-eng/corpus/removals.json")];
		const versioned = items.filter(i => i.unit?.source === "library" || i.unit?.source === "doc");
		const current = new Map<string, D2Item>();
		for (const it of [...versioned].sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt))) if (Date.parse(it.availableAt) < t0) current.set(it.id, it);
		for (const r of removals) if (Date.parse(r.at) < t0) current.delete(r.id);
		const windowClusters = [...new Set(inWindow.map(b => res.blocks[b.id]?.cluster ?? ""))];
		const win = {
			T0,
			blocks: inWindow.map(b => b.id),
			straddlingBlocks: straddle,
			carryIn: [...current.values()].map(i => ({ id: i.id, version: i.version, availableAt: i.availableAt })),
			removalsInWindow: removals.filter(r => Date.parse(r.at) >= t0),
			clusters: { total: windowClusters.length, dev: windowClusters.filter(c => splitOf.get(c) === "dev").length, test: windowClusters.filter(c => splitOf.get(c) === "test").length },
			d3Blocks: inWindow.filter(b => b.source === "d3").length,
		};
		writePrivate(path.join(P, `d2-pm/corpus/window-${T0.replace(/[:.]/g, "")}.json`), JSON.stringify(win, null, 1));
		console.log(JSON.stringify({ T0, blocks: win.blocks.length, straddling: straddle.length, carryIn: win.carryIn.length, removalsInWindow: win.removalsInWindow.length, clusters: win.clusters, d3Blocks: win.d3Blocks }));
	}
}
