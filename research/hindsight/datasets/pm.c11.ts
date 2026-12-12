/**
 * C11 (baseline equivalence) and C13 (replay sentinels) on the real D2 corpus
 * (design §6). Two indexes are built side by side with production's
 * BrainIndex and the same cached bge-base embedder, advanced through the same
 * as-of times:
 *
 *  - prod:    production ContextService (reconcile + search) over files
 *             materialised as they stood at t: session journals cut to the
 *             lines written before t, the library tree of the last commit
 *             before t, each doc repo's tree of the last commit before t
 *             (mtimes = first-seen commit time of each blob version).
 *  - harness: the frozen D2 timeline (`pm.corpus.ts` items, copies and
 *             removals) ingested in availability order (no caps, no
 *             resolver), searched with production's index search and
 *             ContextService.search's bundle steps on the items' stored text.
 *
 * At each as-of time every D2 automatic-recall query text runs in auto mode
 * (production's exclusions for the asking conversation at t, 8 items, 2,400
 * bytes) and in manual mode (12 items, 12,000 bytes); the rendered bundles
 * (`formatBundle`) must be byte-identical. C13 sentinels are checked on the
 * same runs plus a mid-exchange as-of point (harness only).
 *
 *   bun research/hindsight/datasets/pm.c11.ts   → P/d2-pm/c11/
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { BrainIndex } from "../../../src/brain/index";
import { ContextService, excerpt, formatBundle } from "../../../src/brain/service";
import { queryTerms } from "../../../src/brain/tokenize";
import type { BundleItem, MemoryBasis, SearchQuery, UnitDraft } from "../../../src/core/types";
import { OmpWorkerEmbedder } from "../../../src/embed/omp-worker";
import { Library } from "../../../src/library/notes";
import type { Removal } from "../harness/types";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import type { AutoQuery, Block, D2Item } from "./pm.corpus";
import { CachedEmbedder } from "./pm.embedcache";
import { loadSources } from "./pm.freeze";
import { commitAt, firstParent, firstSeen, globKeep, materialize } from "./pm.git";

const AUTO = { limit: 8, budget: 2400 };
const MANUAL = { limit: 12, budget: 12_000 };
const SPARE_HITS = 4;

/** Draft of one physical copy of an item, as production's adapters built it. */
export function draftOf(item: D2Item, copyId = item.id, copyPath = item.unit?.path ?? ""): UnitDraft {
	const u = item.unit;
	if (!u) throw new Error(`item ${item.id} has no unit block`);
	const d: UnitDraft = { id: copyId, source: u.source, path: copyPath, kind: u.kind ?? item.kind, title: item.title, text: item.text, embed: u.embed ?? false };
	if (u.anchor !== undefined) d.anchor = u.anchor;
	if (u.project) d.project = u.project;
	if (u.memoryKind) d.memoryKind = u.memoryKind as UnitDraft["memoryKind"];
	if (u.state) d.state = u.state as UnitDraft["state"];
	if (u.scope) d.scope = u.scope;
	if (u.ts) d.ts = u.ts;
	if (u.links) d.links = u.links;
	return d;
}

const before = (a: string, t: string) => Date.parse(a) < Date.parse(t);

/** The harness side: production's BrainIndex fed from the timeline. */
export class HarnessIndex {
	readonly index: BrainIndex;
	readonly #items: D2Item[];
	readonly #removals: Removal[];
	/** copy id → item (for text and memory basis at search time). */
	readonly #live = new Map<string, D2Item>();
	readonly #ingestedCopies = new Set<string>();
	/** (source, project, path) → unit id → item, the current versions of versioned sources. */
	readonly #paths = new Map<string, Map<string, D2Item>>();
	#itemCursor = 0;
	#removalCursor = 0;

	constructor(index: BrainIndex, items: D2Item[], removals: Removal[]) {
		this.index = index;
		this.#items = items;
		this.#removals = removals;
	}

