import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { libraryUnits } from "../../src/brain/adapters";
import { BrainIndex } from "../../src/brain/index";
import type { Embedder, UnitDraft } from "../../src/core/types";
import { ConceptEmbedder, DirLibrary, removeTempDirs, tempDir } from "./brain-fixtures";

const open: BrainIndex[] = [];
afterAll(removeTempDirs);
afterEach(() => {
	for (const i of open.splice(0)) i.close();
});

function newIndex(embedder: Embedder | null = null, extra: { queryEmbedMs?: number } = {}): { index: BrainIndex; dbPath: string } {
	const dbPath = path.join(tempDir("brain-index"), "state", "pm.sqlite");
	const index = new BrainIndex({ dbPath, embedder, ...extra });
	open.push(index);
	return { index, dbPath };
}

function note(id: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft {
	return { id: `l:${id}.md`, source: "library", path: `${id}.md`, kind: "note", title: id, text, embed: true, ...extra };
}

const ids = (hits: { unit: { id: string } }[]) => hits.map(h => h.unit.id);

describe("BrainIndex keyword search", () => {
	test("an exact identifier is found through the trigram table", async () => {
		const { index } = newIndex();
		await index.upsert([
			note("mr", "Merge request !36 fixes the login bug"),
			note("count", "We have 36 open issues this week"),
			note("ops", "The acme/ReviewOps33-pipeline failed on the shared runner"),
		]);
		const bang = await index.search({ text: "!36" });
		expect(ids(bang)[0]).toBe("l:mr.md");
		// A fragment of an identifier is no word, only a substring: trigrams find it.
		const frag = await index.search({ text: "Ops33" });
		expect(ids(frag)).toEqual(["l:ops.md"]);
		expect(frag[0]?.via).toEqual(["keyword"]);
	});

	test("words match across inflections (porter stemming)", async () => {
		const { index } = newIndex();
		await index.upsert([note("nightly", "The migrations were running nightly"), note("other", "Unrelated text about lunch")]);
		expect(ids(await index.search({ text: "migration run" }))).toEqual(["l:nightly.md"]);
	});

	test("tool output longer than 8k characters stays out of the trigram table; other units keep up to 20k", async () => {
		const { index } = newIndex();
		const text = `${"log line ".repeat(1000)}ZQ-4711`;
		await index.upsert([
			{ id: "s:x/t", source: "session", path: "/x.jsonl", kind: "tool", title: "bash output", text, embed: false },
			{ id: "s:x/a", source: "session", path: "/x.jsonl", kind: "agent", title: "Agent", text, embed: false },
		]);
		expect(ids(await index.search({ text: "Q-471" }))).toEqual(["s:x/a"]);
	});

	test("a query of stopwords and punctuation finds nothing and does not throw", async () => {
		const { index } = newIndex();
		await index.upsert([note("a", "the and of what why")]);
		expect(await index.search({ text: `what "is" (the) * OR - ?` })).toEqual([]);
	});
});

describe("BrainIndex vectors and fusion", () => {
	test("a paraphrase with no shared words is found by vector and ranks above weaker matches", async () => {
		const emb = new ConceptEmbedder();
		const { index } = newIndex(emb);
		await index.upsert([
			note("policy", "Code review always goes to a different model family than the author."),
			note("release", "Release checklist before we deploy to staging."),
			note("food", "Friday lunch is pizza."),
		]);
		await index.embedded();
		const hits = await index.search({ text: "why did we stop letting Claude check Claude's own work?" });
		expect(ids(hits)).toEqual(["l:policy.md", "l:release.md"]);
		expect(hits[0]?.via).toEqual(["vector"]);
	});

	test("reciprocal rank fusion adds keyword and vector ranks; ties break by id; order is stable", async () => {
		const emb = new ConceptEmbedder();
		const units = [
			note("b-both", "Review the deploy pipeline"),
			note("a-twin", "Review notes"),
			note("c-twin", "Review notes"),
			note("d-vec", "Audit and critique"),
		];
		const first = newIndex(emb).index;
		await first.upsert(units);
		await first.embedded();
		const second = newIndex(emb).index;
		await second.upsert([...units].reverse());
		await second.embedded();
		const q = { text: "review deploy" };
		const a = await first.search(q);
		const b = await second.search(q);
		expect(ids(a)).toEqual(ids(b));
		expect(a.map(h => h.score)).toEqual(b.map(h => h.score));
		// b-both is first in both lists: 1/61 + 1/61.
		expect(a[0]?.unit.id).toBe("l:b-both.md");
		expect(a[0]?.score).toBeCloseTo(2 / 61, 12);
		expect(a[0]?.via).toEqual(["keyword", "vector"]);
		// The two identical notes tie and come in id order.
		const twins = ids(a).filter(id => id.includes("twin"));
		expect(twins).toEqual(["l:a-twin.md", "l:c-twin.md"]);
		expect(ids(await first.search(q))).toEqual(ids(a));
	});

	test("a unit queued while a drain is finishing still gets its vector before embedded() resolves", async () => {
		// The late upsert lands k microtasks after the last batch's embeddings resolve, which covers the
		// gap between the drain's last look at its queue and its cleanup.
		for (let k = 0; k < 12; k++) {
			const inner = new ConceptEmbedder();
			const gate = Promise.withResolvers<void>();
			let called = Promise.withResolvers<void>();
			const gated: Embedder = {
				model: inner.model,
				async embed(texts, role) {
					called.resolve();
					await gate.promise;
					return inner.embed(texts, role);
				},
				close: () => inner.close(),
			};
			const { index, dbPath } = newIndex(gated);
			await index.upsert([note("first", "Review the deploy pipeline")]);
			await called.promise;
			called = Promise.withResolvers<void>();
			gate.resolve();
			for (let i = 0; i < k; i++) await null;
			await index.upsert([note("late", "Audit and critique")]);
			await index.embedded();
			const db = new Database(dbPath, { readonly: true });
			try {
				expect({ k, ...db.query<{ n: number }, []>("SELECT count(*) AS n FROM vectors").get() }).toEqual({ k, n: 2 });
			} finally {
				db.close();
			}
		}
	});

	test("an unchanged upsert does not re-embed; a text change re-embeds only that unit; a state change re-embeds nothing", async () => {
		const emb = new ConceptEmbedder();
		const { index } = newIndex(emb);
		const two = note("two", "Deploy pipeline");
		const three = note("three", "Cluster migration", { kind: "memory", state: "active" });
		const units = [note("one", "Review policy"), two, three];
		expect(await index.upsert(units)).toEqual({ added: 3, updated: 0, unchanged: 0 });
		await index.embedded();
		const after = emb.texts.length;
		expect(after).toBe(3);
		expect(await index.upsert(units)).toEqual({ added: 0, updated: 0, unchanged: 3 });
		await index.embedded();
		expect(emb.texts.length).toBe(after);
		await index.upsert([{ ...two, text: "Deploy pipeline, now with canaries" }]);
		await index.embedded();
		expect(emb.texts.length).toBe(after + 1);
		expect(emb.texts.at(-1)).toContain("canaries");
		expect(await index.upsert([{ ...three, state: "withdrawn" }])).toEqual({ added: 0, updated: 1, unchanged: 0 });
		await index.embedded();
		expect(emb.texts.length).toBe(after + 1);
		expect(index.unit("l:three.md")?.state).toBe("withdrawn");
	});

	test("when the embedder fails, vectors stay absent and keyword search still works", async () => {
		const emb = new ConceptEmbedder();
		emb.fail = true;
		const { index } = newIndex(emb);
		await index.upsert([note("policy", "Code review goes to another model family")]);
		await index.embedded();
		emb.fail = false;
		const hits = await index.search({ text: "review" });
		expect(ids(hits)).toEqual(["l:policy.md"]);
		expect(hits[0]?.via).toEqual(["keyword"]);
		expect(index.missingVectors(10)).toEqual([]);
	});

	test("a query embedding that does not arrive in time is skipped", async () => {
		const slow: Embedder = { model: "slow", embed: () => new Promise(() => {}), close: async () => {} };
		const { index } = newIndex(slow, { queryEmbedMs: 30 });
		await index.upsert([note("x", "Deploy pipeline", { embed: false })]);
		const t0 = performance.now();
		expect(ids(await index.search({ text: "deploy" }))).toEqual(["l:x.md"]);
		expect(performance.now() - t0).toBeLessThan(1000);
	});
});

describe("BrainIndex links, memory states and projects", () => {
	function library() {
		const root = tempDir("brain-lib");
		const lib = new DirLibrary(root);
		const unitsOf = (...rels: string[]) => rels.flatMap(r => libraryUnits(lib, r, "PM"));
		return { lib, unitsOf };
	}

	test("a superseded memory leads to the memory that replaced it and the session note about it", async () => {
		const { lib, unitsOf } = library();
		lib.write(
			"PM/Memory/2026-12-02 review by same family.md",
			{ id: "m-1", kind: "decision", basis: "owner-explicit", state: "superseded", scope: "all", superseded_by: "[[2026-12-11 review by another family]]" },
			"Reviews stay inside one vendor lineage.",
		);
		lib.write(
			"PM/Memory/2026-12-11 review by another family.md",
			{ id: "m-2", kind: "decision", basis: "owner-explicit", state: "active", scope: "all", supersedes: ["[[2026-12-02 review by same family]]"] },
			"Code review goes to a different model family than the author.\n\nWhy: shared blind spots.",
		);
		lib.write("PM/Sessions/2026-12-11 Review policy (abcd1234).md", null, "Policy changed today, see [[2026-12-11 review by another family]].");
		lib.write("PM/Sessions/2026-12-01 Lunch (ffff0000).md", null, "Pizza on Friday.");
		const { index } = newIndex();
		await index.upsert(
			unitsOf(
				"PM/Memory/2026-12-02 review by same family.md",
				"PM/Memory/2026-12-11 review by another family.md",
				"PM/Sessions/2026-12-11 Review policy (abcd1234).md",
				"PM/Sessions/2026-12-01 Lunch (ffff0000).md",
			),
		);
		const current = await index.search({ text: "vendor lineage" });
		expect(ids(current)).toEqual([
			"l:PM/Memory/2026-12-11 review by another family.md",
			"l:PM/Sessions/2026-12-11 Review policy (abcd1234).md",
		]);
		expect(current.every(h => h.via.includes("link"))).toBe(true);
		const history = ids(await index.search({ text: "vendor lineage", includeInactive: true }));
		expect(history[0]).toBe("l:PM/Memory/2026-12-02 review by same family.md");
		expect(history).toContain("l:PM/Memory/2026-12-11 review by another family.md");
		expect(ids(await index.search({ text: "vendor lineage", expand: false }))).toEqual(["l:PM/Memory/2026-12-11 review by another family.md"]);
	});

	test("withdrawn and candidate memories are excluded unless history is asked for", async () => {
		const { lib, unitsOf } = library();
		const fm = (state: string) => ({ id: `m-${state}`, kind: "routine", basis: "observed", state, scope: "all" });
		lib.write("PM/Memory/withdrawn.md", fm("withdrawn"), "Deploys happen on Fridays.");
		lib.write("PM/Memory/candidate.md", fm("candidate"), "Deploys happen at noon.");
		const { index } = newIndex();
		await index.upsert(unitsOf("PM/Memory/withdrawn.md", "PM/Memory/candidate.md"));
		expect(await index.search({ text: "deploys" })).toEqual([]);
		expect(ids(await index.search({ text: "deploys", includeInactive: true })).sort()).toEqual(["l:PM/Memory/candidate.md", "l:PM/Memory/withdrawn.md"]);
	});

	test("another project's units never appear, not even through links; 'all' and unprojected units do", async () => {
		const { lib, unitsOf } = library();
		const mem = (scope: string) => ({ id: `m-${scope}`, kind: "decision", basis: "owner-explicit", state: "active", scope });
		lib.write("PM/Memory/globex canary.md", mem("project:globex"), "Globex deploys go out as canaries.");
		lib.write("PM/Memory/acme blue green.md", { ...mem("project:acme-api"), about: ["[[globex canary]]"] }, "Acme deploys are blue-green.");
		lib.write("PM/Memory/rollback.md", mem("all"), "Every deploy needs a rollback plan.");
		lib.write("_shared/Deploy checklist.md", null, "Deploy checklist: tag, notes, rollback.");
		lib.write("PM/Projects/globex/Overview.md", null, "Globex deploy runbook.");
		const { index } = newIndex();
		await index.upsert(
			unitsOf("PM/Memory/globex canary.md", "PM/Memory/acme blue green.md", "PM/Memory/rollback.md", "_shared/Deploy checklist.md", "PM/Projects/globex/Overview.md"),
		);
		await index.upsert([
			{ id: "s:sid/e1", source: "session", path: "/s.jsonl", kind: "owner", project: "globex", title: "Owner", text: "the globex deploy failed", embed: true },
		]);
		const got = ids(await index.search({ text: "deploy", project: "acme-api" })).sort();
		expect(got).toEqual(["l:PM/Memory/acme blue green.md", "l:PM/Memory/rollback.md", "l:_shared/Deploy checklist.md"]);
		const all = ids(await index.search({ text: "deploy" }));
		expect(all).toContain("l:PM/Memory/globex canary.md");
		expect(all).toContain("s:sid/e1");
	});

	test("sources and kinds filters", async () => {
		const { index } = newIndex();
		await index.upsert([
			note("n", "release train"),
			{ id: "s:x/1", source: "session", path: "/x.jsonl", kind: "tool", title: "bash output", text: "release train log", embed: false },
			{ id: "s:x/2", source: "session", path: "/x.jsonl", kind: "owner", title: "Owner", text: "release train when?", embed: true },
		]);
		expect(ids(await index.search({ text: "release train", sources: ["session"] })).sort()).toEqual(["s:x/1", "s:x/2"]);
		expect(ids(await index.search({ text: "release train", kinds: ["owner"] }))).toEqual(["s:x/2"]);
	});

	test("the asking conversation's own messages are left out before ranking, also when reached through a link", async () => {
		const emb = new ConceptEmbedder();
		const { index } = newIndex(emb);
		const said = (sid: string, ts: string, text: string): UnitDraft => ({
			id: `s:${sid}/e1`,
			source: "session",
			path: `/${sid}.jsonl`,
			kind: "owner",
			title: "Owner",
			ts,
			text,
			embed: true,
		});
		await index.upsert([
			said("cur", "2026-12-11T10:00:00.000Z", "Deploy the canary"),
			{ ...said("cur", "2026-12-11T10:05:00.000Z", "Deploy the canary to staging first"), id: "s:cur/e2" },
			said("curious", "2026-12-11T10:06:00.000Z", "Deploy the canary at night after the backup"),
			said("old", "2026-12-10T09:00:00.000Z", "Deploy the canary as we did last week"),
			note("rollback", "Rollback plan approved", { links: [["source", "session:cur/e2"]] }),
		]);
		await index.embedded();
		const top = ids(await index.search({ text: "deploy canary", limit: 2, excludeSessionId: "cur" }));
		expect(top.sort()).toEqual(["s:curious/e1", "s:old/e1"]);
		const since = ids(await index.search({ text: "deploy canary", excludeSessionId: "cur", excludeSessionSince: "2026-12-11T10:03:00Z" }));
		expect(since.sort()).toEqual(["s:cur/e1", "s:curious/e1", "s:old/e1"]);
		expect(ids(await index.search({ text: "rollback approved" }))).toEqual(["l:rollback.md", "s:cur/e2"]);
		expect(ids(await index.search({ text: "rollback approved", excludeSessionId: "cur" }))).toEqual(["l:rollback.md"]);
		const byVector = await index.search({ text: "release", excludeSessionId: "cur" });
		expect(byVector.every(h => h.via.join() === "vector")).toBe(true);
		expect(ids(byVector).sort()).toEqual(["s:curious/e1", "s:old/e1"]);
	});

	test("a copied conversation's messages are one result each, and copies of messages in view are left out too", async () => {
		const { index } = newIndex();
		const said = (sid: string, eid: string, ts: string, text: string): UnitDraft => ({
			id: `s:${sid}/${eid}`,
			source: "session",
			path: `/${sid}.jsonl`,
			kind: "owner",
			title: "Owner",
			ts,
			text,
			embed: true,
		});
		const early = "2026-12-11T10:00:00.000Z";
		const late = "2026-12-11T10:05:00.000Z";
		await index.upsert([
			// "fork" is an older copy of "cur": same entry ids and times.
			said("cur", "e1", early, "Deploy the canary"),
			said("cur", "e2", late, "Deploy the canary to staging first"),
			said("fork", "e1", early, "Deploy the canary"),
			said("fork", "e2", late, "Deploy the canary to staging first"),
			// Same entry id, another time: another message.
			said("old", "e1", "2026-12-10T09:00:00.000Z", "Deploy the canary as we did last week"),
		]);
		const all = ids(await index.search({ text: "deploy canary" }));
		expect(all).toHaveLength(3);
		expect(all.filter(id => id.endsWith("/e1") && !id.startsWith("s:old/"))).toHaveLength(1);
		expect(all.filter(id => id.endsWith("/e2"))).toHaveLength(1);
		expect(all).toContain("s:old/e1");

		// e2 is in the asking conversation's view: neither copy comes back. e1 is not: one result, its own copy.
		const recall = ids(await index.search({ text: "deploy canary", excludeSessionId: "cur", excludeSessionSince: "2026-12-11T10:03:00Z" }));
		expect(recall.sort()).toEqual(["s:cur/e1", "s:old/e1"]);
		// Copies do not take up places: two results are two messages.
		const message = (id: string) => (id.startsWith("s:old/") ? "old" : id.slice(id.indexOf("/") + 1));
		expect(new Set(ids(await index.search({ text: "deploy canary", limit: 2 })).map(message)).size).toBe(2);
		// The whole conversation excluded: its copies everywhere are too.
		expect(ids(await index.search({ text: "deploy canary", excludeSessionId: "cur" }))).toEqual(["s:old/e1"]);
	});
});

describe("BrainIndex automatic recall (auto)", () => {
	const unit = (id: string, kind: string, text: string, extra: Partial<UnitDraft> = {}): UnitDraft => ({
		id,
		source: "session",
		path: `/${id.slice(2, id.indexOf("/"))}.jsonl`,
		kind,
		title: kind,
		text,
		embed: false,
		...extra,
	});
	/** Messages whose words (work, item, ready, get, going) occur almost everywhere. */
	const filler = (n: number): UnitDraft[] =>
		Array.from({ length: n }, (_, i) => unit(`s:f/e${String(i).padStart(2, "0")}`, i % 2 ? "agent" : "owner", `work item ${i} is ready, get going`));

	test("a weak keyword match recalls nothing; a strong one is recalled; without auto both are found", async () => {
		const { index } = newIndex();
		await index.upsert([
			...filler(20),
			unit("s:k/e1", "owner", "Rotate the kestrel webhook token on the zephyr runner"),
			unit("s:k/e2", "agent", "Friday lunch plans: pizza at the usual place"),
		]);
		// Acknowledgement: its words are in nearly every unit.
		const chat = "great! so are you ready to get to work?";
		expect((await index.search({ text: chat })).length).toBeGreaterThan(0);
		expect(await index.search({ text: chat, auto: true })).toEqual([]);
		// No unit holds most of the query: kestrel is a quarter of it, lunch/plans/friday three quarters.
		const partial = "kestrel lunch plans friday";
		expect(ids(await index.search({ text: partial })).sort()).toEqual(["s:k/e1", "s:k/e2"]);
		expect(await index.search({ text: partial, auto: true })).toEqual([]);
		expect(ids(await index.search({ text: "when do we rotate the kestrel webhook token?", auto: true }))).toEqual(["s:k/e1"]);
	});

	test("at equal match the owner, the agent and memories outrank docs and tool output; in-view messages stay out", async () => {
		const { index } = newIndex();
		const text = "Rotate the kestrel webhook token on the zephyr runner";
		await index.upsert([
			...filler(24),
			unit("s:a/t1", "tool", text),
			unit("s:b/o1", "owner", text),
			unit("s:c/a1", "agent", text),
			note("m1", text, { kind: "memory", state: "active" }),
			{ id: "d:acme/docs/runbook.md", source: "doc", path: "docs/runbook.md", kind: "doc", project: "acme", title: "runbook", text, embed: false },
		]);
		const q = { text: "kestrel webhook token rotation on zephyr", limit: 5 };
		// Plain search: equal keyword ranks, ties by id, so the tool output comes before the owner and the agent.
		const plain = ids(await index.search(q));
		expect(plain.indexOf("s:a/t1")).toBeLessThan(plain.indexOf("s:b/o1"));
		const auto = ids(await index.search({ ...q, auto: true }));
		expect(auto).toEqual(["l:m1.md", "s:b/o1", "s:c/a1", "d:acme/docs/runbook.md", "s:a/t1"]);
		expect(ids(await index.search({ ...q, auto: true, excludeSessionId: "b" }))).not.toContain("s:b/o1");
	});

	test("a weak vector match is dropped and links are not followed", async () => {
		const emb = new ConceptEmbedder();
		const { index } = newIndex(emb);
		await index.upsert([
			note("all", "Review the deploy of the cluster at lunch", { links: [["source", "session:s/e1"]] }),
			note("audit", "Audit notes"),
			{ id: "s:s/e1", source: "session", path: "/s.jsonl", kind: "owner", title: "Owner", text: "Pizza", embed: false },
		]);
		await index.embedded();
		// Cosine 1 for "all"; 0.5 for "audit" (one of four concepts), above the plain floor only.
		const q = { text: "review deploy cluster lunch" };
		expect(ids(await index.search(q)).sort()).toEqual(["l:all.md", "l:audit.md", "s:s/e1"]);
		const auto = await index.search({ ...q, auto: true });
		expect(ids(auto)).toEqual(["l:all.md"]);
		expect(auto[0]?.via).toEqual(["keyword", "vector"]);
	});
});

describe("BrainIndex storage", () => {
	test("replacePath removes units that are no longer in the source", async () => {
		const { index } = newIndex();
		const a = note("doc", "Alpha section", { id: "l:doc.md" });
		const b = note("doc", "Beta section", { id: "l:doc.md#Beta", anchor: "Beta", title: "doc#Beta" });
		await index.replacePath("library", "doc.md", [a, b]);
		const r = await index.replacePath("library", "doc.md", [a]);
		expect(r).toEqual({ added: 0, updated: 0, unchanged: 1, removed: 1 });
		expect(index.unit("l:doc.md#Beta")).toBeUndefined();
		expect(await index.search({ text: "beta" })).toEqual([]);
		await expect(index.replacePath("library", "other.md", [a])).rejects.toThrow("belongs to library:doc.md");
	});

	test("replacePath with a project leaves the same doc path of another project alone", async () => {
		const { index } = newIndex();
		const doc = (project: string): UnitDraft => ({
			id: `d:${project}/README.md`,
			source: "doc",
			path: "README.md",
			kind: "doc",
			project,
			title: "README.md",
			text: `${project} readme`,
			embed: false,
		});
		await index.replacePath("doc", "README.md", [doc("acme-api")], "acme-api");
		await index.replacePath("doc", "README.md", [doc("globex")], "globex");
		expect((await index.replacePath("doc", "README.md", [], "acme-api")).removed).toBe(1);
		expect(index.unit("d:globex/README.md")?.project).toBe("globex");
	});

	test("the file is private and an index of another schema version is rebuilt empty", async () => {
		const { index, dbPath } = newIndex();
		await index.upsert([note("x", "keep me")]);
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
		index.close();
		const raw = new Database(dbPath);
		raw.run("PRAGMA user_version = 999");
		raw.close();
		const again = new BrainIndex({ dbPath });
		open.push(again);
		expect(again.unit("l:x.md")).toBeUndefined();
		await again.upsert([note("y", "fresh start")]);
		expect(ids(await again.search({ text: "fresh" }))).toEqual(["l:y.md"]);
	});

	test("units keep their metadata and links", async () => {
		const { index } = newIndex();
		await index.upsert([
			note("m", "Statement", {
				kind: "memory",
				memoryKind: "lesson",
				state: "active",
				scope: "project:acme-api",
				project: "acme-api",
				ts: "2026-12-11",
				links: [["about", "code-reviewer"]],
			}),
		]);
		const u = index.unit("l:m.md");
		expect(u).toMatchObject({ kind: "memory", memoryKind: "lesson", state: "active", scope: "project:acme-api", project: "acme-api", ts: "2026-12-11", chars: 9 });
		expect(u?.links).toEqual([["about", "code-reviewer"]]);
	});
});
