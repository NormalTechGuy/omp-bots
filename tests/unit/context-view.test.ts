import { describe, expect, test } from "bun:test";
import { decideCut, latestCut, messageChars, projectView } from "../../src/context/view";
import { type ContextSettings, CUT_ENTRY_TYPE, type CutRecord, DEFAULT_CONTEXT, HANDOFF_TYPE, type Msg, type SessionEntryLike } from "../../src/core/types";
import { Conversation, filler, keepStartOf } from "./context-conversation";

const S: ContextSettings = { ...DEFAULT_CONTEXT, keepTurns: 2, minMaskChars: 400, argMaxChars: 600, charsPerToken: 2, batchTokens: 2_000 };
const MANUAL_ALL: CutRecord = { v: 1, throughTs: Number.MAX_SAFE_INTEGER, at: 0, reason: "manual" };

/** A conversation with every kind of maskable content, `turns` owner turns long. */
function rich(turns: number): Conversation {
	const c = new Conversation();
	for (let t = 1; t <= turns; t++) {
		c.user(`owner ask ${t}: ${filler(`ask${t}`, 600)}`);
		const read = c.call("read", { path: `src/f${t}.ts` });
		const write = c.call("write", { path: `src/g${t}.ts`, content: filler(`code${t}`, 1500), mode: 420 });
		c.assistant([{ type: "thinking", thinking: filler(`think${t}`, 500) }, { type: "text", text: `Reading f${t} and writing g${t}.` }, read, write]);
		c.result(read, filler(`file${t}`, 3000));
		c.result(write, "ok");
		c.custom("async-result", filler(`worker${t}`, 1200));
		c.assistant([{ type: "thinking", thinking: filler(`think-b${t}`, 200) }, { type: "text", text: `Reply ${t}: ${filler(`reply${t}`, 500)}` }]);
	}
	return c;
}

const json = (ms: readonly Msg[]) => ms.map(m => JSON.stringify(m));

function cutBefore(messages: readonly Msg[], keepTurns: number, reason: CutRecord["reason"] = "manual"): CutRecord {
	const before = messages[keepStartOf(messages, keepTurns) - 1];
	return { v: 1, throughTs: before?.timestamp ?? 0, at: 0, reason };
}