	/** Ingest everything available strictly before t (items in availability order, removals at their time). */
	async advance(t: string): Promise<void> {
		const changed = new Set<string>();
		const sessionDrafts: UnitDraft[] = [];
		const pathKey = (it: D2Item) => `${it.unit?.source}\0${it.unit?.source === "doc" ? it.project : ""}\0${it.unit?.path}`;
		// Session copies become available independently of the canonical item; scan all session items.
		for (const it of this.#items) {
			if (it.unit?.source !== "session") continue;
			for (const c of it.unit.copies ?? []) {
				if (this.#ingestedCopies.has(c.id) || !before(c.availableAt, t)) continue;
				this.#ingestedCopies.add(c.id);
				this.#live.set(c.id, it);
				sessionDrafts.push(draftOf(it, c.id, c.path));
			}
		}
		// Versioned sources and removals interleaved by time.
		while (true) {
			const it = this.#items[this.#itemCursor];
			const rm = this.#removals[this.#removalCursor];
			const itT = it && before(it.availableAt, t) ? Date.parse(it.availableAt) : Number.POSITIVE_INFINITY;
			const rmT = rm && before(rm.at, t) ? Date.parse(rm.at) : Number.POSITIVE_INFINITY;
			if (itT === Number.POSITIVE_INFINITY && rmT === Number.POSITIVE_INFINITY) break;
			if (rmT < itT || (rmT === itT && rm)) {
				this.#removalCursor++;
				for (const [key, units] of this.#paths) {
					if (units.delete(rm?.id ?? "")) changed.add(key);
				}
				if (this.#live.has(rm?.id ?? "") && this.#live.get(rm?.id ?? "")?.unit?.source === "session") throw new Error("session removals are not replayed here");
				this.#live.delete(rm?.id ?? "");
				continue;
			}
			this.#itemCursor++;
			if (!it || it.unit?.source === "session") continue;
			const key = pathKey(it);
			const units = this.#paths.get(key) ?? new Map<string, D2Item>();
			units.set(it.id, it);
			this.#paths.set(key, units);
			this.#live.set(it.id, it);
			changed.add(key);
		}
		// Each write waits for the previous embedding drain to finish: BrainIndex starts a drain only when
		// none is running, and a job queued while a finished drain's `finally` is pending is left in the
		// queue until the next write (seen here: one memory without a vector at one as-of time).
		if (sessionDrafts.length) await this.index.upsert(sessionDrafts);
		for (const key of [...changed].sort()) {
			const [source, project, p] = key.split("\0") as ["library" | "doc", string, string];
			const drafts = [...(this.#paths.get(key)?.values() ?? [])].map(i => draftOf(i));
			await this.index.embedded();
			await this.index.replacePath(source, p, drafts, source === "doc" ? project : undefined);
		}
		await this.index.embedded();
	}

	/** ContextService.search's bundle steps over stored text (no re-read: the timeline is the source); unfitted (formatBundle fits). */
	async search(q: SearchQuery): Promise<BundleItem[]> {
		const limit = Math.max(1, Math.floor(q.limit ?? 12));
		const hits = await this.index.search({ ...q, limit: limit + SPARE_HITS });
		const { words, idents } = queryTerms(q.text);
		const terms = [...idents, ...words];
		const items: BundleItem[] = [];
		for (const hit of hits) {
			if (items.length >= limit) break;
			const it = this.#live.get(hit.unit.id);
			if (!it) continue;
			const d = draftOf(it, hit.unit.id);
			if (q.project !== undefined && d.project !== undefined && d.project !== q.project) continue;
			if (d.kind === "memory" && !q.includeInactive && d.state !== "active") continue;
			const item: BundleItem = {
				type: d.source === "library" ? (d.kind === "memory" ? "memory" : "note") : d.source,
				ref: d.id,
				title: d.title,
				excerpt: excerpt(d.text, terms),
				fresh: true,
				via: hit.via,
			};
			if (d.ts) item.when = d.ts;
			if (d.project) item.project = d.project;
			const basis = it.unit?.basis as MemoryBasis | undefined;
			if (d.kind === "memory" && d.memoryKind && d.state && basis) item.memory = { kind: d.memoryKind, basis, state: d.state, scope: d.scope ?? "all" };
			if (d.state === "unsupported") item.stale = true;
			items.push(item);
		}
		return items;
	}

	itemOf(id: string): D2Item | undefined {
		return this.#live.get(id);
	}
}

// ---------------------------------------------------------------------------
// Production side: files as they stood at t
// ---------------------------------------------------------------------------

interface Manifest {
	files: { role: string; dst: string }[];
	repos: Record<string, { dst: string }>;
	docRepos: Record<string, { path: string; ref: string; docs: string[] }>;
}

function cutSession(src: string, dst: string, t: string, cwdTo: string): number {
	const lines = fs.readFileSync(src, "utf8").split("\n");
	lines.pop();
	let run = 0;
	let header = "";
	const keep: string[] = [];
	for (const line of lines) {
		let e: { type?: string; timestamp?: string; cwd?: string } | undefined;
		try {
			e = JSON.parse(line);
		} catch {
			e = undefined;
		}
		if (e?.type === "session" && !header) header = e.timestamp ?? "";
		const ts = e?.timestamp ? Date.parse(e.timestamp) : Number.NaN;
		if (!Number.isNaN(ts)) run = Math.max(run, ts);
		const written = Math.max(run, header ? Date.parse(header) : 0);
		if (!(written < Date.parse(t))) break;
		keep.push(e?.type === "session" ? JSON.stringify({ ...e, cwd: cwdTo }) : line);
	}
	if (keep.length === 0) {
		fs.rmSync(dst, { force: true });
		return 0;
	}
	writePrivate(dst, `${keep.join("\n")}\n`);
	return keep.length;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

if (import.meta.main) {
	const P = privateRoot();
	const PROJECT = loadSources().currentProject;
	const D2 = path.join(P, "d2-pm");
	const corpus = path.join(D2, "corpus");
	const read = <T>(f: string): T => JSON.parse(fs.readFileSync(assertPrivate(path.join(corpus, f)), "utf8")) as T;
	const items: D2Item[] = fs
		.readFileSync(assertPrivate(path.join(corpus, "items.jsonl")), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D2Item);
	const removals = read<Removal[]>("removals.json");
	const queries = read<AutoQuery[]>("auto-queries.json");
	const blocks = read<Block[]>("blocks.json");
	const sessions = read<{ role: string; file: string; sessionId: string }[]>("sessions.json");
	const keptPoints = read<{ keptTime: string; writtenAt: string; sessionRole: string }[]>("keptpoints.json");
	const manifest = JSON.parse(fs.readFileSync(assertPrivate(path.join(D2, "raw/manifest.json")), "utf8")) as Manifest;

	const out = ensurePrivateDir(path.join(D2, "c11"));
	for (const sub of ["prod", "harness"]) fs.rmSync(path.join(out, sub), { recursive: true, force: true });
	const prodDir = ensurePrivateDir(path.join(out, "prod"));
	const harnessDir = ensurePrivateDir(path.join(out, "harness"));
	const sessDir = ensurePrivateDir(path.join(prodDir, "sessions"));
	const libDir = path.join(prodDir, "library");
	const docsRoot = ensurePrivateDir(path.join(prodDir, "docs"));

	const embedder = new CachedEmbedder(new OmpWorkerEmbedder({ model: "fast-bge-base-en-v1.5", ompBin: "omp" }), path.join(P, "cache/embed/bge-base-omp-worker.sqlite"));
	const QEMB = 600_000;
	const prodIndex = new BrainIndex({ dbPath: path.join(prodDir, "index.sqlite"), embedder, queryEmbedMs: QEMB });
	const harnessIndex = new BrainIndex({ dbPath: path.join(harnessDir, "index.sqlite"), embedder, queryEmbedMs: QEMB });
	const harness = new HarnessIndex(harnessIndex, items, removals);

	const libRepo = manifest.repos.library?.dst ?? "";
	const libCommits = firstParent(libRepo, "HEAD");
	const libSeen = firstSeen(libRepo, libCommits);
	const docRepos = Object.entries(manifest.docRepos).map(([id, r]) => {
		const repo = manifest.repos[`docs:${id}`]?.dst ?? "";
		const commits = firstParent(repo, r.ref);
		return { id, repo, commits, seen: firstSeen(repo, commits), keep: globKeep(r.docs), docs: r.docs, root: path.join(docsRoot, id) };
	});
	for (const d of docRepos) ensurePrivateDir(d.root);
	const service = new ContextService({
		index: prodIndex,
		lib: new Library({ root: ensurePrivateDir(libDir), stateDir: ensurePrivateDir(path.join(prodDir, "library-state")) }),
		agentFolder: "PM",
		sessionsDirs: [sessDir],
		projects: Object.fromEntries(docRepos.map(d => [d.id, { path: d.root, docs: d.docs }])),
		currentProject: PROJECT,
	});
	const projectRoot = fs.realpathSync(docRepos.find(d => d.id === PROJECT)?.root ?? "");

	// As-of times: five owner-message boundaries spread over the window, then the final state.
	const owners = queries.map(q => q.now).sort((a, b) => Date.parse(a) - Date.parse(b));
	const intermediate = [1, 2, 3, 4, 5].map(k => owners[Math.floor((k * owners.length) / 6)] as string);
	const lastAvail = items.reduce((m, i) => Math.max(m, Date.parse(i.availableAt), ...(i.unit?.copies ?? []).map(c => Date.parse(c.availableAt))), 0);
	const final = new Date(lastAvail + 1000).toISOString();
	const asOfs = [...intermediate, final];

	const sessionIdOf = Object.fromEntries(sessions.map(s => [s.role, s.sessionId]));
	const results: Record<string, unknown>[] = [];
	const c13: Record<string, { checked: number; failed: number; examples: string[] }> = {};
	const sentinel = (name: string, ok: boolean, example: string) => {
		const s = (c13[name] ??= { checked: 0, failed: 0, examples: [] });
		s.checked++;
		if (!ok) {
			s.failed++;
			if (s.examples.length < 5) s.examples.push(example);
		}
	};
	const blockAvail = new Map(blocks.map(b => [b.id, b.availableAt]));
	const copyAvail = new Map<string, string>();
	for (const it of items) for (const c of it.unit?.copies ?? []) copyAvail.set(c.id, c.availableAt);
	const timing: Record<string, number> = {};

	for (const t of asOfs) {
		const t0 = performance.now();
		for (const f of manifest.files.filter(x => x.role === "old-pm" || x.role === "pm-v2")) cutSession(f.dst, path.join(sessDir, `${f.role}.jsonl`), t, projectRoot);
		const lc = commitAt(libCommits, t);
		if (lc) materialize(libRepo, lc.sha, libDir, () => true, libSeen);
		else fs.rmSync(libDir, { recursive: true, force: true }), ensurePrivateDir(libDir);
		for (const d of docRepos) {
			const c = commitAt(d.commits, t);
			if (c) materialize(d.repo, c.sha, d.root, d.keep, d.seen);
			else fs.rmSync(d.root, { recursive: true, force: true }), ensurePrivateDir(d.root);
		}
		await service.reconcile();
		await prodIndex.embedded();
		await service.reconcile(); // backfill pass (vectors missing after a failed batch)
		await prodIndex.embedded();
		const t1 = performance.now();
		await harness.advance(t);
		const t2 = performance.now();
		const missingVectors = (db: string) => {
			const d = new Database(db, { readonly: true });
			try {
				return d.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM units u WHERE u.embed = 1 AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.rowid = u.rowid AND v.hash = u.hash)").get()?.n ?? -1;
			} finally {
				d.close();
			}
		};
		const missing = { prod: missingVectors(path.join(prodDir, "index.sqlite")), harness: missingVectors(path.join(harnessDir, "index.sqlite")) };
		timing[`build:${t}`] = Math.round(t1 - t0);
		timing[`harness:${t}`] = Math.round(t2 - t1);

		// The asking conversation at t: the newest session that exists at t; its in-view start: the
		// kept point of its latest compaction written before t.
		const v2Start = items.flatMap(i => (i.unit?.copies ?? []).filter(c => c.id.startsWith(`s:${sessionIdOf["pm-v2"]}/`)).map(c => Date.parse(c.availableAt))).reduce((m, x) => Math.min(m, x), Number.POSITIVE_INFINITY);
		const asking = Date.parse(t) > v2Start ? "pm-v2" : "old-pm";
		let since: string | undefined;
		for (const k of keptPoints) if (before(k.writtenAt, t)) since = k.keptTime;
		let identical = 0;
		let differ = 0;
		const diffs: unknown[] = [];
		for (const q of queries) {
			for (const mode of ["auto", "manual"] as const) {
				const cfg = mode === "auto" ? AUTO : MANUAL;
				const sq: SearchQuery = { text: q.text, project: PROJECT, limit: cfg.limit };
				if (mode === "auto") {
					sq.auto = true;
					sq.excludeSessionId = sessionIdOf[asking] ?? "";
					if (since) sq.excludeSessionSince = since;
				}
				const prodItems = await service.search(sq, cfg.budget);
				const harnessItems = await harness.search(sq);
				const a = formatBundle(prodItems, cfg.budget);
				const b = formatBundle(harnessItems, cfg.budget);
				if (a === b) identical++;
				else {
					differ++;
					if (diffs.length < 20) diffs.push({ q: q.queryId, mode, prod: prodItems.map(i => i.ref), harness: harnessItems.map(i => i.ref) });
				}
				// C13 on the harness bundle (what the replay serves).
				const refs = harnessItems.map(i => i.ref);
				for (const r of refs) {
					const it = harness.itemOf(r);
					const avail = copyAvail.get(r) ?? it?.availableAt ?? "";
					sentinel("future-never-retrieved", !!it && before(avail, t), `${q.queryId}@${t}: ${r} available ${avail}`);
					if (it?.unit?.source === "session") sentinel("partial-exchange-never-visible", before(blockAvail.get(it.blockId) ?? "", t), `${q.queryId}@${t}: ${r} block ${it.blockId}`);
				}
				const keys = harnessItems.flatMap(i => {
					const it = harness.itemOf(i.ref);
					return it?.unit?.source === "session" ? [it.canonicalKey] : [];
				});
				sentinel("copies-deduplicated", new Set(keys).size === keys.length, `${q.queryId}@${t}: ${keys.join(",")}`);
			}
		}
		results.push({ asOf: t, missingVectors: missing, asking, excludeSessionSince: since ?? null, libraryCommit: lc?.sha ?? null, identical, differ, diffs });
		console.log(`${t}: identical ${identical}, differ ${differ}, missing vectors ${JSON.stringify(missing)} (build ${timing[`build:${t}`]} ms, harness ${timing[`harness:${t}`]} ms)`);
	}

	// C13 extra probes on the final state: removed doc versions are gone, edited library notes show their latest text.
	const finalT = final;
	const removedIds = new Set(removals.filter(r => before(r.at, finalT)).map(r => r.id));
	const latest = new Map<string, D2Item>();
	for (const it of items) if (it.unit?.source !== "session" && before(it.availableAt, finalT)) latest.set(it.id, it);
	const edited = [...latest.values()].filter(it => items.filter(x => x.id === it.id).length > 1 && !removedIds.has(it.id)).slice(0, 25);
	for (const it of edited) {
		const sq: SearchQuery = { text: it.title, project: PROJECT, limit: 12, includeInactive: true };
		const got = await harness.search(sq);
		const hit = got.find(g => g.ref === it.id);
		if (hit) sentinel("edit-reflected", harness.itemOf(it.id)?.version === it.version, `${it.id}`);
	}
	for (const id of [...removedIds].slice(0, 26)) {
		const old = items.find(x => x.id === id);
		if (!old || latest.get(id) && !removedIds.has(id)) continue;
		const reappeared = items.some(x => x.id === id && Date.parse(x.availableAt) > Date.parse(removals.find(r => r.id === id)?.at ?? ""));
		if (reappeared) continue;
		const got = await harness.search({ text: old.title, project: old.project || PROJECT, limit: 12 });
		const prod = await service.search({ text: old.title, project: old.project || PROJECT, limit: 12 }, 12_000);
		sentinel("delete-reflected", !got.some(g => g.ref === id) && !prod.some(g => g.ref === id), `${id}`);
	}

	// Mid-exchange probe (harness only): an as-of inside the longest multi-entry block after the final
	// intermediate; none of that block's items may be retrievable.
	const sessionItemsByBlock = new Map<string, D2Item[]>();
	for (const it of items) if (it.unit?.source === "session") sessionItemsByBlock.set(it.blockId, [...(sessionItemsByBlock.get(it.blockId) ?? []), it]);
	const midHarness = new HarnessIndex(new BrainIndex({ dbPath: path.join(harnessDir, "mid.sqlite"), embedder, queryEmbedMs: QEMB }), items, removals);
	const candidatesMid = blocks
		.filter(b => (sessionItemsByBlock.get(b.id)?.length ?? 0) >= 6 && Date.parse(b.start) > Date.parse(intermediate[2] as string))
		.slice(0, 3);
	for (const b of candidatesMid) {
		const its = sessionItemsByBlock.get(b.id) ?? [];
		const mid = its[Math.floor(its.length / 2)] as D2Item;
		const tMid = new Date(Date.parse(mid.mentionedAt) + 1).toISOString();
		await midHarness.advance(tMid);
		for (const it of its.filter(x => x.kind === "owner" || x.kind === "agent").slice(0, 4)) {
			const got = await midHarness.search({ text: it.text.slice(0, 2000), project: PROJECT, limit: 12 });
			sentinel("partial-exchange-never-visible:mid-block", !got.some(g => midHarness.itemOf(g.ref)?.blockId === b.id), `${b.id}@${tMid}`);
		}
	}
	sentinel("branch-rewind-respected (no rewinds in the real corpus; fixture tests in harness)", removals.every(r => r.reason !== "branch-rewind"), "rewind removal present");
	const libRemovals = removals.filter(r => r.reason === "library-removal").length;

	const report = {
		ranAt: new Date().toISOString(),
		asOfs,
		queries: queries.length,
		modes: ["auto", "manual"],
		results,
		c11: { comparisons: results.reduce((s, r) => s + (r.identical as number) + (r.differ as number), 0), differ: results.reduce((s, r) => s + (r.differ as number), 0) },
		c13,
		libraryRemovalsInCorpus: libRemovals,
		embedCache: { hits: embedder.hits, misses: embedder.misses },
		timing,
	};
	writePrivate(path.join(out, "c11-c13.json"), JSON.stringify(report, null, 1));
	console.log(JSON.stringify({ c11: report.c11, c13, embedCache: report.embedCache }, null, 1));
	prodIndex.close();
	harnessIndex.close();
	midHarness.index.close();
	await embedder.close();
	process.exit(0);
}
