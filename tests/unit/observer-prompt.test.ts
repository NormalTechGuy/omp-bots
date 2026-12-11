import { describe, expect, test } from "bun:test";
import { parseObserverOutput } from "../../src/observer/prompt";

const answer = {
	sessionTitle: "Release notes",
	sessionSummary: "Wrote the release notes.",
	observations: [
		{ time: "09:05", priority: "high", text: "Owner asked for release notes today.", refs: ["e1"] },
		{ time: "09:06", priority: "urgent", text: "bad priority", refs: [] },
		{ priority: "low", refs: ["e2"] },
	],
	threads: [
		{ title: "Release notes", status: "open", detail: "Draft started", next: "Send draft" },
		{ title: "Bad", status: "someday", detail: "" },
	],
	commitments: [{ text: "Send the draft by 17:00", due: "17:00" }, { due: "x" }],
	waitingOnOwner: [{ text: "Approve the changelog wording" }, "not an object"],
	decisions: [{ text: "Ship weekly", why: "less risk", quote: "ship it every week", entryId: "e1" }],
	memories: [
		{ statement: "Release notes go out weekly.", kind: "decision", scope: "project", why: "less risk", quote: "ship it every week", entryId: "e1" },
		{ statement: "No entry id", kind: "lesson", scope: "all" },
		{ statement: "Bad kind", kind: "opinion", scope: "all", entryId: "e1" },
	],
};

describe("parseObserverOutput", () => {
	test("reads a fenced answer with prose around it and drops malformed items", () => {
		const text = `Here are the notes:\n\`\`\`json\n${JSON.stringify(answer, null, 2)}\n\`\`\`\nLet me know if you need more {details}.`;
		const parsed = parseObserverOutput(text);
		if (!parsed.ok) throw new Error(parsed.error);
		expect(parsed.value.sessionTitle).toBe("Release notes");
		expect(parsed.value.observations).toEqual([{ time: "09:05", priority: "high", text: "Owner asked for release notes today.", refs: ["e1"] }]);
		expect(parsed.value.threads.map(t => t.title)).toEqual(["Release notes"]);
		expect(parsed.value.commitments).toEqual([{ text: "Send the draft by 17:00", due: "17:00" }]);
		expect(parsed.value.waitingOnOwner).toEqual([{ text: "Approve the changelog wording" }]);
		expect(parsed.value.decisions).toHaveLength(1);
		expect(parsed.value.memories.map(m => m.statement)).toEqual(["Release notes go out weekly."]);
		expect(parsed.dropped).toBe(7);
	});

	test("reads a bare object after prose, with braces inside strings", () => {
		const parsed = parseObserverOutput(`Sure. {"sessionTitle": "Fix {braces}", "sessionSummary": "ok"} trailing`);
		if (!parsed.ok) throw new Error(parsed.error);
		expect(parsed.value.sessionTitle).toBe("Fix {braces}");
		expect(parsed.value.observations).toEqual([]);
		expect(parsed.dropped).toBe(0);
	});

	test("a list field of the wrong type is dropped, not fatal", () => {
		const parsed = parseObserverOutput(JSON.stringify({ sessionTitle: "t", observations: "none" }));
		expect(parsed.ok && parsed.value.observations).toEqual([]);
		expect(parsed.ok && parsed.dropped).toBe(1);
	});

	test("fails without a JSON object", () => {
		expect(parseObserverOutput("I could not find anything worth noting.").ok).toBe(false);
		expect(parseObserverOutput('{"sessionTitle": "unterminated"').ok).toBe(false);
		expect(parseObserverOutput("[1, 2]").ok).toBe(false);
	});
});
