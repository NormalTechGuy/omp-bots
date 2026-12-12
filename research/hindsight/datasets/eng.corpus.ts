/**
 * D3 engineering-workflow corpus (design §4.5 with R1's fixes): every worker
 * transcript in the old PM's subagent folder whose start time lies in the D2
 * window, its `.md` report (one item per heading section) when the report is
 * verified against the transcript, and the PM-side items of D2 (referenced,
 * not copied: D3 runs replay D2 items plus these). Same caps as D2.
 *
 * Transcripts go through the same canonical/branch replay as D2
 * (`buildSessions`): write time = running max of timestamps, active branch
 * with rewinds as removals, blocks split at compaction kept points only,
 * availability = write time of the block's last entry.
 *
 * Reports: omp writes a worker's report from its final answer. A report is
 * kept only when its whole text is the text (or inside the text) of an
 * assistant entry on the transcript's final active branch; its sections are
 * then available with that entry's block (true provenance, never the file
 * time) and name the entry as parent and `dupOf`. Unverified reports are
 * omitted and listed. Copies of a report's text that reached the PM (D2
 * items containing its opening) are listed in `duplicates.json`, so gold can
 * treat them as one source.
 *
 * Worker "user" messages are the PM's task prompts: item kind "agent",
 * production unit kind "owner" kept in `unit.kind` (A/B parity). Project: the
 * PM's current project for every worker item (workers run in checkouts
 * production would not map). Episodes come from `pm.clusters.ts`.
 *
 *   bun research/hindsight/datasets/eng.corpus.ts   → P/d3-eng/corpus/
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { splitMarkdown } from "../../../src/brain/adapters";
import { itemVersion, type Removal } from "../harness/types";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import { type Block, buildSessions, capStats, type D2Item, readSession } from "./pm.corpus";
import { loadSources } from "./pm.freeze";

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

if (import.meta.main) {
	const P = privateRoot();
	const PROJECT = loadSources().currentProject;
	const wdir = assertPrivate(path.join(P, "d3-eng/raw/workers"));
	const d2stats = JSON.parse(fs.readFileSync(assertPrivate(path.join(P, "d2-pm/corpus/stats.json")), "utf8")) as { window: { start: string; end: string } };
	const d2items = fs
		.readFileSync(assertPrivate(path.join(P, "d2-pm/corpus/items.jsonl")), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as D2Item);
	const d2norm = d2items.filter(i => i.unit?.source === "session").map(i => ({ id: i.id, text: norm(i.text) }));
	const [wStart, wEnd] = [Date.parse(d2stats.window.start), Date.parse(d2stats.window.end)];
	const out = ensurePrivateDir(path.join(P, "d3-eng/corpus"));
	const items: D2Item[] = [];
	const removals: Removal[] = [];
	const blocks: (Block & { worker: string })[] = [];
	const skipped: { worker: string; start: string; reason: string }[] = [];
	const reports = { verified: 0, omitted: [] as { worker: string; reason: string }[], sections: 0, exactEntry: 0, insideEntry: 0 };
	const duplicates: Record<string, string[]> = {};
	const branch = { rewinds: 0, rewindRemovals: 0, unknownParents: 0, sideCuts: 0 };
	const names = fs.readdirSync(wdir).filter(n => n.endsWith(".jsonl")).sort();
	names.forEach((name, fileNo) => {
		const worker = name.replace(/\.jsonl$/, "");
		const s = readSession(`worker:${worker}`, path.join(wdir, name));
		if (!s.sessionId || !(Date.parse(s.headerTime) >= wStart && Date.parse(s.headerTime) <= wEnd)) {
			skipped.push({ worker, start: s.headerTime, reason: s.sessionId ? "outside D2 window" : "no session header" });
			return;
		}
		const r = buildSessions([s], {}, { splitAtOwner: false });
		for (const k of Object.keys(branch) as (keyof typeof branch)[]) branch[k] += r.stats[k] ?? 0;
		const rename = new Map(r.blocks.map(b => [b.id, `w${String(fileNo).padStart(3, "0")}-${b.id}`]));
		for (const b of r.blocks) blocks.push({ ...b, id: rename.get(b.id) ?? b.id, worker });
		removals.push(...r.removals);
		const removed = new Set(r.removals.map(x => x.id));
		for (const it of r.items) {
			// Task prompts read as production "owner" units; keep that kind on the unit for A/B parity.
			if (it.kind === "owner" && it.unit) it.unit.kind = "owner";
			const kind = it.kind === "owner" ? "agent" : it.kind;
			it.kind = kind;
			it.project = PROJECT;
			it.blockId = rename.get(it.blockId) ?? it.blockId;
			it.order = [2000 + fileNo, it.order[1]];
			if (it.unit) it.unit.project = PROJECT;
			it.version = itemVersion({ title: it.title, text: it.text, kind, project: PROJECT });
			items.push(it);
		}
		const reportFile = path.join(wdir, `${worker}.md`);
		if (!fs.existsSync(reportFile)) return;
		const report = fs.readFileSync(reportFile, "utf8");
		const rep = norm(report);
		const agents = r.items.filter(i => i.kind === "agent" && i.unit?.kind !== "owner" && !removed.has(i.id));
		const exact = agents.filter(i => norm(i.text) === rep);
		const inside = exact.length ? exact : agents.filter(i => rep.length > 0 && norm(i.text).includes(rep));
		const entry = inside[inside.length - 1];
		if (!entry) {
			reports.omitted.push({ worker, reason: "report text not found in an assistant entry on the active branch" });
			return;
		}
		reports.verified++;
		if (exact.length) reports.exactEntry++;
		else reports.insideEntry++;
		const opening = rep.slice(0, 200);
		const dups = d2norm.filter(d => opening.length >= 40 && d.text.includes(opening)).map(d => d.id);
		splitMarkdown(report, 3).forEach((sec, i) => {
			if (!sec.text) return;
			const id = `w:${s.sessionId}/report${sec.anchor === undefined ? "" : `#${sec.anchor}`}`;
			const title = `${worker} report${sec.anchor === undefined ? "" : `#${sec.anchor}`}`;
			items.push({
				id,
				project: PROJECT,
				kind: "note",
				availableAt: entry.availableAt,
				mentionedAt: entry.mentionedAt,
				order: [2000 + fileNo, 1_000_000 + i],
				canonicalKey: `${id}@${entry.canonicalKey}`,
				blockId: entry.blockId,
				parentId: entry.id,
				title,
				text: sec.text,
				version: itemVersion({ title, text: sec.text, kind: "note", project: PROJECT }),
				cap: "none",
			});
			reports.sections++;
			duplicates[id] = [entry.id, ...dups];
		});
	});
	items.sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt) || a.order[0] - b.order[0] || a.order[1] - b.order[1]);
	writePrivate(path.join(out, "items.jsonl"), `${items.map(i => JSON.stringify(i)).join("\n")}\n`);
	writePrivate(path.join(out, "blocks.json"), JSON.stringify(blocks, null, 1));
	writePrivate(path.join(out, "removals.json"), JSON.stringify(removals, null, 1));
	writePrivate(path.join(out, "duplicates.json"), JSON.stringify(duplicates, null, 1));
	const lastItem = items.reduce((m, i) => Math.max(m, Date.parse(i.availableAt)), 0);
	const stats = {
		builtAt: new Date().toISOString(),
		window: d2stats.window,
		workers: { inWindow: names.length - skipped.length, skipped },
		branch,
		reports: { ...reports, withPmCopies: Object.entries(duplicates).filter(([, v]) => v.length > 1).length },
		items: { total: items.length, byKind: Object.fromEntries([...new Set(items.map(i => i.kind))].map(k => [k, items.filter(i => i.kind === k).length])) },
		chars: { total: items.reduce((n, i) => n + i.text.length, 0) },
		blocks: blocks.length,
		latestItemAvailableAt: new Date(lastItem).toISOString(),
		caps: capStats(items, [1000, 2000, 4000, 8000, Number.MAX_SAFE_INTEGER], [3000, 6000, 12000, Number.MAX_SAFE_INTEGER]),
		pmSide: "D2 items (P/d2-pm/corpus/items.jsonl) are part of D3 runs; not duplicated here",
	};
	writePrivate(path.join(out, "stats.json"), JSON.stringify(stats, null, 1));
	console.log(JSON.stringify({ ...stats, caps: { tool: stats.caps.tool, custom: stats.caps.custom }, workers: { inWindow: stats.workers.inWindow, skipped }, reports: { ...stats.reports, omitted: reports.omitted } }, null, 1));
}
