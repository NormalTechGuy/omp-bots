import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ObserverSettings, SessionEntryLike } from "../../src/core/types";
import { Observer } from "../../src/observer/runner";
import { activeWorkPath, findSessionNote, logPath, threadsPath } from "../../src/observer/apply";
import { FakeCaller, agent, at, memoryStore, owner, tempLibrary, toolResult } from "./observer-fakes";

const SID = "9f8e7d6c-0000-4000-8000-000000000001";
const NOW = new Date(at(12, 0));
const DAY = NOW.toISOString().slice(0, 10);

const settings: ObserverSettings = { enabled: true, model: "@smol", idleMinutes: 10, minNewTokens: 20, autoCommit: true };

const answer = JSON.stringify({
	sessionTitle: "Release planning",
	sessionSummary: "Planned the weekly release.",
	observations: [{ time: "11:00", priority: "high", text: "Owner set a weekly cadence.", refs: ["e1"] }],
	threads: [{ title: "Release notes", status: "open", detail: "Draft started" }],
	activeWork: [{ item: "#12 release notes", status: "active", worker: "Writer", sha: "abc1234", evidence: ["ci/run/7"], next: "review" }],
	commitments: [],
	waitingOnOwner: [],
	decisions: [],
	memories: [{ statement: "Releases go out weekly", kind: "decision", scope: "project", entryId: "o0" }],
});

/** Owner and agent turns; each pair serializes to roughly 100 characters. */
function conversation(pairs: number, from = 0): SessionEntryLike[] {
	const out: SessionEntryLike[] = [];
	for (let i = from; i < from + pairs; i++) {
		out.push(owner(`o${i}`, at(11, i), `Please ship release step number ${i} today.`));
		out.push(agent(`a${i}`, at(11, i), [{ type: "text", text: `Shipping release step ${i} now.` }]));
	}
	return out;
}

function setup(over: Partial<ObserverSettings> = {}, answers = [{ text: answer, costUsd: 0.003 }]) {
	const lib = tempLibrary();
	const memory = memoryStore(lib);
	const caller = new FakeCaller(answers);
	const stateFile = path.join(lib.root, ".omp-bots", "pm-observer.json");
	const commits: string[] = [];
	const observer = new Observer({
		caller,
		lib,
		memory,
		stateFile,
		settings: { ...settings, ...over },
		agentFolder: "PM",
		now: () => NOW,
		commit: (_root, message) => {
			commits.push(message);
			return { committed: true, sha: "abc123" };
		},
	});
	const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
	return { lib, memory, caller, observer, stateFile, commits, state };
}

describe("Observer.due", () => {
	const threshold = settings.minNewTokens * 2.3;

	test("needs enough new conversation and idleness, or four times as much regardless", () => {
		const { observer } = setup();
		const some = conversation(1);
		const lots = conversation(5);
		expect(observer.pending(SID, some).newChars).toBeGreaterThanOrEqual(threshold);
		expect(observer.pending(SID, some).newChars).toBeLessThan(4 * threshold);
		expect(observer.pending(SID, lots).newChars).toBeGreaterThanOrEqual(4 * threshold);

		const busy = NOW.getTime() - 60_000;
		const idle = NOW.getTime() - 10 * 60_000;
		expect(observer.due(SID, some, busy)).toBe(false);
		expect(observer.due(SID, some, idle)).toBe(true);
		expect(observer.due(SID, lots, busy)).toBe(true);
		expect(observer.due(SID, [owner("x", at(11, 0), "ok")], idle)).toBe(false);
	});

	test("never due when disabled", () => {
		const { observer } = setup({ enabled: false });
		expect(observer.due(SID, conversation(5), 0)).toBe(false);
	});
});

