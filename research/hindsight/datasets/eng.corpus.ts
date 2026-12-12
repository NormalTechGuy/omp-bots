/**
 * D3 engineering-workflow corpus (design §4.5): every worker transcript in
 * the old PM's subagent folder whose start time lies in the D2 window, its
 * `.md` report (one item per heading section), and the PM-side items of D2
 * (referenced, not copied: D3 runs replay D2 items plus these). Same caps as
 * D2 (cap classes on items). Blocks: per transcript, split at its compaction
 * kept points; availability = write time of the block's last entry. A report
 * is available with its transcript's last entry (the worker yields it then).
 *
 * Worker "user" messages are the PM's task prompts, not the owner's words:
 * their production unit kind stays "owner" (unit.kind) for A/B parity, but the
 * item kind is "agent" so gold building never treats them as owner decisions.
 * Project: the PM's current project (sources.json) for every worker item (workers run in issue checkouts
 * whose cwd production would not map to the project).
 *
 *   bun research/hindsight/datasets/eng.corpus.ts   → P/d3-eng/corpus/
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { entryUnit, splitMarkdown } from "../../../src/brain/adapters";
import { itemVersion } from "../harness/types";
import { assertPrivate, ensurePrivateDir, privateRoot, writePrivate } from "../tools/paths";
import { capStats, type D2Item, dominantRef, readSession, sha } from "./pm.corpus";
import { loadSources } from "./pm.freeze";


if (import.meta.main) {
	const P = privateRoot();
	const PROJECT = loadSources().currentProject;
	const wdir = assertPrivate(path.join(P, "d3-eng/raw/workers"));
	const d2stats = JSON.parse(fs.readFileSync(assertPrivate(path.join(P, "d2-pm/corpus/stats.json")), "utf8")) as { window: { start: string; end: string } };
	const [wStart, wEnd] = [Date.parse(d2stats.window.start), Date.parse(d2stats.window.end)];
	const out = ensurePrivateDir(path.join(P, "d3-eng/corpus"));
	const items: D2Item[] = [];
	const blocks: { id: string; worker: string; availableAt: string; start: string; items: number; chars: number; episodeId: string }[] = [];
	const skipped: { worker: string; start: string; reason: string }[] = [];
	const names = fs.readdirSync(wdir).filter(n => n.endsWith(".jsonl")).sort();
	names.forEach((name, fileNo) => {
		const worker = name.replace(/\.jsonl$/, "");
		const s = readSession(`worker:${worker}`, path.join(wdir, name));
		if (!s.sessionId || !(Date.parse(s.headerTime) >= wStart && Date.parse(s.headerTime) <= wEnd)) {
			skipped.push({ worker, start: s.headerTime, reason: s.sessionId ? "outside D2 window" : "no header" });
			return;
		}
		const kept = new Set<string>();
		for (const l of s.lines) if (l.entry?.type === "compaction" && typeof l.entry.firstKeptEntryId === "string") kept.add(l.entry.firstKeptEntryId);
		const wItems: D2Item[] = [];
		const wBlocks: typeof blocks = [];
		let current: (typeof blocks)[number] | undefined;
		s.lines.forEach((line, lineNo) => {
			const e = line.entry;
			if (!e || typeof e.id !== "string" || typeof e.timestamp !== "string" || e.type === "model_usage" || e.type === "session" || e.type === "title") return;
			if (!current || kept.has(e.id)) {
				current = { id: `w${String(blocks.length + wBlocks.length).padStart(5, "0")}`, worker, availableAt: line.writeTime, start: line.writeTime, items: 0, chars: 0, episodeId: "" };
				wBlocks.push(current);
			}
			current.availableAt = line.writeTime;
			const u = entryUnit(e, { sessionId: s.sessionId, file: s.file, offset: line.offset, project: PROJECT });
			if (!u) return;
			const kind = (u.kind === "owner" ? "agent" : u.kind) as D2Item["kind"];
			const base = { title: u.title, text: u.text, kind, project: PROJECT };
			wItems.push({
				id: u.id,
				project: PROJECT,
				kind,
				availableAt: "",
				mentionedAt: e.timestamp,
				order: [2000 + fileNo, lineNo],
				canonicalKey: `${e.id}@${e.timestamp}`,
				blockId: current.id,
				...(typeof e.parentId === "string" ? { parentId: `s:${s.sessionId}/${e.parentId}` } : {}),
				title: u.title,
				text: u.text,
				version: itemVersion(base),
				unit: { source: "session", path: s.file, kind: u.kind, embed: u.embed, project: PROJECT, ...(u.ts ? { ts: u.ts } : {}), ...(u.links ? { links: u.links } : {}), copies: [{ id: u.id, availableAt: "", path: s.file }] },
				cap: e.type === "custom_message" ? "custom" : u.kind === "tool" ? "tool" : "none",
			});
		});
		const availOf = new Map(wBlocks.map(b => [b.id, b.availableAt]));
		for (const it of wItems) {
			it.availableAt = availOf.get(it.blockId) ?? "";
			for (const c of it.unit?.copies ?? []) c.availableAt = it.availableAt;
		}
		// Episode: the transcript's dominant GitLab reference (task prompt and agent text), else the transcript.
		const ref = dominantRef(wItems.filter(i => i.unit?.kind === "owner" || i.unit?.kind === "agent").map(i => i.text));
		const episodeId = ref ? `gl:${ref}` : `worker:${sha(worker).slice(0, 12)}`;
		for (const b of wBlocks) {
			b.episodeId = episodeId;
			const its = wItems.filter(i => i.blockId === b.id);
			b.items = its.length;
			b.chars = its.reduce((n, i) => n + i.text.length, 0);
		}
		for (const it of wItems) it.episodeId = episodeId;
		items.push(...wItems);
		blocks.push(...wBlocks);
		// Report: one item per heading section, available with the transcript's end.
		const report = path.join(wdir, `${worker}.md`);
		if (fs.existsSync(report)) {
			const end = wBlocks[wBlocks.length - 1]?.availableAt ?? s.headerTime;
			const blockId = `w${String(blocks.length).padStart(5, "0")}`;
			blocks.push({ id: blockId, worker, availableAt: end, start: end, items: 0, chars: 0, episodeId });
			const sections = splitMarkdown(fs.readFileSync(report, "utf8"), 3);
			sections.forEach((sec, i) => {
				if (!sec.text) return;
				const id = `w:${s.sessionId}/report${sec.anchor === undefined ? "" : `#${sec.anchor}`}`;
				const title = `${worker} report${sec.anchor === undefined ? "" : `#${sec.anchor}`}`;
				const base = { title, text: sec.text, kind: "note" as const, project: PROJECT };
				items.push({
					id,
					project: PROJECT,
					kind: "note",
					availableAt: end,
					mentionedAt: end,
					order: [2000 + fileNo, 1_000_000 + i],
					canonicalKey: `${id}@${end}`,
					blockId,
					episodeId,
					title,
					text: sec.text,
					version: itemVersion(base),
					cap: "none",
				});
				const b = blocks[blocks.length - 1];
				if (b) {
					b.items++;
					b.chars += sec.text.length;
				}
			});
		}
	});
	items.sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt) || a.order[0] - b.order[0] || a.order[1] - b.order[1]);
	writePrivate(path.join(out, "items.jsonl"), `${items.map(i => JSON.stringify(i)).join("\n")}\n`);
	writePrivate(path.join(out, "blocks.json"), JSON.stringify(blocks, null, 1));
	const episodes = new Set(blocks.map(b => b.episodeId));
	const stats = {
		builtAt: new Date().toISOString(),
		window: d2stats.window,
		workers: { inWindow: names.length - skipped.length, skipped },
		items: { total: items.length, byKind: Object.fromEntries([...new Set(items.map(i => i.kind))].map(k => [k, items.filter(i => i.kind === k).length])) },
		chars: { total: items.reduce((n, i) => n + i.text.length, 0) },
		blocks: blocks.length,
		episodes: { distinct: episodes.size, gitlab: [...episodes].filter(e => e.startsWith("gl:")).length },
		caps: capStats(items, [1000, 2000, 4000, 8000, Number.MAX_SAFE_INTEGER], [3000, 6000, 12000, Number.MAX_SAFE_INTEGER]),
		pmSide: "D2 items (P/d2-pm/corpus/items.jsonl) are part of D3 runs; not duplicated here",
	};
	writePrivate(path.join(out, "stats.json"), JSON.stringify(stats, null, 1));
	console.log(JSON.stringify({ ...stats, caps: { tool: stats.caps.tool, custom: stats.caps.custom }, workers: { inWindow: stats.workers.inWindow, skipped: skipped.length } }, null, 1));
}
