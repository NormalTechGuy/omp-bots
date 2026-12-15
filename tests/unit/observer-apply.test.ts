import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { activeWorkPath, applyObservation, findSessionNote, logPath, threadsPath } from "../../src/observer/apply";
import type { ObserverOutput } from "../../src/observer/prompt";
import { at, memoryStore, tempLibrary } from "./observer-fakes";

const SID = "1a2b3c4d-5e6f-7a8b-9c0d-112233445566";

function output(over: Partial<ObserverOutput> = {}): ObserverOutput {
	return {
		sessionTitle: "Release planning",
		sessionSummary: "Planned the weekly release.",
		observations: [{ time: "09:05", priority: "high", text: "Owner set a weekly release cadence.", refs: ["e1"] }],
		threads: [
			{ title: "Release notes", status: "open", detail: "Draft started", next: "Send the draft" },
			{ title: "Changelog wording", status: "waiting-on-owner", detail: "Two options sent" },
		],
		activeWork: [],
		commitments: [{ text: "Send the draft", due: "17:00" }],
		waitingOnOwner: [{ text: "Pick the changelog wording" }],
		decisions: [{ text: "Release weekly", why: "smaller changes are easier to review", quote: "ship it every week", entryId: "e1" }],
		memories: [],
		...over,
	};
}

function setup() {
	const lib = tempLibrary();
	const memory = memoryStore(lib);
	const ctx = {
		lib,
		memory,
		agentFolder: "PM",
		project: "acme-api",
		sessionId: SID,
		sessionDate: new Date(at(9, 0)),
		now: new Date(at(10, 0)),
		spanFrom: at(9, 5),
		spanTo: at(9, 40),
	};
	return { lib, memory, ctx };
}

