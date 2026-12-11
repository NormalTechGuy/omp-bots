import { describe, expect, test } from "bun:test";
import { parseSessionJsonl, replaySession } from "../../src/context/replay";
import { messageChars, projectView } from "../../src/context/view";
import {
	type ContextSettings,
	CUT_ENTRY_TYPE,
	type CutRecord,
	DEFAULT_CONTEXT,
	type Msg,
	type SessionEntryLike,
	type ToolCallBlock,
} from "../../src/core/types";
import { makeSyntheticSession } from "../replay/make-fixture";

const within = (got: number, want: number, tolerance: number) => Math.abs(got - want) <= tolerance * want;

describe("replaySession on the synthetic session", () => {
	const { entries, malformed } = parseSessionJsonl(makeSyntheticSession());
	const r = replaySession(entries, { settings: DEFAULT_CONTEXT });

	test("the baseline reproduces the session's own usage within 10%", () => {
		expect(malformed).toBe(0);
		expect(r.requests).toBe(entries.filter(e => e.type === "message" && e.message?.role === "assistant").length);
		expect(within(r.baseline.reads, r.actual.reads, 0.1)).toBe(true);
		expect(within(r.baseline.writes, r.actual.writes, 0.1)).toBe(true);
		expect(within(r.baseline.maxContext, r.actual.maxContext, 0.1)).toBe(true);
	});

	test("the engine costs less than the baseline and keeps a smaller context", () => {
		expect(r.engine.costUsd).toBeLessThan(r.baseline.costUsd);
		expect(r.engine.maxContext).toBeLessThan(r.baseline.maxContext);
		expect(r.engine.cuts).toBeGreaterThanOrEqual(2);
		expect(r.engine.coldCuts).toBeGreaterThanOrEqual(1);
	});

	test("the kept tail lets cuts fall inside the long owner turn and bounds the context", () => {
		const turnsOnly = replaySession(entries, { settings: { ...DEFAULT_CONTEXT, keepTailTokens: Number.POSITIVE_INFINITY } });
		expect(r.engine.maxContext).toBeLessThan(turnsOnly.engine.maxContext);
	});

	test("the cache breaks only at a batch cut or a compaction", () => {
		expect(r.compactions).toBe(1);
		expect(r.baseline.breaks).toBe(r.compactions);
		expect(r.engine.breaks).toBeLessThanOrEqual(r.engine.cuts - r.engine.coldCuts + r.compactions);
		// The pause of 70 minutes is the only expiry: first request + pause.
		expect(r.baseline.cold).toBe(2);
		expect(r.engine.cold).toBe(2);
	});
});

