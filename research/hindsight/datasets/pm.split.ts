/**
 * Provisional chronological split of the D2+D3 episodes (design §4.3): an
 * episode starts at the earliest availability of any of its session or worker
 * blocks; T_split is the start time of the episode at the 35 % position
 * (ceil(0.35·n)-th start), so episodes starting before T_split are dev and
 * the rest test. Library and doc versions carry no session episode and are
 * corpus only. Provisional because the §7.3 sizing may shrink the window
 * [T0, T_end]; rerun with `--from <iso>` for the sliced window.
 *
 *   bun research/hindsight/datasets/pm.split.ts [--from <iso>]  → P/d2-pm/corpus/split.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, privateRoot, writePrivate } from "../tools/paths";

const P = privateRoot();
const from = process.argv.includes("--from") ? Date.parse(process.argv[process.argv.indexOf("--from") + 1] ?? "") : Number.NEGATIVE_INFINITY;
const read = (f: string) => JSON.parse(fs.readFileSync(assertPrivate(path.join(P, f)), "utf8")) as { episodeId: string; availableAt: string; start: string }[];
const blocks = [...read("d2-pm/corpus/blocks.json"), ...read("d3-eng/corpus/blocks.json")].filter(b => Date.parse(b.start) >= from);
const start = new Map<string, number>();
for (const b of blocks) start.set(b.episodeId, Math.min(start.get(b.episodeId) ?? Number.POSITIVE_INFINITY, Date.parse(b.start)));
const ordered = [...start.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
const k = Math.ceil(0.35 * ordered.length);
const tSplit = new Date(ordered[k - 1]?.[1] ?? 0).toISOString();
// Episodes that started strictly before T_split are dev; the k-th one and later are test.
const dev = ordered.filter(([, s]) => s < Date.parse(tSplit)).map(([e]) => e);
const test = ordered.filter(([, s]) => s >= Date.parse(tSplit)).map(([e]) => e);
const out = { builtAt: new Date().toISOString(), provisional: true, windowFrom: Number.isFinite(from) ? new Date(from).toISOString() : null, episodes: ordered.length, tSplit, dev, test };
writePrivate(path.join(P, "d2-pm/corpus/split.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ episodes: out.episodes, tSplit, dev: dev.length, test: test.length }));
