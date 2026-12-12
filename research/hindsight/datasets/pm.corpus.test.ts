import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stateAt, type Tracked } from "./eng.gitlab";
import { buildSessions, dominantRef, readSession } from "./pm.corpus";

// Fictional journals: a session "alpha" and its fork "beta" (copies of alpha's entries plus new ones).
const ROOT = "/work/harbor";
const at = (m: number) => new Date(Date.UTC(2030, 0, 1, 10, m)).toISOString();
const msg = (id: string, parentId: string | null, m: number, role: string, text: string, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ type: "message", id, parentId, timestamp: at(m), message: { role, content: [{ type: "text", text }], ...extra } });

function journal(lines: string[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "d2-fixture-"));
	const file = path.join(dir, "s.jsonl");
	fs.writeFileSync(file, `${lines.join("\n")}\n{"type":"message","id":"partial"`);
	return file;
}

const alphaLines = [
	JSON.stringify({ type: "title", v: 1, title: "x" }),
	JSON.stringify({ type: "session", id: "alpha", timestamp: at(0), cwd: ROOT }),
	msg("o1", null, 1, "user", "Ship the parser for #12 first"),
	msg("a1", "o1", 2, "assistant", "Starting #12"),
	// A custom message stamped when queued (m=2) but written after a later line (m=3).
	JSON.stringify({ type: "message", id: "t1", parentId: "a1", timestamp: at(3), message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "ok" }] } }),
	// Bookkeeping: a usage entry off a stale leaf (no rewind) and one the next entry hangs off.
	JSON.stringify({ type: "model_usage", id: "u1", parentId: "o1", timestamp: at(3) }),
	JSON.stringify({ type: "model_usage", id: "u2", parentId: "t1", timestamp: at(3) }),
	JSON.stringify({ type: "custom_message", id: "c1", parentId: "u2", timestamp: at(2), customType: "irc:incoming", content: "late note" }),
	msg("o2", "c1", 5, "user", "Now !7 please"),
	msg("a2", "o2", 6, "assistant", "Reviewing !7"),
	JSON.stringify({ type: "compaction", id: "k1", parentId: "a2", timestamp: at(7), summary: "summary text", firstKeptEntryId: "a2" }),
	msg("a3", "k1", 8, "assistant", "!7 done"),
	// Rewind: a new branch from o2, dropping a2/k1/a3.
	msg("a4", "o2", 9, "assistant", "Retrying !7"),
];

describe("readSession", () => {
	test("complete lines only; write time is the running max of timestamps", () => {
		const s = readSession("alpha", journal(alphaLines));
		expect(s.sessionId).toBe("alpha");
		expect(s.lines).toHaveLength(alphaLines.length);
		const c1 = s.lines.find(l => l.entry?.id === "c1");
		expect(c1?.entry?.timestamp).toBe(at(2));
		expect(c1?.writeTime).toBe(at(3));
		expect(s.lines[0]?.writeTime).toBe(at(0));
	});
});

describe("buildSessions", () => {
	const alpha = readSession("alpha", journal(alphaLines));
	const forkLines = [
		JSON.stringify({ type: "session", id: "beta", timestamp: at(20), cwd: ROOT }),
		...alphaLines.slice(2),
		msg("o3", "a4", 21, "user", "Status of #12?"),
	];
	const beta = readSession("beta", journal(forkLines));
	const r = buildSessions([alpha, beta], { harbor: ROOT });
	const byKey = new Map(r.items.map(i => [i.canonicalKey, i]));

	test("copies are one canonical item with the earliest copy as id and the fork copy available at the fork", () => {
		const o1 = byKey.get(`o1@${at(1)}`);
		expect(o1?.id).toBe("s:alpha/o1");
		expect(o1?.aliases).toEqual(["s:beta/o1"]);
		expect(o1?.unit?.copies?.find(c => c.id === "s:beta/o1")?.availableAt).toBe(at(20));
		expect(o1?.project).toBe("harbor");
		expect(r.stats.copiedEntries).toBe(alphaLines.length - 2);
	});

	test("blocks start at owner messages and compaction kept points; availability is the last entry's write time", () => {
		const blockOf = (id: string) => r.items.find(i => i.id === id)?.blockId;
		expect(blockOf("s:alpha/o1")).toBe(blockOf("s:alpha/c1"));
		expect(blockOf("s:alpha/o2")).not.toBe(blockOf("s:alpha/o1"));
		expect(blockOf("s:alpha/a2")).not.toBe(blockOf("s:alpha/o2")); // kept point a2
		const first = r.blocks.find(b => b.id === blockOf("s:alpha/o1"));
		expect(first?.availableAt).toBe(at(3));
		expect(r.items.find(i => i.id === "s:alpha/o1")?.availableAt).toBe(at(3));
		expect(r.items.find(i => i.id === "s:alpha/o1")?.mentionedAt).toBe(at(1));
	});

	test("a rewind removes the abandoned branch at the new entry's write time", () => {
		expect(r.stats.rewinds).toBe(1);
		expect(r.removals.map(x => x.id).sort()).toEqual(["s:alpha/a2", "s:alpha/a3", "s:alpha/k1"].sort());
		expect(new Set(r.removals.map(x => x.at))).toEqual(new Set([at(9)]));
	});

	test("episodes follow the block's dominant GitLab reference", () => {
		expect(r.items.find(i => i.id === "s:alpha/o1")?.episodeId).toBe("gl:issue:12");
		expect(r.items.find(i => i.id === "s:alpha/o2")?.episodeId).toBe("gl:mr:7");
		expect(dominantRef(["see #3 and !4", "#3 again"])).toBe("issue:3");
		expect(dominantRef(["nothing here, a&#39;b"])).toBeUndefined();
	});
});

describe("stateAt (GitLab event replay)", () => {
	const mr: Tracked = {
		kind: "mr",
		iid: 7,
		title: "x",
		created_at: at(0),
		merged_at: at(30),
		state: "merged",
		description: "",
		stateEvents: [
			{ created_at: at(10), state: "closed" },
			{ created_at: at(20), state: "reopened" },
			{ created_at: at(30), state: "merged" },
		],
		labelEvents: [
			{ created_at: at(5), action: "add", label: { name: "review" } },
			{ created_at: at(25), action: "remove", label: { name: "review" } },
		],
		notes: [{ id: 1, created_at: at(12), body: "blocked on CI", system: false }],
		pipelines: [
			{ id: 1, status: "failed", created_at: at(1), finished_at: at(4) },
			{ id: 2, status: "success", created_at: at(22), finished_at: at(28) },
		],
	};
	test("state, labels, notes and pipeline status at t come from events up to t", () => {
		expect(stateAt(mr, new Date(Date.parse(at(0)) - 1).toISOString())).toBeUndefined();
		expect(stateAt(mr, at(11))).toMatchObject({ state: "closed", labels: ["review"], notes: 0 });
		expect(stateAt(mr, at(23))).toMatchObject({ state: "opened", notes: 1, latestPipeline: { id: 2, status: "running-or-pending" } });
		expect(stateAt(mr, at(30))).toMatchObject({ state: "merged", labels: [], latestPipeline: { id: 2, status: "success" } });
	});
});