describe("replaySession accounting", () => {
	const t0 = Date.UTC(2026, 0, 5, 9, 0, 0);
	let n = 0;
	let parent: string | null = null;
	const entry = (at: number, rest: Partial<SessionEntryLike> & { type: string }): SessionEntryLike => {
		const id = `id${++n}`;
		const e: SessionEntryLike = { id, parentId: parent, timestamp: new Date(at).toISOString(), ...rest };
		parent = id;
		return e;
	};
	const user = (at: number, chars: number) => entry(at, { type: "message", message: { role: "user", content: "u".repeat(chars), timestamp: at } });
	const reply = (at: number, chars: number, usage: { cacheRead: number; cacheWrite: number }): SessionEntryLike => {
		const message: Msg = { role: "assistant", content: [{ type: "text", text: "a".repeat(chars) }], timestamp: at, usage: { input: 0, output: 10, ...usage } };
		return entry(at, { type: "message", message });
	};
	// 1,000 tokens of overhead and 2 characters per token, cache cold after the 2-hour pause.
	const entries = [
		entry(t0, { type: "custom", customType: "system-prompt-digest", data: "d1" }),
		user(t0, 1000),
		reply(t0 + 1000, 1000, { cacheRead: 0, cacheWrite: 1500 }),
		user(t0 + 10_000, 2000),
		reply(t0 + 11_000, 1000, { cacheRead: 1500, cacheWrite: 1500 }),
		user(t0 + 2 * 3_600_000, 1000),
		reply(t0 + 2 * 3_600_000 + 1000, 1000, { cacheRead: 0, cacheWrite: 4000 }),
	];

	test("fits overhead and characters per token and matches exact usage", () => {
		const r = replaySession(entries, { settings: DEFAULT_CONTEXT, prices: { readPerM: 1, writePerM: 10 } });
		expect(r.requests).toBe(3);
		expect(r.charsPerToken).toBeCloseTo(2, 9);
		expect(r.overheadTokens).toBeCloseTo(1000, 6);
		expect(r.baseline.reads).toBeCloseTo(1500, 6);
		expect(r.baseline.writes).toBeCloseTo(7000, 6);
		expect(r.baseline.cold).toBe(2);
		expect(r.baseline.costUsd).toBeCloseTo((1500 * 1 + 7000 * 10) / 1e6, 12);
		expect(r.actual).toEqual({ reads: 1500, writes: 7000, costUsd: (1500 + 70_000) / 1e6, finalContext: 4000, maxContext: 4000 });
	});

	test("a changed system prompt makes the next request cold", () => {
		const changed = [...entries.slice(0, 4), entry(t0 + 10_500, { type: "custom", customType: "system-prompt-digest", data: "d2" }), ...entries.slice(4)];
		const r2 = changed[5] as SessionEntryLike;
		const message = r2.message?.role === "assistant" ? { ...r2.message, usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 3000 } } : r2.message;
		changed[5] = { ...r2, parentId: changed[4]?.id, message };
		const r = replaySession(changed, { settings: DEFAULT_CONTEXT });
		expect(r.baseline.cold).toBe(3);
		expect(r.baseline.reads).toBe(0);
	});

	test("a cold request still reads the system prompt another session cached, as the provider reported", () => {
		const shared = entries.map(e =>
			e.id === entries[2]?.id && e.message?.role === "assistant"
				? { ...e, message: { ...e.message, usage: { input: 0, output: 10, cacheRead: 800, cacheWrite: 700 } } }
				: e,
		);
		const r = replaySession(shared, { settings: DEFAULT_CONTEXT });
		expect(r.baseline.cold).toBe(2);
		expect(r.baseline.reads).toBeCloseTo(800 + 1500, 6);
		expect(r.baseline.writes).toBeCloseTo(7000 - 800, 6);
	});
});

