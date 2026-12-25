import { expect, test } from "bun:test";
import { replaceSystemPrompt } from "../../src/extension/system-prompt";

const footer = "<project-context>\n</project-context>\n\n<critical>\n- verify every code change\n</critical>";

test("keeps the identity block with the skills omp listed under it, drops omp's own blocks", () => {
	const first = "You are Ada.\n\nHelp out.\n\n<skills>\n- pantry: weekly check\n</skills>";
	expect(replaceSystemPrompt([first, "When committing, use…", footer], "You are Ada.\n\nHelp out.\n")).toEqual([first]);
});

test("a process started without the launcher's flag still gets only the identity", () => {
	expect(replaceSystemPrompt(["You are omp's trusted coding assistant.", footer], "You are Ada.\n")).toEqual(["You are Ada."]);
	expect(replaceSystemPrompt([], "You are Ada.\n")).toEqual(["You are Ada."]);
});