describe("projectView", () => {
	test("never changes the keep window, owner messages, assistant text or tool-result identity", () => {
		const c = rich(6);
		const before = JSON.stringify(c.messages);
		const view = projectView(c.messages, MANUAL_ALL, S);
		expect(JSON.stringify(c.messages)).toBe(before);
		expect(view.masked).toBeGreaterThan(0);

		const keep = keepStartOf(c.messages, S.keepTurns);
		for (let i = 0; i < c.messages.length; i++) {
			const orig = c.messages[i] as Msg;
			const got = view.messages[i] as Msg;
			if (i >= keep || orig.role === "user") {
				expect(got).toBe(orig);
				continue;
			}
			if (orig.role === "assistant" && got.role === "assistant") {
				const texts = (m: typeof orig) => m.content.filter(b => b.type === "text");
				expect(texts(got)).toEqual(texts(orig));
			}
			if (orig.role === "toolResult" && got.role === "toolResult") {
				expect([got.toolCallId, got.toolName, got.isError]).toEqual([orig.toolCallId, orig.toolName, orig.isError]);
			}
		}
	});

	test("is deterministic: the same content gives byte-identical output", () => {
		const c = rich(5);
		const cut = cutBefore(c.messages, S.keepTurns);
		const a = JSON.stringify(projectView(c.messages, cut, S));
		const b = JSON.stringify(projectView(structuredClone(c.messages), cut, S));
		expect(b).toBe(a);
	});

	test("between cuts the view only grows at the end, also when the keep window moves", () => {
		const c = rich(4);
		const cut = cutBefore(c.messages, S.keepTurns);
		const cutTs = cut.throughTs;
		let prev = projectView(c.messages, cut, S);
		expect(prev.masked).toBeGreaterThan(0);
		for (let request = 1; request <= 10; request++) {
			if (request % 3 === 0) c.turn(3000);
			else if (request === 4) c.custom("async-result", filler("late report", 2000), cutTs - 5_000);
			else {
				const call = c.call("bash", { command: `step ${request}` });
				c.assistant([{ type: "thinking", thinking: filler(`step${request}`, 800) }, call]);
				c.result(call, filler(`step-out${request}`, 2500));
			}
			const view = projectView(c.messages, cut, S);
			expect(json(view.messages).slice(0, prev.messages.length)).toEqual(json(prev.messages));
			prev = view;
		}
		// The keep window moved past the late report, stamped before the cut: it stays as it was.
		const late = c.messages.findIndex(m => m.role === "custom" && m.timestamp === cutTs - 5_000);
		expect(late).toBeLessThan(keepStartOf(c.messages, S.keepTurns));
		expect(prev.messages[late]).toBe(c.messages[late] as Msg);
	});

	test("a new cut changes nothing before the first newly aged maskable message", () => {
		const c = new Conversation();
		c.turn(2000);
		c.turn(2000);
		const cut1: CutRecord = { v: 1, throughTs: c.now, at: 0, reason: "batch" };
		c.user("short follow-up");
		c.assistant([{ type: "text", text: "noted" }]);
		const firstNew = c.assistant([{ type: "thinking", thinking: filler("ponder", 600) }, { type: "text", text: "and more" }]);
		c.turn(2000);
		const cut2: CutRecord = { v: 1, throughTs: c.now, at: 0, reason: "batch" };
		c.turn(2000);
		c.turn(2000);

		const v1 = json(projectView(c.messages, cut1, S).messages);
		const v2 = json(projectView(c.messages, cut2, S).messages);
		const firstDiff = v1.findIndex((s, i) => s !== v2[i]);
		expect(firstDiff).toBe(c.messages.indexOf(firstNew));
	});

	test("a thinking-only assistant message keeps its thinking", () => {
		const c = new Conversation();
		c.user("first");
		const only = c.assistant([{ type: "thinking", thinking: filler("alone", 900) }]);
		const emptyText = c.assistant([{ type: "thinking", thinking: filler("alone2", 900) }, { type: "text", text: "  " }]);
		const mixed = c.assistant([{ type: "thinking", thinking: filler("mixed", 900) }, { type: "text", text: "visible" }]);
		c.turn();
		c.turn();
		const view = projectView(c.messages, MANUAL_ALL, S);
		expect(view.messages[c.messages.indexOf(only)]).toBe(only);
		expect(view.messages[c.messages.indexOf(emptyText)]).toBe(emptyText);
		expect(view.messages[c.messages.indexOf(mixed)]).toEqual({ ...mixed, content: [{ type: "text", text: "visible" }] });
	});

	test("aged tool output becomes a pointer that says it was seen and how to get it back", () => {
		const c = new Conversation();
		c.user("go");
		const call = c.call("bash", { command: "make test" });
		c.assistant([call]);
		c.result(call, filler("log", 12_431));
		c.turn();
		c.turn();
		const view = projectView(c.messages, MANUAL_ALL, S);
		const res = view.messages[2];
		expect(res?.role).toBe("toolResult");
		expect(res?.role === "toolResult" && res.content).toEqual([
			{
				type: "text",
				text: '[earlier bash output, 12,431 chars, seen and used before; trimmed from context to save space. brain_recall("t:00000001") returns it word for word]',
			},
		]);
	});

	test("images in aged tool results become a pointer that says recall returns them, even when the text is short", () => {
		const c = new Conversation();
		c.user("look");
		const a = c.call("read", { path: "a.png" });
		const b = c.call("read", { path: "b.png" });
		c.assistant([a, b]);
		const withText = c.result(a, "Read image file [image/png]", 2);
		const imageOnly = c.result(b, "", 1);
		c.turn();
		c.turn();
		const view = projectView(c.messages, MANUAL_ALL, S);
		const textOf = (m: Msg | undefined) => (m?.role === "toolResult" ? m.content.map(x => (x.type === "text" ? x.text : `<${x.type}>`)).join("|") : "");
		const one = textOf(view.messages[c.messages.indexOf(withText)]);
		const two = textOf(view.messages[c.messages.indexOf(imageOnly)]);
		expect(one).toContain("27 chars and 2 images");
		expect(two).toContain("output, 1 image, seen");
		for (const t of [one, two]) {
			expect(t).not.toContain("<image>");
			expect(t).toContain("images included");
		}
	});

	test("a cut's handoff sits right after the aged region, and the view still only grows at the end", () => {
		const c = rich(4);
		const cut: CutRecord = { ...cutBefore(c.messages, S.keepTurns), handoff: "Active work: #66 on abc1234" };
		const handoffAt = (ms: readonly Msg[]) => ms.findIndex(m => m.role === "custom" && m.customType === HANDOFF_TYPE);
		let prev = projectView(c.messages, cut, S);
		const at = handoffAt(prev.messages);
		expect(at).toBe(c.messages.findIndex(m => (m.timestamp ?? 0) > cut.throughTs));
		expect(prev.messages[at]).toEqual({ role: "custom", customType: HANDOFF_TYPE, content: "Active work: #66 on abc1234", display: false, timestamp: cut.throughTs });
		expect(prev.messages).toHaveLength(c.messages.length + 1);
		for (let request = 1; request <= 6; request++) {
			if (request % 2 === 0) c.turn(3000);
			else {
				const call = c.call("bash", { command: `step ${request}` });
				c.assistant([call]);
				c.result(call, filler(`step-out${request}`, 2500));
			}
			const view = projectView(c.messages, cut, S);
			expect(json(view.messages).slice(0, prev.messages.length)).toEqual(json(prev.messages));
			expect(handoffAt(view.messages)).toBe(at);
			prev = view;
		}
		expect(projectView(c.messages, { ...cut, handoff: undefined }, S).messages).toHaveLength(c.messages.length);
	});

	test("a handoff never separates a tool call from its results", () => {
		const c = new Conversation();
		c.turn(2000);
		c.user("next");
		const a = c.call("bash", { command: "one" });
		const b = c.call("bash", { command: "two" });
		const call = c.assistant([a, b]);
		c.result(a, filler("one", 1000));
		c.result(b, filler("two", 1000));
		c.turn(2000);
		c.turn(2000);
		const cut: CutRecord = { v: 1, throughTs: call.timestamp, at: 0, reason: "manual", handoff: "notes" };
		const view = projectView(c.messages, cut, S).messages;
		const at = view.findIndex(m => m.role === "custom" && m.customType === HANDOFF_TYPE);
		expect(view[at - 1]?.role).toBe("toolResult");
		expect(view[at - 2]?.role).toBe("toolResult");
		expect(view[at - 3]?.timestamp).toBe(call.timestamp);
		expect(view[at + 1]?.role).toBe("user");
	});

	test("no handoff when nothing is aged", () => {
		const c = rich(3);
		const before: CutRecord = { v: 1, throughTs: (c.messages[0]?.timestamp ?? 0) - 1, at: 0, reason: "manual", handoff: "notes" };
		expect(projectView(c.messages, before, S).messages).toEqual(c.messages);
	});

	test("long tool-call argument strings are shortened at any depth, keeping the call's shape", () => {
		const c = new Conversation();
		c.user("edit");
		const call = c.call("edit", {
			path: "src/a.ts",
			edits: [{ old: filler("old", 1000), new: "short" }],
			content: filler("body", 2000),
			dryRun: false,
			n: 3,
		});
		c.assistant([call]);
		c.result(call, "ok");
		c.turn();
		c.turn();
		const view = projectView(c.messages, MANUAL_ALL, S);
		const got = view.messages[1];
		if (got?.role !== "assistant") throw new Error("expected the assistant message");
		const block = got.content[0];
		if (block?.type !== "toolCall" || !("arguments" in block)) throw new Error("expected the tool call");
		const args = block.arguments as { path: string; edits: { old: string; new: string }[]; content: string; dryRun: boolean; n: number };
		expect(Object.keys(args)).toEqual(Object.keys(call.arguments));
		expect(args.path).toBe("src/a.ts");
		expect(args.dryRun).toBe(false);
		expect(args.n).toBe(3);
		expect(args.edits[0]?.new).toBe("short");
		const suffix = ' … [trimmed; brain_recall("a:00000001") returns the full call]';
		expect(args.content).toBe(filler("body", 2000).slice(0, 200) + suffix);
		expect(args.edits[0]?.old).toBe(filler("old", 1000).slice(0, 200) + suffix);
	});
});

