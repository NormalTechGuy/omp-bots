import { describe, expect, test } from "bun:test";
import { findByPointer } from "../../src/context/recall";
import { projectView } from "../../src/context/view";
import { type ContextSettings, DEFAULT_CONTEXT, type Msg, type SessionEntryLike } from "../../src/core/types";
import { Conversation, filler } from "./context-conversation";

const S: ContextSettings = { ...DEFAULT_CONTEXT, keepTurns: 1 };
const ALL = { v: 1, throughTs: Number.MAX_SAFE_INTEGER, at: 0, reason: "manual" } as const;

function pointersIn(messages: readonly Msg[]): string[] {
	return [...JSON.stringify(messages).matchAll(/brain_recall\(\\"([taw]:[A-Za-z0-9_-]+)\\"\)/g)].map(m => m[1] as string);
}

describe("findByPointer", () => {
	test("every pointer the view writes resolves to the original, word for word", () => {
		const c = new Conversation();
		c.user("start");
		const read = c.call("read", { path: "src/a.ts" });
		const write = c.call("write", { path: "src/b.ts", content: filler("content", 2500) });
		c.assistant([read, write]);
		const out = filler("source", 5000);
		c.result(read, out);
		c.result(write, "ok");
		const report = filler("report", 3000);
		const worker = c.custom("fleet-receipt", report);
		c.turn();
		const view = projectView(c.messages, ALL, S);
		const entries = c.entries();
		const ids = pointersIn(view.messages);
		expect(ids.sort()).toEqual(["a:00000002", "t:00000001", "w:" + worker.timestamp.toString(36)].sort());

		expect(findByPointer(entries, "t:00000001")).toEqual({ title: "read output", text: out, images: [] });
		expect(findByPointer(entries, `w:${worker.timestamp.toString(36)}`)).toEqual({ title: "fleet-receipt message", text: report, images: [] });
		const call = findByPointer(entries, "a:00000002");
		expect(call?.title).toBe("write call");
		expect(JSON.parse(call?.text ?? "{}")).toEqual({ name: "write", arguments: write.arguments });
	});

	test("finds originals from before a compaction", () => {
		const c = new Conversation();
		c.user("old work");
		const call = c.call("bash", { command: "make" });
		c.assistant([call]);
		c.result(call, filler("old log", 3000));
		const before = c.entries();
		const compaction: SessionEntryLike = {
			type: "compaction",
			id: "cmp00001",
			parentId: before.at(-1)?.id ?? null,
			timestamp: new Date(c.now + 1000).toISOString(),
			summary: "folded",
			firstKeptEntryId: "e9999999",
			tokensBefore: 5000,
		};
		const after: SessionEntryLike = {
			type: "message",
			id: "after001",
			parentId: "cmp00001",
			timestamp: new Date(c.now + 2000).toISOString(),
			message: { role: "user", content: "new work", timestamp: c.now + 2000 },
		};
		const hit = findByPointer([...before, compaction, after], "t:00000001");
		expect(hit).toEqual({ title: "bash output", text: filler("old log", 3000), images: [] });
	});

	test("resolves custom messages stored as messages, and returns every report sharing a millisecond", () => {
		const at = Date.UTC(2026, 0, 5, 10, 0, 0);
		const entries: SessionEntryLike[] = [
			{ type: "custom_message", id: "c1", parentId: null, timestamp: new Date(at).toISOString(), customType: "async-result", content: "first report" },
			{
				type: "message",
				id: "c2",
				parentId: "c1",
				timestamp: new Date(at + 5).toISOString(),
				message: { role: "custom", customType: "omp-bots/recall", content: [{ type: "text", text: "recalled" }], display: false, timestamp: at },
			},
			{ type: "custom_message", id: "c3", parentId: "c2", timestamp: new Date(at + 1).toISOString(), customType: "async-result", content: "other" },
		];
		const hit = findByPointer(entries, `w:${at.toString(36)}`);
		expect(hit?.text).toBe("[async-result]\nfirst report\n\n[omp-bots/recall]\nrecalled");
		expect(findByPointer(entries, `w:${(at + 1).toString(36)}`)).toEqual({ title: "async-result message", text: "other", images: [] });
	});

	test("returns the original's images with its text", () => {
		const c = new Conversation();
		c.user("look");
		const call = c.call("read", { path: "shot.png" });
		c.assistant([call]);
		c.result(call, "Read image file [image/png]", 2);
		const hit = findByPointer(c.entries(), "t:00000001");
		expect(hit?.text).toBe("Read image file [image/png]");
		expect(hit?.images).toEqual([0, 1].map(i => ({ type: "image", data: filler(`img${i}`, 900), mimeType: "image/png" })));
	});

	test("returns undefined for unknown or malformed pointers", () => {
		const c = new Conversation();
		c.turn();
		const entries = c.entries();
		for (const id of ["t:99999999", "a:99999999", "w:zzzzzz", "x:00000001", "t:", "t:0000/001", "00000001"]) {
			expect(findByPointer(entries, id)).toBeUndefined();
		}
	});
});
