/**
 * Reads the committed synthetic fixtures S (design v2 §4.7) written by `build.ts`.
 *
 *   import { loadFixtures } from "../fixtures/load";
 *   const cases = loadFixtures("s-auth", "dev");
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Family, FixtureCase, FixtureFile, Split } from "./build";

export type { Expected, Family, FixtureCase, FixtureQuery, Split } from "./build";

interface IndexEntry {
	file: string;
	family: Family;
	split: Split;
}

/** Every case of one family and split, in build order. */
export function loadFixtures(family: Family, split: Split): FixtureCase[] {
	const index = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "index.json"), "utf8")) as { files: IndexEntry[] };
	return index.files
		.filter((f) => f.family === family && f.split === split)
		.flatMap((f) => (JSON.parse(fs.readFileSync(path.join(import.meta.dir, f.file), "utf8")) as FixtureFile).cases);
}