describe("decideCut", () => {
	function small(): Conversation {
		const c = new Conversation();
		c.turn(1500);
		c.turn(1500);
		c.turn(1500);
		return c;
	}

	test("waits while the untrimmed output is below the batch size and the cache is warm", () => {
		const c = small();
		expect(decideCut({ messages: c.messages, cut: undefined, settings: { ...S, batchTokens: 100_000 }, now: c.now + 1000 })).toBeUndefined();
	});

	test("takes a batch cut through the last message before the keep window once the batch size is reached", () => {
		const c = small();
		const keep = keepStartOf(c.messages, S.keepTurns);
		const view = projectView(c.messages, { v: 1, throughTs: c.messages[keep - 1]?.timestamp ?? 0, at: 0, reason: "manual" }, S);
		const tokens = view.savedChars / S.charsPerToken;
		const at = c.now + 1000;
		expect(decideCut({ messages: c.messages, cut: undefined, settings: { ...S, batchTokens: tokens + 1 }, now: at })).toBeUndefined();
		expect(decideCut({ messages: c.messages, cut: undefined, settings: { ...S, batchTokens: tokens }, now: at })).toEqual({
			v: 1,
			throughTs: c.messages[keep - 1]?.timestamp as number,
			at,
			reason: "batch",
			openTurnTs: c.messages.findLast(m => m.role === "user")?.timestamp as number,
		});
	});

	test("takes a cold cut once the cache has expired, and not a moment before", () => {
		const c = small();
		const lastAssistant = c.messages.findLast(m => m.role === "assistant")?.timestamp as number;
		const settings = { ...S, batchTokens: 100_000 };
		const ttl = S.cacheTtlMinutes * 60_000;
		expect(decideCut({ messages: c.messages, cut: undefined, settings, now: lastAssistant + ttl })).toBeUndefined();
		expect(decideCut({ messages: c.messages, cut: undefined, settings, now: lastAssistant + ttl + 1 })?.reason).toBe("cold");
	});

	test("is monotonic: never re-takes or moves back an existing cut", () => {
		const c = small();
		const now = c.now + 2 * 60 * 60_000;
		const first = decideCut({ messages: c.messages, cut: undefined, settings: S, now });
		expect(first).toBeDefined();
		expect(decideCut({ messages: c.messages, cut: first, settings: S, now })).toBeUndefined();
		const ahead: CutRecord = { v: 1, throughTs: c.now, at: 0, reason: "manual" };
		expect(decideCut({ messages: c.messages, cut: ahead, settings: S, now })).toBeUndefined();
	});

	test("takes no cut when nothing aged would be trimmed, even with a cold cache", () => {
		const c = new Conversation();
		for (let t = 0; t < 4; t++) {
			c.user(filler(`long owner message ${t}`, 5000));
			c.assistant([{ type: "text", text: filler(`long reply ${t}`, 5000) }]);
		}
		expect(decideCut({ messages: c.messages, cut: undefined, settings: S, now: c.now + 10 * 60 * 60_000 })).toBeUndefined();
	});

	test("never reaches into the keep window when timestamps tie at its edge", () => {
		const c = small();
		const keep = keepStartOf(c.messages, S.keepTurns);
		const edge = c.messages[keep - 1]?.timestamp as number;
		const tied = c.messages.map((m, i) => (i === keep ? { ...m, timestamp: edge } : m));
		const cut = decideCut({ messages: tied, cut: undefined, settings: { ...S, batchTokens: 1 }, now: c.now });
		expect(cut?.throughTs).toBe(edge - 1);
		const view = projectView(tied, cut, S);
		expect(view.messages.slice(keep)).toEqual(tied.slice(keep));
	});
});

