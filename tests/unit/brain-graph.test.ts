import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ADJ_WINDOW_MS, ENT_MAX_DF_SHARE, FAN_OUT, GRAPH_TABLES, type GraphDump, GraphStore, SEM_K, typedRelations } from "../../src/brain/graph";
import { BrainIndex } from "../../src/brain/index";
import type { BrainExperiments, Embedder, UnitDraft } from "../../src/core/types";
import { removeTempDirs, tempDir } from "./brain-fixtures";

const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

/** Bag-of-words embedder over six words: identical bags give identical vectors (cosine ties), others overlap a lot. */
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
class BagEmbedder implements Embedder {
	readonly model = "bag";
	async embed(texts: string[]): Promise<Float32Array[]> {
		return texts.map(t => {
			const v = new Float32Array(WORDS.length);
			for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
				const i = WORDS.indexOf(w);
				if (i >= 0) v[i] = (v[i] ?? 0) + 1;
			}
			return v;
		});
	}
	async close(): Promise<void> {}
}

const SESSION = "/sessions/one.jsonl";
const T0 = Date.parse("2026-12-11T10:00:00Z");

/** Entry number of a session unit id `s:one/eN`. */
const entryNo = (id: string) => Number(/\/e(\d+)$/.exec(id)?.[1] ?? Number.NaN);

/** Session entries: parent = previous entry; order = offset. */
const GRAPH_ALL = {
	ent: true,
	adj: true,
	sem: true,
	typed: true,
	position: (d: UnitDraft) => {
		if (d.source !== "session" || d.offset === undefined) return undefined;
		const n = entryNo(d.id);
		return n > 0 ? { order: d.offset, parent: `s:one/e${n - 1}` } : { order: d.offset };
	},
};

function newIndex(experiments?: BrainExperiments, embedder: Embedder | null = new BagEmbedder(), dbPath?: string): { index: BrainIndex; dbPath: string } {
	const file = dbPath ?? path.join(tempDir("brain-graph"), "state", "pm.sqlite");
	const index = new BrainIndex({ dbPath: file, embedder, ...(experiments ? { experiments } : {}) });
	open.push(index);
	return { index, dbPath: file };
}

function entry(n: number, text: string, minutes: number, kind = "agent", project?: string): UnitDraft {
	const d: UnitDraft = {
		id: `s:one/e${n}`,
		source: "session",
		path: SESSION,
		kind,
		title: kind === "owner" ? "Owner" : "Agent",
		text,
		embed: kind !== "tool",
		offset: n * 100,
		ts: new Date(T0 + minutes * 60_000).toISOString(),
	};
	if (project) d.project = project;
	return d;
}

function note(name: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft {
	return { id: `l:${name}.md`, source: "library", path: `${name}.md`, kind: "note", title: name, text, embed: true, ...extra };
}

function dump(dbPath: string): GraphDump {
	const db = new Database(dbPath, { readonly: true });
	try {
		return GraphStore.dump(db);
	} finally {
		db.close();
	}
}

function tables(dbPath: string): string[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
			.all()
			.map(r => r.name);
	} finally {
		db.close();
	}
}