describe("applyObservation", () => {
	test("writes the log section, the session note and the open threads note", () => {
		const { lib, ctx } = setup();
		const wrote = applyObservation(output(), ctx);
		const sessionRel = "PM/Sessions/2026-12-11 Release planning (1a2b3c4d).md";
		const log = logPath("PM", "2026-12-11", "acme-api");
		expect(wrote).toEqual([sessionRel, log, threadsPath("PM", "acme-api", SID), threadsPath("PM", "acme-api")]);

		const logBody = lib.read(log)?.body ?? "";
		expect(logBody).toContain("## 09:05–09:40");
		expect(logBody).toContain("- 🔴 09:05 Owner set a weekly release cadence. ([[2026-12-11 Release planning (1a2b3c4d)]])");
		expect(logBody).toContain("### Commitments\n\n- Send the draft (due 17:00)");
		expect(logBody).toContain("### Waiting on owner\n\n- Pick the changelog wording");
		expect(logBody).toContain('- Release weekly Why: smaller changes are easier to review Owner: "ship it every week"');

		const session = lib.read(sessionRel);
		expect(session?.fm).toMatchObject({ kind: "session-note", session: SID, project: "acme-api" });
		expect(session?.body).toContain("Planned the weekly release.");
		expect(session?.body).toContain("## Decisions");

		const threads = lib.read("PM/Projects/acme-api/Open threads.md")?.body ?? "";
		expect(threads).toContain("## Open\n\n- **Release notes**: Draft started Next: Send the draft");
		expect(threads).toContain("## Waiting on owner\n\n- **Changelog wording**: Two options sent");
	});

	test("a second run for the same session updates its note in place, keeping the first file name", () => {
		const { lib, ctx } = setup();
		applyObservation(output(), ctx);
		const later = { ...ctx, now: new Date(at(11, 0)) };
		applyObservation(
			output({
				sessionTitle: "Release planning and changelog",
				sessionSummary: "Planned the release and settled the changelog.",
				decisions: [{ text: "Changelog in plain words", why: "the owner reads it on the phone" }],
			}),
			later,
		);
		const notes = lib.list("PM/Sessions");
		expect(notes).toEqual(["PM/Sessions/2026-12-11 Release planning (1a2b3c4d).md"]);
		const note = lib.read(notes[0] ?? "");
		expect(note?.body).toStartWith("# Release planning and changelog\n\nPlanned the release and settled the changelog.");
		expect(note?.body).toContain("- Release weekly");
		expect(note?.body).toContain("- Changelog in plain words");
		expect(note?.fm?.started).toBe(new Date(at(9, 0)).toISOString());
		expect(note?.fm?.updated).toBe(new Date(at(11, 0)).toISOString());
		expect(lib.read(logPath("PM", "2026-12-11", "acme-api"))?.body.match(/^## /gm)).toHaveLength(2);
	});

	test("an owner-edited session note and log are appended to, never rewritten", () => {
		const { lib, ctx } = setup();
		applyObservation(output(), ctx);
		const sessionRel = findSessionNote(lib, "PM", SID) ?? "";
		const log = logPath("PM", "2026-12-11", "acme-api");
		fs.appendFileSync(lib.abs(sessionRel), "\nOWNER: the cadence is weekly, not daily.\n");
		fs.appendFileSync(lib.abs(log), "\nOWNER LOG NOTE\n");
		applyObservation(output({ sessionTitle: "Renamed", sessionSummary: "Second span." }), { ...ctx, now: new Date(at(12, 30)) });
		const session = lib.read(sessionRel)?.body ?? "";
		expect(session).toContain("OWNER: the cadence is weekly, not daily.");
		expect(session).toStartWith("# Release planning\n\nPlanned the weekly release.");
		expect(session).toContain("## Update 2026-12-11 12:30\n\nSecond span.");
		const logBody = lib.read(log)?.body ?? "";
		expect(logBody).toContain("OWNER LOG NOTE");
		expect(logBody.indexOf("OWNER LOG NOTE")).toBeLessThan(logBody.lastIndexOf("## 09:05–09:40"));
	});

	test("done threads are logged once and leave the threads note; an empty list keeps the note", () => {
		const { lib, ctx } = setup();
		applyObservation(output(), ctx);
		applyObservation(
			output({
				observations: [],
				threads: [
					{ title: "Release notes", status: "done", detail: "Sent" },
					{ title: "Changelog wording", status: "blocked", detail: "Owner away" },
				],
			}),
			ctx,
		);
		const threads = lib.read(threadsPath("PM", "acme-api"))?.body ?? "";
		expect(threads).not.toContain("Release notes");
		expect(threads).toContain("## Blocked\n\n- **Changelog wording**: Owner away");
		expect(lib.read(logPath("PM", "2026-12-11", "acme-api"))?.body).toContain("### Closed threads\n\n- Release notes: Sent");

		applyObservation(output({ threads: [] }), ctx);
		expect(lib.read(threadsPath("PM", "acme-api"))?.body).toBe(threads);
	});

	test("the active work note lists items in flight with their fields; done items leave it; an empty list keeps it", () => {
		const { lib, ctx } = setup();
		const rel = activeWorkPath("PM", "acme-api");
		const wrote = applyObservation(
			output({
				activeWork: [
					{ item: "#66 citation fix", status: "active", worker: "Fix66", checkout: "/wt/66", sha: "abc1234", evidence: ["ci/401", "shots/a.png"], next: "senior review CLEAR" },
					{ item: "#52 dedupe", status: "active", evidence: [] },
				],
			}),
			ctx,
		);
		expect(wrote).toContain(rel);
		const first = lib.read(rel);
		expect(first?.fm).toMatchObject({ kind: "active-work", project: "acme-api" });
		expect(first?.body).toBe(
			"# Active work\n\n- **#66 citation fix**\n  - Worker: Fix66\n  - Checkout: /wt/66\n  - Last SHA: abc1234\n  - Evidence: ci/401; shots/a.png\n  - Next gate: senior review CLEAR\n- **#52 dedupe**\n",
		);

		applyObservation(output({ activeWork: [] }), ctx);
		expect(lib.read(rel)?.body).toBe(first?.body);

		applyObservation(output({ activeWork: [{ item: "#66 citation fix", status: "done", evidence: [] }, { item: "#52 dedupe", status: "done", evidence: [] }] }), ctx);
		expect(lib.read(rel)?.body).toBe("# Active work\n\nNothing in flight.\n");
	});

	test("memory proposals become observed candidates, deduplicated against existing memories", () => {
		const { lib, memory, ctx } = setup();
		memory.remember({ statement: "Release notes go out weekly.", kind: "decision", scope: "project:acme-api", basis: "owner-explicit" });
		memory.remember({ statement: "Prefer short status updates", kind: "preference", scope: "all", basis: "observed" });
		const withdrawn = memory.remember({ statement: "Use tabs everywhere", kind: "preference", scope: "all", basis: "owner-explicit" });
		memory.setState(withdrawn.path, "withdrawn", "owner changed their mind");
		const wrote = applyObservation(
			output({
				memories: [
					{ statement: "release notes go OUT weekly", kind: "decision", scope: "project", entryId: "e1" },
					{ statement: "Prefer short status updates please", kind: "preference", scope: "all", entryId: "e1" },
					{ statement: "Use tabs everywhere", kind: "preference", scope: "all", quote: "tabs, always", entryId: "e1" },
					{ statement: "Use tabs everywhere.", kind: "preference", scope: "all", entryId: "e1" },
					{ statement: "Review goes to another model family", kind: "lesson", scope: "project", why: "same family repeats blind spots", entryId: "e9" },
				],
			}),
			{ ...ctx, spanIds: ["e1", "e2"] },
		);
		const added = memory.list().filter(m => m.path !== withdrawn.path && m.statement === "Use tabs everywhere");
		expect(added).toHaveLength(1);
		const [note] = added;
		expect(note?.fm).toMatchObject({ basis: "observed", state: "candidate", scope: "all", quote: "tabs, always", sources: [`session:${SID}/e1`] });
		expect(memory.list({ states: ["candidate"] }).map(m => m.statement).sort()).toEqual(["Prefer short status updates", "Use tabs everywhere"]);
		expect(wrote[0]).toBe(note?.path);
		const link = `[[${(note?.path ?? "").replace(/^PM\/Memory\//, "").replace(/\.md$/, "")}]]`;
		expect(lib.read(findSessionNote(lib, "PM", SID) ?? "")?.body).toContain(`## Memories\n\n- ${link}`);
	});

	test("a shorter restatement of an existing memory is not proposed again", () => {
		const { memory, ctx } = setup();
		memory.remember({
			statement: "Offline map packs move from v1 to v2 because of app store review delays; MapLibre stays the map library for the app",
			kind: "decision",
			scope: "project:acme-api",
			basis: "owner-explicit",
		});
		applyObservation(
			output({ memories: [{ statement: "Offline map packs move from v1 to v2 because of app store review delays", kind: "decision", scope: "project", entryId: "e1" }] }),
			{ ...ctx, spanIds: ["e1"] },
		);
		expect(memory.list({ states: ["candidate"] })).toHaveLength(0);
	});

	test("project-scoped proposals get the project scope; without a project they apply to all", () => {
		const { memory, ctx } = setup();
		const proposal = output({ memories: [{ statement: "Deploys need a green pipeline", kind: "lesson", scope: "project", entryId: "e1" }] });
		applyObservation(proposal, ctx);
		expect(memory.list()[0]?.fm.scope).toBe("project:acme-api");
		const other = setup();
		applyObservation(proposal, { ...other.ctx, project: undefined });
		expect(other.memory.list()[0]?.fm.scope).toBe("all");
		expect(other.lib.list("PM/Log")).toEqual(["PM/Log/2026-12-11.md"]);
	});

	test("credential-shaped strings never reach the library", () => {
		const { lib, ctx } = setup();
		const token = `glpat-${"a1B2".repeat(6)}`;
		applyObservation(output({ observations: [{ priority: "medium", text: `Used token ${token} to push`, refs: [] }] }), ctx);
		const logBody = lib.read(logPath("PM", "2026-12-11", "acme-api"))?.body ?? "";
		expect(logBody).not.toContain(token);
		expect(logBody).toContain("Used token [redacted] to push");
	});
});
