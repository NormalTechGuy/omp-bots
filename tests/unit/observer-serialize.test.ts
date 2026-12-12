import { describe, expect, test } from "bun:test";
import type { SessionEntryLike } from "../../src/core/types";
import { serializeSpan, spanChars } from "../../src/observer/serialize";
import { agent, at, owner, toolResult } from "./observer-fakes";

const span: SessionEntryLike[] = [
	{ type: "session", id: "s0", timestamp: new Date(at(9, 0)).toISOString() },
	owner("e1", at(9, 5), "Ship the release notes today."),
	agent("e2", at(9, 6), [
		{ type: "thinking", thinking: "SECRET PLAN" },
		{ type: "text", text: "On it." },
		{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git log --oneline -5" } },
	]),
	toolResult("e3", at(9, 6), "abc123 fix\ndef456 feat"),
	toolResult("e4", at(9, 7), "permission denied", true),
	owner("e5", at(9, 8), "system nudge", { synthetic: true }),
	{ type: "custom", id: "e6", timestamp: new Date(at(9, 8)).toISOString(), customType: "omp-bots/cut", data: {} },
	{ type: "model_usage", id: "e7", timestamp: new Date(at(9, 8)).toISOString() },
	{ type: "custom_message", id: "e8", timestamp: new Date(at(9, 9)).toISOString(), customType: "async-result", content: "worker finished: 3 files changed" },
];

describe("serializeSpan", () => {
	test("formats owner, agent, tool calls, results and worker reports; skips thinking, synthetic and bookkeeping", () => {
		const out = serializeSpan(span, undefined, { maxChars: 10_000 });
		expect(out.text.split("\n")).toEqual([
			"[09:05 owner] Ship the release notes today. #e1",
			"[09:06 agent] On it. #e2",
			"[09:06 agent → bash] git log --oneline -5 #e2",
			"  ↳ abc123 fix def456 feat",
			"  ↳ error: permission denied",
			"[09:09 async-result] worker finished: 3 files changed #e8",
		]);
		expect(out.text).not.toContain("SECRET PLAN");
		expect(out.firstId).toBe("e1");
		expect(out.lastId).toBe("e8");
		expect(out.chars).toBe(out.text.length);
	});

	test("starts after fromEntryId; nothing new yields empty text but keeps lastId", () => {
		expect(serializeSpan(span, "e4", { maxChars: 10_000 }).text).toBe("[09:09 async-result] worker finished: 3 files changed #e8");
		const tail = serializeSpan([...span, { type: "model_usage", id: "e9", timestamp: "" }], "e8", { maxChars: 10_000 });
		expect(tail.chars).toBe(0);
		expect(tail.lastId).toBe("e9");
		expect(serializeSpan(span, "e8", { maxChars: 10_000 }).lastId).toBeUndefined();
	});

	test("spanChars equals the serialized length and stops counting at stopAt", () => {
		for (const from of [undefined, "e2", "e4", "e8"]) {
			expect(spanChars(span, from)).toBe(serializeSpan(span, from, { maxChars: 10_000 }).chars);
		}
		const full = spanChars(span, undefined);
		const stopped = spanChars(span, undefined, 40);
		expect(stopped).toBeGreaterThanOrEqual(40);
		expect(stopped).toBeLessThan(full);
	});

	test("long tool output and arguments are shortened to one line", () => {
		const long = "x".repeat(1000);
		const out = serializeSpan(
			[agent("a", at(10, 0), [{ type: "toolCall", id: "c", name: "read", arguments: { path: long } }]), toolResult("r", at(10, 0), `${long}\n${long}`)],
			undefined,
			{ maxChars: 10_000 },
		);
		const [call, result] = out.text.split("\n");
		expect(call?.length).toBeLessThan(240);
		expect(result?.length).toBeLessThan(310);
	});

	test("over maxChars keeps the newest part, never splits a call from its result, and says what was cut", () => {
		const entries: SessionEntryLike[] = [];
		for (let i = 0; i < 20; i++) {
			entries.push(agent(`a${i}`, at(11, i), [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `step ${i}` } }]));
			entries.push(toolResult(`r${i}`, at(11, i), `output ${i}`));
		}
		const out = serializeSpan(entries, undefined, { maxChars: 400 });
		expect(out.chars).toBeLessThanOrEqual(400);
		const lines = out.text.split("\n");
		expect(lines[0]).toMatch(/^\[… \d+ chars of older conversation cut/);
		expect(lines[1]).toMatch(/agent → bash/);
		expect(lines[lines.length - 1]).toBe("  ↳ output 19");
		expect(out.lastId).toBe("r19");
		expect(out.firstId).not.toBe("a0");
	});
});
