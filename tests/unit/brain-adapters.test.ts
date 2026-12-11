import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { docUnits, libraryUnits, parseSessionLine, readLineAt, sessionUnits, splitMarkdown } from "../../src/brain/adapters";
import { agentText, DirLibrary, removeTempDirs, sessionText, tempDir, toolText, userText } from "./brain-fixtures";

afterAll(removeTempDirs);

describe("library notes", () => {
	test("kind and project come from where the note lives and from its scope", () => {
		const lib = new DirLibrary(tempDir("adapters-lib"));
		lib.write("PM/Memory/2026-12-11 blue green.md", { id: "m-1", kind: "decision", basis: "owner-explicit", state: "active", scope: "project:acme-api", updated: "2026-12-11T16:42:15Z" }, "Blue-green deploys.\n\nWhy: zero downtime.");
		lib.write("PM/Projects/acme-api/Log/2026-12-10.md", null, "- shipped v2");
		lib.write("PM/Projects/acme-api/Open threads.md", null, "- waiting on DNS");
		lib.write("PM/Sessions/2026-12-09 Kickoff (abcd1234).md", null, "Kickoff notes");
		lib.write("_shared/Owner.md", null, "Prefers short answers");
		const one = (rel: string) => libraryUnits(lib, rel, "PM")[0];
		expect(one("PM/Memory/2026-12-11 blue green.md")).toMatchObject({
			id: "l:PM/Memory/2026-12-11 blue green.md",
			kind: "memory",
			memoryKind: "decision",
			state: "active",
			scope: "project:acme-api",
			project: "acme-api",
			title: "2026-12-11 blue green",
			ts: "2026-12-11T16:42:15Z",
			text: "Blue-green deploys.\n\nWhy: zero downtime.",
		});
		expect(one("PM/Projects/acme-api/Log/2026-12-10.md")).toMatchObject({ kind: "log", project: "acme-api", ts: "2026-12-10" });
		expect(one("PM/Projects/acme-api/Open threads.md")).toMatchObject({ kind: "threads", project: "acme-api" });
		expect(one("PM/Sessions/2026-12-09 Kickoff (abcd1234).md")).toMatchObject({ kind: "session-note", ts: "2026-12-09" });
		const owner = one("_shared/Owner.md");
		expect(owner?.kind).toBe("note");
		expect(owner?.project).toBeUndefined();
		expect(libraryUnits(lib, "PM/missing.md", "PM")).toEqual([]);
	});

	test("a front matter project applies only when neither the path nor a project scope names one", () => {
		const lib = new DirLibrary(tempDir("adapters-fmproject"));
		lib.write("PM/Sessions/2026-12-11 Work (abcd1234).md", { project: "globex" }, "Session note");
		lib.write("PM/Memory/scoped.md", { kind: "decision", state: "active", scope: "project:acme-api", project: "globex" }, "Scoped");
		lib.write("PM/Projects/acme-api/Overview.md", { project: "globex" }, "Overview");
		expect(libraryUnits(lib, "PM/Sessions/2026-12-11 Work (abcd1234).md", "PM")[0]?.project).toBe("globex");
		expect(libraryUnits(lib, "PM/Memory/scoped.md", "PM")[0]?.project).toBe("acme-api");
		expect(libraryUnits(lib, "PM/Projects/acme-api/Overview.md", "PM")[0]?.project).toBe("acme-api");
	});

	test("a memory whose front matter the owner broke is read as conflicted", () => {
		const lib = new DirLibrary(tempDir("adapters-broken"));
		lib.writeRaw("PM/Memory/broken.md", "---\nkind: [decision\nstate: active\n---\nStill readable.\n");
		lib.write("PM/Memory/odd.md", { kind: "decision", state: "activ", scope: "all" }, "Typo in state.");
		expect(libraryUnits(lib, "PM/Memory/broken.md", "PM")[0]).toMatchObject({ kind: "memory", state: "conflicted", text: "Still readable." });
		expect(libraryUnits(lib, "PM/Memory/odd.md", "PM")[0]?.state).toBe("conflicted");
	});

	test("links come from front matter and wikilinks, without brackets or aliases", () => {
		const lib = new DirLibrary(tempDir("adapters-links"));
		lib.write(
			"PM/Memory/new.md",
			{ kind: "decision", state: "active", scope: "all", supersedes: ["[[old one]]"], about: ["[[code-reviewer]]"], sources: ["session:3f2a91c0/7b1e44d2", "doc:docs/decisions.md@sha256:ab12"] },
			"See [[Owner|the owner]] and [[old one#Why]].",
		);
		expect(libraryUnits(lib, "PM/Memory/new.md", "PM")[0]?.links).toEqual([
			["supersedes", "old one"],
			["about", "code-reviewer"],
			["source", "session:3f2a91c0/7b1e44d2"],
			["source", "doc:docs/decisions.md@sha256:ab12"],
			["links-to", "Owner"],
			["links-to", "old one"],
		]);
	});

	test("long notes split at ## headings; fenced code and short notes stay whole", () => {
		const lib = new DirLibrary(tempDir("adapters-split"));
		const filler = "word ".repeat(400);
		const body = [
			"# Overview",
			"Intro text",
			"## Goals",
			filler,
			"```md",
			"## not a heading",
			"```",
			"### Sub point stays in Goals",
			"## Risks",
			`${filler} [[Risk register]]`,
			"## Goals",
			"second goals section",
		].join("\n");
		lib.write("PM/Projects/acme-api/Overview.md", null, body);
		const units = libraryUnits(lib, "PM/Projects/acme-api/Overview.md", "PM");
		expect(units.map(u => [u.id, u.title])).toEqual([
			["l:PM/Projects/acme-api/Overview.md", "Overview"],
			["l:PM/Projects/acme-api/Overview.md#Goals", "Overview#Goals"],
			["l:PM/Projects/acme-api/Overview.md#Risks", "Overview#Risks"],
			["l:PM/Projects/acme-api/Overview.md#Goals (2)", "Overview#Goals (2)"],
		]);
		expect(units[0]?.anchor).toBeUndefined();
		expect(units[1]?.text).toContain("## not a heading");
		expect(units[1]?.text).toContain("### Sub point stays in Goals");
		expect(units[2]?.links).toEqual([["links-to", "Risk register"]]);
		expect(units.every(u => u.project === "acme-api")).toBe(true);
		lib.write("PM/short.md", null, "# Title\n## A\nshort");
		expect(libraryUnits(lib, "PM/short.md", "PM").map(u => u.id)).toEqual(["l:PM/short.md"]);
	});

	test("when nothing precedes the first heading, that section is the head", () => {
		expect(splitMarkdown("## First\nbody\n## Second\nmore", 2)).toEqual([{ text: "## First\nbody" }, { anchor: "Second", text: "## Second\nmore" }]);
	});
});

