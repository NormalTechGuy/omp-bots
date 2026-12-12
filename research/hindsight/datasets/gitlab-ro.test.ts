import { describe, expect, test } from "bun:test";
import { buildGetArgv, GitlabRo, ReadOnlyViolation } from "./gitlab-ro";

describe("buildGetArgv", () => {
	test("plain endpoints become an explicit GET", () => {
		expect(buildGetArgv("projects/2/issues?state=all&per_page=100")).toEqual(["glab", "api", "--method", "GET", "projects/2/issues?state=all&per_page=100"]);
		expect(buildGetArgv("/api/v4/projects/black%2Fapp")).toEqual(["glab", "api", "--method", "GET", "projects/black%2Fapp"]);
	});

	for (const bad of [
		"",
		"-X",
		"--method=POST",
		"-f title=x",
		"projects/2/issues -X POST",
		"projects/2/issues\n-XPOST",
		"https://gitlab.example/api/v4/projects",
		"//gitlab.example/projects",
		"projects/2/../../users",
		"graphql",
		"graphql/x",
		"projects/2/issues;rm",
		"projects/2/issues?title='x'",
		"projects/$(id)",
	]) {
		test(`refuses ${JSON.stringify(bad)}`, () => {
			expect(() => buildGetArgv(bad)).toThrow(ReadOnlyViolation);
		});
	}
});

describe("GitlabRo", () => {
	test("never spawns for a refused endpoint and pages GETs", async () => {
		const calls: string[][] = [];
		const ro = new GitlabRo({ configDir: "/nonexistent" }, async argv => {
			calls.push(argv);
			const page = Number(/[?&]page=(\d+)/.exec(argv[4] ?? "")?.[1]);
			return JSON.stringify(page === 1 ? Array.from({ length: 100 }, (_, i) => i) : [100, 101]);
		});
		await expect(ro.get("projects/1 -X DELETE")).rejects.toThrow(ReadOnlyViolation);
		expect(calls).toHaveLength(0);
		const all = await ro.getAll<number>("projects/1/issues?state=all");
		expect(all).toHaveLength(102);
		expect(calls.map(c => c.slice(0, 4))).toEqual([
			["glab", "api", "--method", "GET"],
			["glab", "api", "--method", "GET"],
		]);
		expect(calls[1]?.[4]).toBe("projects/1/issues?state=all&per_page=100&page=2");
	});
});
