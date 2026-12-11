import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ObserverSettings, SessionEntryLike } from "../../src/core/types";
import { estimateCostUsd, Observer } from "../../src/observer/runner";
import { FakeCaller, agent, at, memoryStore, owner, tempLibrary } from "./observer-fakes";

const SID = "9f8e7d6c-0000-4000-8000-000000000001";
const NOW = new Date(at(12, 0));
const DAY = NOW.toISOString().slice(0, 10);

const settings: ObserverSettings = { enabled: true, model: "@smol", dailyCapUsd: 1, idleMinutes: 10, minNewTokens: 20, autoCommit: true };

const answer = JSON.stringify({
	sessionTitle: "Release planning",
	sessionSummary: "Planned the weekly release.",
	observations: [{ time: "11:00", priority: "high", text: "Owner set a weekly cadence.", refs: ["e1"] }],
	threads: [{ title: "Release notes", status: "open", detail: "Draft started" }],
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
		expect(caller.calls[0]?.maxTokens).toBe(4000);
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
		expect(user).toContain("- Releases go out weekly");
		expect(state().sessions[SID].lastEntryId).toBe("a2");
		expect(state().spend[DAY]).toBeCloseTo(0.003 + second.costUsd, 10);
		expect(second.costUsd).toBeGreaterThan(0);
		expect(lib.list("PM/Sessions")).toHaveLength(1);
	});

	test("refuses before calling when today's spend reached the cap or the estimate would pass it", async () => {
		const { observer, caller, stateFile } = setup();
		fs.mkdirSync(path.dirname(stateFile), { recursive: true });
		fs.writeFileSync(stateFile, JSON.stringify({ v: 1, sessions: {}, spend: { [DAY]: 1 } }));
		const atCap = await observer.run({ sessionId: SID, entries: conversation(2) });
		expect(atCap).toMatchObject({ ran: false, costUsd: 0 });
		expect(atCap.reason).toContain("daily cap");

		fs.writeFileSync(stateFile, JSON.stringify({ v: 1, sessions: {}, spend: { [DAY]: 1 - estimateCostUsd(0) / 2 } }));
		const nearCap = await observer.run({ sessionId: SID, entries: conversation(2) });
		expect(nearCap.ran).toBe(false);
		expect(nearCap.reason).toContain("estimated");
		expect(caller.calls).toHaveLength(0);
	});

	test("yesterday's spend does not count against today", async () => {
		const { observer, caller, stateFile } = setup();
		fs.mkdirSync(path.dirname(stateFile), { recursive: true });
		fs.writeFileSync(stateFile, JSON.stringify({ v: 1, sessions: {}, spend: { "2000-01-01": 5 } }));
		expect((await observer.run({ sessionId: SID, entries: conversation(2) })).ran).toBe(true);
		expect(caller.calls).toHaveLength(1);
	});

	test("an unusable answer records the spend but does not advance the session", async () => {
		const { observer, caller, state, lib } = setup({}, [
			{ text: "Sorry, I cannot help with that.", costUsd: 0 },
			{ text: answer, costUsd: 0.002 },
		]);
		const entries = conversation(2);
		const failed = await observer.run({ sessionId: SID, entries });
		expect(failed.ran).toBe(true);
		expect(failed.reason).toContain("no JSON object");
		expect(failed.wrote).toEqual([]);
		expect(failed.costUsd).toBeGreaterThan(0);
		expect(state().spend[DAY]).toBe(failed.costUsd);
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