describe("replaySession on a session that ran with recorded cuts", () => {
	const t0 = Date.UTC(2026, 0, 6, 9, 0, 0);
	const O = 1000;
	const CPT = 2;
	/** The settings the session "ran with": the keep window is the current owner turn. */
	const settings: ContextSettings = { ...DEFAULT_CONTEXT, keepTurns: 1, keepTailTokens: 0 };
	const call = (id: string): ToolCallBlock => ({ type: "toolCall", id: `toolu_01${id}`, name: "bash", arguments: { command: id } });
	const result = (id: string, chars: number, at: number): Msg => ({
		role: "toolResult",
		toolCallId: `toolu_01${id}`,
		toolName: "bash",
		content: [{ type: "text", text: "r".repeat(chars) }],
		isError: false,
		timestamp: at,
	});
	const cut: CutRecord = { v: 1, throughTs: t0 + 6000, at: t0 + 7500, reason: "batch", openTurnTs: t0 + 7000 };
	const messages: Msg[] = [
		{ role: "user", content: "u".repeat(1000), timestamp: t0 },
		{ role: "assistant", content: [call("AAAAAAAA")], timestamp: t0 + 1000 },
		result("AAAAAAAA", 200, t0 + 2000),
		{ role: "assistant", content: [call("BBBBBBBB"), call("CCCCCCCC")], timestamp: t0 + 3000 },
		result("BBBBBBBB", 300, t0 + 4000),
		result("CCCCCCCC", 6000, t0 + 5000),
		{ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: t0 + 6000 },
		{ role: "user", content: "v".repeat(1000), timestamp: t0 + 7000 },
		{ role: "assistant", content: [{ type: "text", text: "next" }], timestamp: t0 + 8000 },
	];
	const tokens = (ms: readonly Msg[]) => O + ms.reduce((s, m) => s + messageChars(m), 0) / CPT;
	// What a provider with omp's breakpoints charged. Requests are the assistant messages at 1, 3, 6 and 8;
	// the last one is sent after the cut, which trims the long result at index 5.
	const sent8 = projectView(messages.slice(0, 8), cut, settings).messages;
	const usage: Record<number, { cacheRead: number; cacheWrite: number }> = {
		1: { cacheRead: 0, cacheWrite: tokens(messages.slice(0, 1)) },
		3: { cacheRead: tokens(messages.slice(0, 1)), cacheWrite: tokens(messages.slice(0, 3)) - tokens(messages.slice(0, 1)) },
		6: { cacheRead: tokens(messages.slice(0, 3)), cacheWrite: tokens(messages.slice(0, 6)) - tokens(messages.slice(0, 3)) },
		// Unchanged through index 4, but the newest cached prefix that fits ends at 4 (the wire message holding both results starts there).
		8: { cacheRead: tokens(sent8.slice(0, 4)), cacheWrite: tokens(sent8) - tokens(sent8.slice(0, 4)) },
	};
	const entries: SessionEntryLike[] = [];
	let parent: string | null = null;
	const add = (e: Omit<SessionEntryLike, "id" | "parentId">) => {
		const id = `r${entries.length}`;
		entries.push({ ...e, id, parentId: parent } as SessionEntryLike);
		parent = id;
	};
	add({ type: "custom", customType: "system-prompt-digest", data: "d1", timestamp: new Date(t0).toISOString() });
	messages.forEach((m, i) => {
		if (i === 8) add({ type: "custom", customType: CUT_ENTRY_TYPE, data: cut, timestamp: new Date(cut.at).toISOString() });
		const u = usage[i];
		const message = u && m.role === "assistant" ? { ...m, usage: { input: 0, output: 5, ...u } } : m;
		add({ type: "message", message, timestamp: new Date(m.timestamp ?? t0).toISOString() });
	});

	test("reproduces what was sent and read, fitted on the recorded view", () => {
		const r = replaySession(entries, { settings });
		expect(r.recordedCuts).toBe(1);
		expect(r.fittedOn).toBe("recorded view");
		expect(r.charsPerToken).toBeCloseTo(CPT, 6);
		expect(r.overheadTokens).toBeCloseTo(O, 4);
		const recorded = r.recorded;
		if (!recorded) throw new Error("expected the recorded scenario");
		expect(recorded.cuts).toBe(1);
		expect(recorded.reads).toBeCloseTo(r.actual.reads, 4);
		expect(recorded.writes).toBeCloseTo(r.actual.writes, 4);
		expect(recorded.finalContext).toBeCloseTo(r.actual.finalContext, 4);
		expect(r.baseline.finalContext).toBeGreaterThan(recorded.finalContext);
	});

	test("without recorded cuts there is no recorded scenario and the fit uses the untrimmed messages", () => {
		const r = replaySession(
			entries.filter(e => e.customType !== CUT_ENTRY_TYPE).map((e, i, all) => ({ ...e, parentId: i === 0 ? null : (all[i - 1]?.id ?? null) })),
			{ settings },
		);
		expect(r.recordedCuts).toBe(0);
		expect(r.recorded).toBeUndefined();
		expect(r.fittedOn).toBe("untrimmed messages");
	});
});

describe("parseSessionJsonl", () => {
	test("keeps whole lines and counts a torn last line", () => {
		const text = '{"type":"session","id":"s"}\n\n{"type":"message","id":"a","message":{"role":"user","content":"hi","timestamp":1}}\n{"type":"mess';
		const { entries, malformed } = parseSessionJsonl(text);
		expect(entries.map(e => e.id)).toEqual(["s", "a"]);
		expect(malformed).toBe(1);
	});
});