describe("latestCut", () => {
	const entry = (id: string, data: unknown, customType = CUT_ENTRY_TYPE): SessionEntryLike => ({
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-01-05T09:00:00.000Z",
		customType,
		data,
	});

	test("returns the newest valid cut and ignores malformed or foreign entries", () => {
		const good: CutRecord = { v: 1, throughTs: 100, at: 200, reason: "batch" };
		const newer: CutRecord = { v: 1, throughTs: 300, at: 400, reason: "cold" };
		expect(latestCut([])).toBeUndefined();
		expect(latestCut([entry("a", good), entry("b", { v: 2, throughTs: 500, at: 1, reason: "batch" }), entry("c", { v: 1, throughTs: "x" })])).toEqual(good);
		expect(latestCut([entry("a", good), entry("b", newer), entry("c", newer, "other/type")])).toEqual(newer);
		expect(latestCut([entry("a", good), entry("b", { ...newer, reason: "whim" }), entry("c", null)])).toEqual(good);
		expect(latestCut([entry("a", { ...newer, openTurnTs: 250 })])).toEqual({ ...newer, openTurnTs: 250 });
		expect(latestCut([entry("a", { ...newer, openTurnTs: "soon" })])).toEqual(newer);
	});
});

describe("cuts inside a long owner turn", () => {
	/** Tail of 8,000 characters, batch of 10,000. */
	const T: ContextSettings = { ...S, keepTailTokens: 4_000, batchTokens: 5_000 };

	function longTurn(c: Conversation, steps: number, tag: string): Msg {
		const user = c.user(`do the long job ${tag}`);
		for (let k = 0; k < steps; k++) {
			const call = c.call("bash", { command: `step ${tag}-${k}`, script: filler(`script ${tag}${k}`, 900) });
			c.assistant([{ type: "thinking", thinking: filler(`think ${tag}${k}`, 400) }, call]);
			c.result(call, filler(`out ${tag}${k}`, 2500));
		}
		return user;
	}
	const hasThinking = (m: Msg | undefined) => m?.role === "assistant" && m.content.some(b => b.type === "thinking");

	test("trims older tool output of the turn, keeps its assistant messages and a tail of keepTailTokens starting at a step", () => {
		const c = new Conversation();
		c.turn();
		const user = longTurn(c, 20, "a");
		const cut = decideCut({ messages: c.messages, cut: undefined, settings: T, now: c.now + 1000 });
		if (!cut) throw new Error("expected a cut");
		expect(cut.reason).toBe("batch");
		expect(cut.openTurnTs).toBe(user.timestamp);
		expect(cut.throughTs).toBeGreaterThan(user.timestamp ?? 0);

		const view = projectView(c.messages, cut, T);
		const start = c.messages.indexOf(user);
		let trimmed = 0;
		c.messages.forEach((m, i) => {
			if (i > start && m.role === "assistant") expect(view.messages[i]).toBe(m);
			if (i > start && m.role === "toolResult" && view.messages[i] !== m) trimmed++;
		});
		expect(trimmed).toBeGreaterThan(5);
		// The earlier turn ended before the cut: its thinking goes.
		expect(hasThinking(view.messages[1])).toBe(false);

		const firstKept = c.messages.findIndex(m => (m.timestamp ?? 0) > cut.throughTs);
		expect(c.messages[firstKept]?.role).toBe("assistant");
		expect(view.messages.slice(firstKept)).toEqual(c.messages.slice(firstKept));
		const tail = c.messages.slice(firstKept).reduce((n, m) => n + messageChars(m), 0);
		expect(tail).toBeGreaterThanOrEqual(T.keepTailTokens * T.charsPerToken);
	});

	test("the cut turn's projection stays byte-identical after it ends; the next cut drops its thinking", () => {
		const c = new Conversation();
		const userA = longTurn(c, 20, "a");
		const cut = decideCut({ messages: c.messages, cut: undefined, settings: T, now: c.now + 1000 });
		if (!cut) throw new Error("expected a cut");
		let prev = projectView(c.messages, cut, T).messages.map(m => JSON.stringify(m));
		c.assistant([{ type: "text", text: "Long job a done." }]);
		const userB = c.user("now the next job");
		for (let k = 0; k < 12; k++) {
			const call = c.call("read", { path: `src/b${k}.ts` });
			c.assistant([{ type: "thinking", thinking: filler(`think b${k}`, 400) }, call]);
			c.result(call, filler(`out b${k}`, 2500));
			const view = projectView(c.messages, cut, T).messages.map(m => JSON.stringify(m));
			expect(view.slice(0, prev.length)).toEqual(prev);
			prev = view;
		}
		const aged = c.messages.filter(m => m.role === "assistant" && (m.timestamp ?? 0) > (userA.timestamp ?? 0) && (m.timestamp ?? 0) <= cut.throughTs);
		expect(aged.length).toBeGreaterThan(0);
		const before = projectView(c.messages, cut, T).messages;
		for (const m of aged) expect(before[c.messages.indexOf(m)]).toBe(m);

		const next = decideCut({ messages: c.messages, cut, settings: T, now: c.now + 1000 });
		if (!next) throw new Error("expected a second cut");
		expect(next.openTurnTs).toBe(userB.timestamp);
		const after = projectView(c.messages, next, T).messages;
		for (const m of aged) expect(hasThinking(after[c.messages.indexOf(m)])).toBe(false);
		c.messages.forEach((m, i) => {
			if ((m.timestamp ?? 0) > (userB.timestamp ?? 0) && m.role === "assistant") expect(after[i]).toBe(m);
		});
	});

	test("the gain of a cut counts the thinking it drops from a turn that has ended", () => {
		const c = new Conversation();
		longTurn(c, 20, "a");
		const cut = decideCut({ messages: c.messages, cut: undefined, settings: T, now: c.now + 1000 });
		c.assistant([{ type: "text", text: "Long job a done." }]);
		longTurn(c, 4, "b");
		const huge = { ...T, batchTokens: 1e9 };
		const cold = decideCut({ messages: c.messages, cut, settings: huge, now: c.now + 2 * 60 * 60_000 });
		if (!cold) throw new Error("expected a cold cut");
		const gain = projectView(c.messages, cold, T).savedChars - projectView(c.messages, cut, T).savedChars;
		const now = c.now + 1000;
		expect(decideCut({ messages: c.messages, cut, settings: { ...T, batchTokens: gain / T.charsPerToken + 1 }, now })).toBeUndefined();
		expect(decideCut({ messages: c.messages, cut, settings: { ...T, batchTokens: gain / T.charsPerToken }, now })?.reason).toBe("batch");
	});

	test("a cut recorded without openTurnTs never changes assistant messages of the turn in progress", () => {
		const c = new Conversation();
		c.turn();
		const user = longTurn(c, 10, "a");
		const manual: CutRecord = { v: 1, throughTs: c.now - 20_000, at: 0, reason: "manual" };
		const view = projectView(c.messages, manual, T);
		expect(view.masked).toBeGreaterThan(0);
		expect(hasThinking(view.messages[1])).toBe(false);
		c.messages.forEach((m, i) => {
			if ((m.timestamp ?? 0) > (user.timestamp ?? 0) && m.role === "assistant") expect(view.messages[i]).toBe(m);
		});
	});
});