describe("session journals", () => {
	const SID = "01a23d26-958e-723b-9061-0ecfba6c0372";

	function journal(entries: Record<string, unknown>[]): string {
		const file = path.join(tempDir("adapters-session"), `2026-12-11T10-00-00-000Z_${SID}.jsonl`);
		fs.writeFileSync(file, sessionText(SID, "/work/acme-api", entries));
		return file;
	}

	const projectOf = (cwd: string) => (cwd.startsWith("/work/acme-api") ? "acme-api" : undefined);

	test("owner words, agent replies, tool output, custom messages and summaries become units", () => {
		const file = journal([
			userText("u1", "Make this a backlog item"),
			userText("u2", "synthetic nudge", { synthetic: true }),
			userText("u3", "agent-attributed text", { attribution: "agent" }),
			agentText("a1", "Done: added to the backlog."),
			{ type: "message", id: "a2", timestamp: "2026-12-11T10:00:30Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "only thinking" }] } },
			toolText("t1", "bash", "exit 0"),
			toolText("t2", "brain_search", "Background retrieved from memory: an earlier bundle"),
			{ type: "custom_message", id: "c1", timestamp: "2026-12-11T10:01:00Z", customType: "session-stop-continuation", content: "Before you finish…", display: false },
			{ type: "custom_message", id: "c2", timestamp: "2026-12-11T10:01:01Z", customType: "omp-bots/recall", content: "recalled text", display: false },
			{ type: "compaction", id: "k1", timestamp: "2026-12-11T10:02:00Z", summary: "Earlier we planned the release.", firstKeptEntryId: "a1", tokensBefore: 1000 },
			{ type: "compaction", id: "k2", timestamp: "2026-12-11T10:03:00Z", summary: "Our own fold.", firstKeptEntryId: "a1", tokensBefore: 1000, details: { omp_bots: { v: 1, digestChars: 10 } } },
			{ type: "custom", id: "x1", timestamp: "2026-12-11T10:04:00Z", customType: "omp-bots/cut", data: {} },
		]);
		const read = sessionUnits(file, { projectOf });
		expect(read.sessionId).toBe(SID);
		expect(read.cwd).toBe("/work/acme-api");
		expect(read.endOffset).toBe(fs.statSync(file).size);
		expect(read.units.map(u => [u.id, u.kind, u.title, u.text, u.embed])).toEqual([
			[`s:${SID}/u1`, "owner", "Owner", "Make this a backlog item", true],
			[`s:${SID}/a1`, "agent", "Agent", "Done: added to the backlog.", true],
			[`s:${SID}/t1`, "tool", "bash output", "exit 0", false],
			[`s:${SID}/c1`, "tool", "session-stop-continuation", "Before you finish…", false],
			[`s:${SID}/k1`, "summary", "Compaction summary", "Earlier we planned the release.", true],
		]);
		for (const u of read.units) {
			expect(u.project).toBe("acme-api");
			expect(u.path).toBe(file);
			const line = readLineAt(file, u.offset ?? -1);
			expect(parseSessionLine(line ?? "")?.id).toBe(u.id.split("/").pop() ?? "");
		}
		expect(read.units[0]?.ts).toMatch(/^2026-12-11T/);
	});

	test("reading from an offset returns only new lines and leaves a partial last line for later", () => {
		const file = journal([userText("u1", "first question")]);
		const first = sessionUnits(file, { projectOf });
		fs.appendFileSync(file, `${JSON.stringify(agentText("a1", "first answer"))}\n${JSON.stringify(userText("u2", "half written")).slice(0, 20)}`);
		const next = sessionUnits(file, { projectOf, fromOffset: first.endOffset });
		expect(next.units.map(u => u.id)).toEqual([`s:${SID}/a1`]);
		expect(next.endOffset).toBeLessThan(fs.statSync(file).size);
		expect(sessionUnits(file, { projectOf, fromOffset: next.endOffset }).units).toEqual([]);
	});

	test("a journal without its header yet yields nothing", () => {
		const file = path.join(tempDir("adapters-noheader"), "x.jsonl");
		fs.writeFileSync(file, `${JSON.stringify({ type: "title", v: 1, title: "t" })}\n`);
		expect(sessionUnits(file, { projectOf })).toEqual({ units: [], endOffset: 0, sessionId: "", cwd: "" });
	});
});

describe("project documents", () => {
	test("Markdown docs split at headings up to level 3, front matter skipped; other files stay whole", () => {
		const root = tempDir("adapters-docs");
		fs.mkdirSync(path.join(root, "docs"));
		fs.writeFileSync(
			path.join(root, "docs", "decisions.md"),
			"---\ntitle: Decisions\n---\n# Decisions\nLedger.\n## D-001 Review policy\nDifferent family.\n### Why\nBlind spots.\n#### Detail stays\nx\n",
		);
		fs.writeFileSync(path.join(root, "notes.txt"), "# not a heading in a text file\nplain");
		const units = docUnits("acme-api", root, "docs/decisions.md");
		expect(units.map(u => u.id)).toEqual([
			"d:acme-api/docs/decisions.md",
			"d:acme-api/docs/decisions.md#D-001 Review policy",
			"d:acme-api/docs/decisions.md#Why",
		]);
		expect(units[0]).toMatchObject({ source: "doc", kind: "doc", path: "docs/decisions.md", project: "acme-api", title: "docs/decisions.md", embed: true });
		expect(units[0]?.text).not.toContain("title: Decisions");
		expect(units[2]?.text).toContain("#### Detail stays");
		expect(docUnits("acme-api", root, "notes.txt").map(u => u.text)).toEqual(["# not a heading in a text file\nplain"]);
		expect(docUnits("acme-api", root, "gone.md")).toEqual([]);
	});
});