/** Deterministic shuffle (LCG) so the incremental order differs from the rebuild order. */
function shuffled<T>(xs: readonly T[], seed: number): T[] {
	const out = [...xs];
	let s = seed;
	for (let i = out.length - 1; i > 0; i--) {
		s = (s * 1103515245 + 12345) % 2 ** 31;
		const j = s % (i + 1);
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

describe("graph tables exist only with the experiment", () => {
	test("an index without the graph experiment has production's schema; opening it without the experiment drops old graph tables", async () => {
		const prod = newIndex();
		await prod.index.upsert([note("a", "alpha beta ReleaseBoard")]);
		const production = tables(prod.dbPath);
		expect(production.some(t => t.startsWith("graph_"))).toBe(false);

		const g = newIndex({ graph: GRAPH_ALL });
		await g.index.upsert([note("a", "alpha beta ReleaseBoard")]);
		await g.index.embedded();
		expect(tables(g.dbPath).filter(t => !t.startsWith("graph_"))).toEqual(production);
		for (const t of GRAPH_TABLES) expect(tables(g.dbPath)).toContain(t);
		g.index.close();
		newIndex(undefined, new BagEmbedder(), g.dbPath);
		expect(tables(g.dbPath)).toEqual(production);
	});

	test("an index with units but no graph tables starts empty when opened with the experiment (no stale or partial tables)", async () => {
		const prod = newIndex();
		await prod.index.upsert([note("a", "alpha ReleaseBoard")]);
		prod.index.close();
		const g = newIndex({ graph: GRAPH_ALL }, new BagEmbedder(), prod.dbPath);
		expect(g.index.unit("l:a.md")).toBeUndefined();
	});

	test("graph maintenance leaves production search unchanged when the query reads no graph part", async () => {
		const units = [
			note("release", "alpha beta: the ReleaseBoard ships on Friday, see #12"),
			note("deploy", "gamma delta: deploy pipeline for ReleaseBoard"),
			entry(1, "alpha gamma: we decided to keep #12 open", 0, "owner"),
			entry(2, "delta: src/app.ts changed", 5),
			entry(3, "epsilon zeta tool output", 6, "tool"),
		];
		const prod = newIndex();
		const g = newIndex({ graph: GRAPH_ALL });
		await prod.index.upsert(units);
		await g.index.upsert(units);
		await Promise.all([prod.index.embedded(), g.index.embedded()]);
		for (const text of ["alpha ReleaseBoard", "delta pipeline", "#12", "zeta"]) {
			for (const auto of [false, true]) {
				const a = await prod.index.search({ text, auto });
				const b = await g.index.search({ text, auto, experiments: {} });
				expect(b).toEqual(a);
			}
		}
	});
});

describe("G-typed relations", () => {
	const key = (t: string) => t.toLowerCase();
	test("sources, closing pattern, reverts and supersession become predefined relations", () => {
		const rels = typedRelations(
			{
				text: 'Closes #12 and fixes group/app#13. This reverts commit 1a2b3c4d.\nRevert "Add the release board"\nReverts !34. Reverted VM is unrelated.',
				links: [
					["source", "gitlab:group/app#7"],
					["about", "gitlab:group/app!8"],
					["supersedes", "Old Decision"],
					["links-to", "gitlab:group/app#99"],
				],
			},
			key,
		);
		expect(rels).toEqual([
			["implements", "issue:12"],
			["implements", "issue:13"],
			["reverts", "commit:1a2b3c4d"],
			["reverts", "mr:34"],
			["reverts", "title:add the release board"],
			["sources", "issue:7"],
			["sources", "mr:8"],
			["supersedes", "unit:old decision"],
		]);
	});

	test("words alone are no relation", () => {
		expect(typedRelations({ text: "We fixed it and closed the window; the revert of the VM is pending." }, key)).toEqual([]);
	});
});

describe("rebuild from sources gives identical link tables", () => {
	test("incremental inserts, edits, time changes, vector drops and deletions end where a fresh build of the final units ends", async () => {
		const texts = ["alpha beta", "alpha beta", "alpha gamma", "beta gamma delta", "delta epsilon", "alpha", "zeta", "gamma delta", "alpha beta gamma"];
		const refs = ["#12", "src/app.ts", "ReleaseBoard", "release_board", "#40", "Closes #12", "This reverts commit 1a2b3c4d", "deploy-gate"];
		const session: UnitDraft[] = [];
		for (let n = 0; n < 60; n++) {
			// Gaps: every 7th entry comes 45 minutes after its predecessor (no time adjacency across it).
			const minutes = n * 3 + Math.floor(n / 7) * 45;
			const kind = n % 5 === 4 ? "tool" : n % 3 === 0 ? "owner" : "agent";
			session.push(entry(n, `${texts[n % texts.length]} ${refs[n % refs.length]} ${refs[(n * 3) % refs.length]}`, minutes, kind, n % 11 === 0 ? undefined : "p1"));
		}
		const library: UnitDraft[] = [];
		for (let n = 0; n < 15; n++) {
			const links: [string, string][] = n > 0 && n % 4 === 0 ? [["supersedes", `m${n - 1}`]] : [];
			if (n % 6 === 1) links.push(["source", `gitlab:group/app#${n}`]);
			library.push(note(`m${n}`, `${texts[(n * 2) % texts.length]} ${refs[n % refs.length]} Release Board notes`, { kind: "memory", ...(links.length ? { links } : {}) }));
		}

		const inc = newIndex({ graph: GRAPH_ALL });
		const settle = () => inc.index.embedded();
		for (const batch of [shuffled(session, 7).slice(0, 30), shuffled(library, 3), shuffled(session, 7).slice(30)]) {
			await inc.index.upsert(batch);
			await settle();
		}
		// Edits: new text (vector and keys change), new time (adjacency window), embed off (vector dropped).
		const edited = new Map<string, UnitDraft>();
		const put = (d: UnitDraft) => edited.set(d.id, d);
		put({ ...(session[2] as UnitDraft), text: "zeta zeta #77 NewThing" });
		put({ ...(session[9] as UnitDraft), text: "alpha beta" });
		put({ ...(session[20] as UnitDraft), ts: new Date(T0 + 500 * 60_000).toISOString() });
		put({ ...(session[13] as UnitDraft), embed: false });
		put({ ...(library[5] as UnitDraft), text: "gamma delta Fixes #12" });
		await inc.index.upsert([...edited.values()]);
		await settle();
		// Deletions: library files and session entries (replacePath with the remaining units).
		const finalLibrary = library.filter((_, n) => n % 5 !== 2).map(d => edited.get(d.id) ?? d);
		for (const d of library.filter((_, n) => n % 5 === 2)) await inc.index.replacePath("library", d.path, []);
		const finalSession = session.filter((_, n) => n % 9 !== 4).map(d => edited.get(d.id) ?? d);
		await inc.index.replacePath("session", SESSION, finalSession);
		await settle();

		const fresh = newIndex({ graph: GRAPH_ALL });
		await fresh.index.upsert([...finalSession, ...finalLibrary].reverse());
		await fresh.index.embedded();

		const a = dump(inc.dbPath);
		const b = dump(fresh.dbPath);
		for (const t of GRAPH_TABLES) expect(a[t].length).toBeGreaterThan(0);
		expect(a).toEqual(b);
		// Bounds: ≤ 3 adjacency links and ≤ k semantic neighbours per unit.
		const per = (rows: unknown[][]) => Math.max(...Object.values(Object.groupBy(rows, r => String(r[0]))).map(g => g?.length ?? 0));
		expect(per(a.graph_adj)).toBeLessThanOrEqual(3);
		expect(per(a.graph_sem)).toBeLessThanOrEqual(SEM_K);
	});
});

describe("G-adj is linear", () => {
	async function chain(n: number): Promise<{ ms: number; rows: unknown[][] }> {
		const { index, dbPath } = newIndex({ graph: { adj: true } }, null);
		// Every entry within one minute: an all-pairs window rule would link n² pairs.
		const units = shuffled(
			Array.from({ length: n }, (_, i) => entry(i, `entry ${i}`, i / n)),
			11,
		);
		const t = performance.now();
		for (let i = 0; i < units.length; i += 500) await index.upsert(units.slice(i, i + 500));
		const ms = performance.now() - t;
		index.close();
		return { ms, rows: dump(dbPath).graph_adj };
	}

	test("each unit links to its previous and next entry only, whatever the insertion order, and cost grows linearly", async () => {
		const small = await chain(1_000);
		const large = await chain(4_000);
		// Exactly the chain: 2(n − 1) rows, prev and next.
		expect(large.rows.length).toBe(2 * (4_000 - 1));
		const byUnit = Object.groupBy(large.rows, r => String(r[0]));
		for (const [id, rows] of Object.entries(byUnit)) {
			const n = entryNo(id);
			const want = [n > 0 ? `s:one/e${n - 1}` : undefined, n < 3_999 ? `s:one/e${n + 1}` : undefined].filter(Boolean).sort();
			expect((rows ?? []).map(r => r[1]).sort()).toEqual(want as string[]);
		}
		// 4× the units: quadratic work would take ~16× as long; allow generous noise.
		expect(large.ms / small.ms).toBeLessThan(8);
	}, 30_000);

	test("neighbours more than 30 minutes apart are not linked; the parent always is", async () => {
		const { index, dbPath } = newIndex({ graph: GRAPH_ALL }, null);
		const gap = ADJ_WINDOW_MS / 60_000 + 1;
		await index.upsert([entry(0, "a", 0), entry(1, "b", gap), entry(2, "c", gap + 1)]);
		expect(dump(dbPath).graph_adj).toEqual([
			["s:one/e1", "s:one/e0", "parent"],
			["s:one/e1", "s:one/e2", "next"],
			["s:one/e2", "s:one/e1", "parent"],
		]);
	});
});

describe("graph arm in search", () => {
	test("manual search reaches a unit that shares an entity key with a seed but matches the query neither by words nor by vector", async () => {
		const filler = Array.from({ length: 120 }, (_, i) => note(`f${i}`, `zeta filler ${i}`));
		const units = [note("seed", "alpha beta: the ReleaseBoard decision"), note("target", "epsilon: owner chose ReleaseBoard colours"), ...filler];
		const { index } = newIndex({ graph: GRAPH_ALL });
		await index.upsert(units);
		await index.embedded();
		const q = { text: "alpha beta decision", limit: 5, expand: false };
		const plain = await index.search({ ...q, experiments: {} });
		expect(plain.map(h => h.unit.id)).not.toContain("l:target.md");
		const graph = await index.search({ ...q, experiments: { graph: { ent: true } } });
		const hit = graph.find(h => h.unit.id === "l:target.md");
		expect(hit?.via).toEqual(["link"]);
		// The same query without the ent part reaches nothing new.
		const other = await index.search({ ...q, experiments: { graph: { adj: true, typed: true } } });
		expect(other.map(h => h.unit.id)).not.toContain("l:target.md");
	});

	test("a key held by more than 2 % of the scope's distinct units links nothing; copies count once", async () => {
		const n = 200;
		const filler = Array.from({ length: n }, (_, i) => note(`f${i}`, `zeta filler ${i}`));
		const holders = Math.floor(ENT_MAX_DF_SHARE * (n + 2)) + 1;
		const common = Array.from({ length: holders }, (_, i) => note(`c${i}`, `epsilon CommonKey ${i}`));
		const { index } = newIndex({ graph: { ent: true } });
		await index.upsert([note("seed", "alpha beta CommonKey"), ...common, ...filler]);
		await index.embedded();
		const hits = await index.search({ text: "alpha beta", limit: 5, expand: false, experiments: { graph: { ent: true } } });
		expect(hits.some(h => h.unit.id.startsWith("l:c"))).toBe(false);
	});

	test("graph candidates respect project isolation", async () => {
		const { index } = newIndex({ graph: GRAPH_ALL });
		await index.upsert([
			note("seed", "alpha beta KestrelPlan", { project: "p1" }),
			note("other", "epsilon KestrelPlan secret", { project: "p2" }),
			note("mine", "epsilon KestrelPlan budget", { project: "p1" }),
			...Array.from({ length: 150 }, (_, i) => note(`f${i}`, `zeta filler ${i}`)),
		]);
		await index.embedded();
		const hits = await index.search({ text: "alpha beta", project: "p1", limit: 10, expand: false, experiments: { graph: { ent: true } } });
		const ids = hits.map(h => h.unit.id);
		expect(ids).toContain("l:mine.md");
		expect(ids).not.toContain("l:other.md");
	});

	test("automatic recall: graph candidates only enter the gate, never pass it on the link alone", async () => {
		const filler = Array.from({ length: 120 }, (_, i) => note(`f${i}`, `zeta filler ${i}`));
		const { index } = newIndex({ graph: GRAPH_ALL });
		await index.upsert([note("seed", "alpha beta ReleaseBoard"), note("target", "epsilon ReleaseBoard colours"), ...filler]);
		await index.embedded();
		const hits = await index.search({ text: "alpha beta", auto: true, experiments: { graph: { ent: true } } });
		expect(hits.map(h => h.unit.id)).toEqual(["l:seed.md"]);
	});
});

describe("G-ent fan-out", () => {
	test("at most 200 units per key, nearest in time to the seed first", async () => {
		const holders = FAN_OUT + 50;
		const n = Math.ceil((holders + 1) / ENT_MAX_DF_SHARE) + 10;
		const units: UnitDraft[] = [note("seed", "alpha WideKey", { ts: new Date(T0).toISOString() })];
		for (let i = 0; i < holders; i++) units.push(note(`h${String(i).padStart(3, "0")}`, `WideKey holder ${i}`, { ts: new Date(T0 + (i + 1) * 60_000).toISOString(), embed: false }));
		for (let i = units.length; i < n; i++) units.push(note(`f${i}`, `filler ${i}`, { embed: false }));
		const { index, dbPath } = newIndex({ graph: { ent: true } });
		await index.upsert(units);
		await index.embedded();
		index.close();
		const db = new Database(dbPath, { readonly: true });
		try {
			const { store } = GraphStore.open(db, { vectors: () => new Map(), linkKey: k => k });
			const reached = store.candidates([{ id: "l:seed.md", cos: 1 }], { ent: true }, undefined, id => (id.startsWith("l:h") ? 1 : undefined), 1_000);
			expect(reached.length).toBe(FAN_OUT);
		} finally {
			db.close();
		}
	});
});
