import { describe, expect, test } from "bun:test";
import { buildFacts, type GitlabExport, stateAt, type Tracked } from "./eng.gitlab";
import { assignClusters, type BlockRef, splitClusters } from "./pm.clusters";
import type { D2Item } from "./pm.corpus";

const at = (h: number) => new Date(Date.UTC(2030, 0, 1, h)).toISOString();

function item(id: string, blockId: string, kind: D2Item["kind"], text: string, source: "session" | "library" = "session", availableAt = at(0)): D2Item {
	return { id, project: "harbor", kind, availableAt, mentionedAt: availableAt, order: [0, 0], canonicalKey: id, blockId, title: id, text, version: id, unit: { source, path: id }, cap: "none" };
}

describe("assignClusters / splitClusters (fictional corpus)", () => {
	const blocks: BlockRef[] = [
		{ id: "b1", source: "d2", start: at(1), availableAt: at(1) },
		{ id: "b2", source: "d2", start: at(2), availableAt: at(2) },
		{ id: "b3", source: "d2", start: at(3), availableAt: at(3) },
		{ id: "w1", source: "d3", start: at(4), availableAt: at(4), worker: "wk" },
		{ id: "w2", source: "d3", start: at(5), availableAt: at(5), worker: "wk" },
	];
	const items = [
		item("o1", "b1", "owner", "Fix #3 then look at #9"),
		item("a1", "b1", "agent", "#3 is first"),
		item("t1", "b1", "tool", "#9 #9 #9 #9 (tool output is ignored)"),
		item("o2", "b2", "owner", "Merge !4 now"),
		item("o3", "b3", "owner", "status?"),
		item("w-task", "w1", "agent", "Implement !4"),
		item("w-a", "w2", "agent", "Done with !5"),
		item("note", "v1", "note", "Decision for #9", "library"),
	];
	const res = assignClusters({ blocks, items, mrIssue: new Map([[4, 3]]) });

	test("MRs fold into their linked issue; tool text is ignored; spanning subjects are recorded", () => {
		expect(res.blocks.b1).toEqual({ cluster: "gl:issue:3", also: ["gl:issue:9"] });
		expect(res.blocks.b2?.cluster).toBe("gl:issue:3");
		expect(res.blocks.b3?.cluster).toBe("block:b3");
	});

	test("a worker transcript has one subject for all its blocks", () => {
		expect(res.blocks.w1?.cluster).toBe("gl:issue:3");
		expect(res.blocks.w2).toEqual({ cluster: "gl:issue:3", also: ["gl:mr:5"] });
	});

	test("library units take their text's subject; clusters start at their earliest evidence", () => {
		expect(res.units.note).toBe("gl:issue:9");
		expect(res.clusters["gl:issue:3"]).toMatchObject({ start: at(1), blocks: 4, d2Blocks: 2, d3Blocks: 2 });
	});

	test("split: T_split from clusters with blocks; every cluster assigned by its start", () => {
		const s = splitClusters(res.clusters);
		// Clusters with blocks: gl:issue:3 (h1), block:b3 (h3) → ceil(0.7) = 1st → T_split = h1.
		expect(s.tSplit).toBe(at(1));
		expect(s.dev).toEqual(["gl:issue:9"]);
		expect(s.test).toEqual(["block:b3", "gl:issue:3"]);
	});
});

describe("GitLab facts and strict replay", () => {
	const mr: Tracked = {
		kind: "mr",
		iid: 4,
		title: "Parser",
		created_at: at(1),
		state: "merged",
		merged_at: at(5),
		description: "Closes #3",
		source_branch: "feature/issue-3-parser",
		target_branch: "main",
		stateEvents: [{ created_at: at(5), state: "merged" }],
		labelEvents: [],
		notes: [
			{ id: 1, created_at: at(2), updated_at: at(2), body: "blocked on CI", system: false },
			{ id: 2, created_at: at(3), updated_at: at(6), body: "edited later", system: false },
			{ id: 3, created_at: at(4), updated_at: at(4), body: "approved this merge request", system: true },
		],
	};
	const issue: Tracked = {
		kind: "issue",
		iid: 3,
		title: "Old title",
		created_at: at(0),
		state: "opened",
		description: "First text",
		stateEvents: [],
		labelEvents: [],
		notes: [
			{ id: 4, created_at: at(1), updated_at: at(1), body: "changed the description", system: true },
			{ id: 5, created_at: at(1), updated_at: at(1), body: "changed title from x to y", system: true },
		],
	};
	const ex: GitlabExport = { exportedAt: at(9), project: "harbor", items: [issue, mr], pipelines: [], requests: 0 };
	const f = buildFacts(ex);

	test("edited notes, edited descriptions and changed titles are omitted; events and unedited text stay", () => {
		expect(f.omitted).toMatchObject({ "edited-note": 1, "edited-description": 1, "changed-title": 1 });
		const types = f.facts.filter(x => x.subject === "mr:4").map(x => x.type);
		expect(types).toEqual(["created", "title", "description", "note", "system-note", "state", "merged"]);
		expect(f.facts.some(x => x.value === "edited later")).toBe(false);
		expect(f.facts.some(x => x.subject === "issue:3" && (x.type === "description" || x.type === "title"))).toBe(false);
		expect(f.links).toEqual([
			{ mr: 4, issue: 3, via: "source-branch" },
			{ mr: 4, issue: 3, via: "unedited-description" },
		]);
	});

	test("strict replay excludes an event at exactly t; inclusive counts it", () => {
		expect(stateAt(mr, at(5))?.state).toBe("merged");
		expect(stateAt(mr, at(5), "strict")?.state).toBe("opened");
		expect(stateAt(mr, at(1), "strict")).toBeUndefined();
	});
});