describe("Observer.run", () => {
	test("writes notes, records spend and the last entry, commits; the next run sees only new entries", async () => {
		const { observer, caller, commits, state, lib } = setup({}, [
			{ text: answer, costUsd: 0.003 },
			{ text: answer, costUsd: 0 },
		]);
		const first = conversation(2);
		const run = await observer.run({ sessionId: SID, entries: first, project: "acme-api" });
		expect(run.ran).toBe(true);
		expect(run.reason).toBeUndefined();
		expect(run.costUsd).toBe(0.003);
		expect(run.candidates).toBe(1);
		expect(run.committed).toBe("abc123");
		expect(run.wrote).toContain("PM/Projects/acme-api/Open threads.md");
		expect(commits).toEqual(["PM: notes for Release planning"]);
		expect(caller.calls[0]?.maxTokens).toBe(6000);
		expect(state().sessions[SID].lastEntryId).toBe("a1");
		expect(state().spend[DAY]).toBe(0.003);

		expect(await observer.run({ sessionId: SID, entries: first, project: "acme-api" })).toMatchObject({ ran: false, costUsd: 0 });
		expect(caller.calls).toHaveLength(1);

		const second = await observer.run({ sessionId: SID, entries: [...first, ...conversation(1, 2)], project: "acme-api" });
		expect(second.ran).toBe(true);
		const user = caller.calls[1]?.user ?? "";
		expect(user).toContain("#o2");
		expect(user).not.toContain("#o1");
		expect(user).toContain("Planned the weekly release.");
		expect(user).toContain("- **Release notes**: Draft started");
		expect(user).toContain("## Current active work\n# Active work\n\n- **#12 release notes**\n  - Worker: Writer\n  - Last SHA: abc1234");
		expect(user).toContain("- Releases go out weekly");
		expect(state().sessions[SID].lastEntryId).toBe("a2");
		expect(state().spend[DAY]).toBe(0.003);
		expect(second.costUsd).toBe(0);
		expect(lib.list("PM/Sessions")).toHaveLength(1);
	});

	test("overlapping observations retain both sessions, local handoffs and a combined log, even with the same title and id prefix", async () => {
		const sibling = `${SID.slice(0, -1)}2`;
		const second = JSON.stringify({
			...JSON.parse(answer),
			threads: [{ title: "Design review", status: "blocked", detail: "Needs changes" }],
			activeWork: [{ item: "Draft specification", status: "active" }],
			observations: [{ priority: "medium", text: "Review started." }],
		});
		const { lib, observer, state, caller, memory } = setup({}, [
			{ text: answer, costUsd: 0.003 }, { text: second, costUsd: 0.007 }, { text: "{}", costUsd: 0 },
		]);
		await Promise.all([
			observer.run({ sessionId: SID, entries: conversation(1) }),
			observer.run({ sessionId: sibling, entries: conversation(2) }),
		]);
		expect(state().sessions[SID].lastEntryId).toBe("a0");
		expect(state().sessions[sibling].lastEntryId).toBe("a1");
		expect(state().spend[DAY]).toBeCloseTo(0.01);
		expect(memory.list()).toHaveLength(1);
		expect(findSessionNote(lib, "PM", SID)).toBeDefined();
		expect(findSessionNote(lib, "PM", sibling)).toBeDefined();
		const log = lib.read(logPath("PM", "2026-12-11"))?.body;
		expect(log).toContain("Owner set a weekly cadence.");
		expect(log).toContain("Review started.");
		expect(lib.read(activeWorkPath("PM"))?.body).toContain("#12 release notes");
		expect(lib.read(activeWorkPath("PM"))?.body).toContain("Draft specification");
		expect(lib.read(threadsPath("PM"))?.body).toContain("Design review");
		expect(lib.read(threadsPath("PM"))?.body).toContain("Release notes");
		expect(lib.read(activeWorkPath("PM", undefined, sibling))?.body).not.toContain("#12 release notes");
		await observer.run({ sessionId: SID, entries: conversation(2) });
		const prompt = caller.calls.at(-1)?.user;
		expect(prompt).toContain("#12 release notes");
		expect(prompt).not.toContain("Draft specification");
		expect(prompt).not.toContain("Design review");
	});

	test("an overlapping retry cannot publish or log a completed span twice", async () => {
		const { observer, state, lib } = setup({}, [1, 2].map(costUsd => ({ text: answer, costUsd })));
		const [first, stale] = await Promise.all([
			observer.run({ sessionId: SID, entries: conversation(2) }),
			observer.run({ sessionId: SID, entries: conversation(1) }),
		]);
		expect(first.wrote).toContain(logPath("PM", "2026-12-11"));
		expect(stale.wrote).toEqual([]);
		expect(stale.awareness).toBeUndefined();
		expect(state().sessions[SID].lastEntryId).toBe("a1");
		expect(state().spend[DAY]).toBe(3);
		expect(lib.read(logPath("PM", "2026-12-11"))?.body.match(/Owner set/g)).toHaveLength(1);
	});

	test("only speech-sourced extracts reach awareness, with decisions separated from proposals", async () => {
		const entries: SessionEntryLike[] = [
			agent("p", at(10, 1), [{ type: "text", text: "I propose weekly releases." }]),
			owner("d", at(10, 2), "Monthly releases approved instead. The token is confidential."),
			toolResult("t", at(10, 3), "Tool-only marker"),
			{ type: "custom_message", customType: "omp-bots/recall", content: "Injected sibling marker", id: "r", timestamp: NOW.toISOString() },
			{ type: "message", id: "c", timestamp: NOW.toISOString(), message: {
				role: "custom", customType: "omp-bots/awareness", content: "Another injected marker", display: false, timestamp: at(10, 4),
			} },
		];
		const text = JSON.stringify({
			sessionSummary: "Internal notes with Tool-only marker",
			decisions: [{ text: "Monthly releases", entryId: "d", quote: "Monthly releases approved instead." }],
			awareness: [
				{ kind: "Confirmed", entryId: "p", text: "weekly releases" },
				{ kind: "Work", entryId: "d", text: "token is confidential" },
				{ kind: "Blocked", entryId: "t", text: "Tool-only marker" },
				{ kind: "Blocked", entryId: "d", text: "Tool-only marker" },
				{ kind: "Work", entryId: "r", text: "Injected sibling marker" },
				{ kind: "Proposed", entryId: "p", text: "Weekly releases" },
				{ kind: "Confirmed", entryId: "d", text: "Monthly releases" },
			],
		});
		const { observer, caller, lib } = setup({}, [{ text, costUsd: 0 }]);
		const run = await observer.run({ sessionId: SID, entries });
		const summary = "Proposed: Weekly releases; Confirmed: Monthly releases";
		expect(run.awareness).toEqual({ summary, through: "c" });
		expect(lib.read(findSessionNote(lib, "PM", SID)!)?.body).toContain(summary);
		expect(caller.calls[0]?.user).not.toContain("Injected sibling marker");
		expect(caller.calls[0]?.user).not.toContain("Another injected marker");
		expect((await observer.run({ sessionId: SID, entries })).awareness).toBeUndefined();
	});

	test("has no spending cap: runs whatever was spent today", async () => {
		const { observer, caller, stateFile, state } = setup();
		fs.mkdirSync(path.dirname(stateFile), { recursive: true });
		fs.writeFileSync(stateFile, JSON.stringify({ v: 1, sessions: {}, spend: { [DAY]: 1000 } }));
		expect((await observer.run({ sessionId: SID, entries: conversation(2) })).ran).toBe(true);
		expect(caller.calls).toHaveLength(1);
		expect(state().spend[DAY]).toBeCloseTo(1000.003, 10);
	});

	test("observedThrough is the time of the last observed entry", async () => {
		const { observer } = setup();
		const entries = conversation(2);
		expect(observer.observedThrough(SID, entries)).toBeUndefined();
		await observer.run({ sessionId: SID, entries });
		const last = entries.at(-1);
		expect(observer.observedThrough(SID, entries)).toBe(last?.message?.timestamp ?? Date.parse(last?.timestamp ?? ""));
	});

	test("an unusable answer records the spend but does not advance the session", async () => {
		const { observer, caller, state, lib } = setup({}, [
			{ text: "Sorry, I cannot help with that.", costUsd: 0.001 },
			{ text: answer, costUsd: 0.002 },
		]);
		const entries = conversation(2);
		const failed = await observer.run({ sessionId: SID, entries });
		expect(failed.ran).toBe(true);
		expect(failed.reason).toContain("no JSON object");
		expect(failed.wrote).toEqual([]);
		expect(failed.costUsd).toBe(0.001);
		expect(state().spend[DAY]).toBe(0.001);
		expect(state().sessions[SID]).toBeUndefined();
		expect(lib.list("PM", { recursive: true })).toEqual([]);

		await observer.run({ sessionId: SID, entries });
		expect(caller.calls[1]?.user).toBe(caller.calls[0]?.user);
		expect(state().sessions[SID].lastEntryId).toBe("a1");
	});

	test("a failed model call spends nothing and keeps the session where it was", async () => {
		const { observer, stateFile } = setup({}, []);
		const run = await observer.run({ sessionId: SID, entries: conversation(2) });
		expect(run).toMatchObject({ ran: false, costUsd: 0 });
		expect(run.reason).toContain("model call failed");
		expect(fs.existsSync(stateFile)).toBe(false);
	});

	test("disabled or nothing pending: no call", async () => {
		const off = setup({ enabled: false });
		expect((await off.observer.run({ sessionId: SID, entries: conversation(2) })).ran).toBe(false);
		const empty = setup();
		const run = await empty.observer.run({ sessionId: SID, entries: [{ type: "model_usage", id: "u", timestamp: NOW.toISOString() }] });
		expect(run.reason).toBe("nothing new to observe");
		expect(off.caller.calls.length + empty.caller.calls.length).toBe(0);
	});
});
