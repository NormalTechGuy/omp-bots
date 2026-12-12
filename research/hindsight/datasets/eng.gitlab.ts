/**
 * D3 GitLab truth (design §4.5): a GET-only export (through `gitlab-ro.ts`)
 * of issues, merge requests, their resource state and label events, notes,
 * MR pipelines and project pipelines, and an event replay that computes the
 * state of an issue or MR at a time t from the events up to t, never from the
 * current object.
 *
 * Historical truth (R1): the export holds current bodies, which cannot prove
 * what a text said earlier. `facts` therefore emits only facts that are
 * events (state, label, merge, approval and other system notes, pipeline
 * creation and completion) or verifiably contemporaneous text: a note whose
 * `updated_at` equals its `created_at` (never edited, resolved or touched),
 * a description with no "changed the description" system note, a title with
 * no "changed title" system note. Everything else is omitted and counted.
 * GitLab times are inclusive (an event at exactly t has happened at t);
 * memory availability is strict (< now): `stateAt(x, t, "strict")` gives the
 * state a memory written before t could have seen.
 *
 *   bun research/hindsight/datasets/eng.gitlab.ts export   → P/d3-eng/gitlab/export.json
 *   bun research/hindsight/datasets/eng.gitlab.ts check    → replay self-check report
 *   bun research/hindsight/datasets/eng.gitlab.ts facts    → facts.jsonl, links.json, facts-report.json
 *
 * Config: P/d3-eng/gitlab/config.json { configDir, project } (private).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { assertPrivate, privateRoot, writePrivate } from "../tools/paths";
import { GitlabRo } from "./gitlab-ro";

type Json = Record<string, unknown>;

export interface StateEvent {
	created_at: string;
	state: string;
}
export interface LabelEvent {
	created_at: string;
	action: "add" | "remove";
	label: { name: string } | null;
}
export interface Note {
	id: number;
	created_at: string;
	updated_at?: string;
	body: string;
	system: boolean;
	author?: { username?: string };
}
export interface Pipeline {
	id: number;
	status: string;
	created_at: string;
	updated_at?: string;
	started_at?: string | null;
	finished_at?: string | null;
	sha?: string;
	ref?: string;
	source?: string;
}

export interface Tracked {
	kind: "issue" | "mr";
	iid: number;
	title: string;
	created_at: string;
	updated_at?: string;
	closed_at?: string | null;
	merged_at?: string | null;
	/** Current state (for the replay self-check only; never used as state at t). */
	state: string;
	description: string;
	stateEvents: StateEvent[];
	labelEvents: LabelEvent[];
	notes: Note[];
	pipelines?: Pipeline[];
	source_branch?: string;
	target_branch?: string;
}

export interface GitlabExport {
	exportedAt: string;
	project: string;
	items: Tracked[];
	pipelines: Pipeline[];
	requests: number;
}

const t = (s: string | null | undefined) => (s ? Date.parse(s) : Number.NaN);

/**
 * State of an issue or MR at time `at`, replayed from its events. `inclusive`
 * (GitLab's view): events at exactly `at` count; `strict` (memory's view):
 * only events before `at`.
 */
export function stateAt(x: Tracked, at: string, mode: "inclusive" | "strict" = "inclusive") {
	const T0 = Date.parse(at);
	// Millisecond timestamps: strict < at is inclusive <= at - 1 ms.
	const T = mode === "strict" ? T0 - 1 : T0;
	if (!(t(x.created_at) <= T)) return undefined;
	let state = "opened";
	for (const e of [...x.stateEvents].sort((a, b) => t(a.created_at) - t(b.created_at))) if (t(e.created_at) <= T) state = e.state === "reopened" ? "opened" : e.state;
	// Merges recorded only as merged_at (older GitLab) still count.
	if (x.kind === "mr" && x.merged_at && t(x.merged_at) <= T) state = "merged";
	const labels = new Set<string>();
	for (const e of [...x.labelEvents].sort((a, b) => t(a.created_at) - t(b.created_at))) {
		if (!(t(e.created_at) <= T) || !e.label) continue;
		if (e.action === "add") labels.add(e.label.name);
		else labels.delete(e.label.name);
	}
	const notes = x.notes.filter(n => t(n.created_at) <= T);
	const pipelines = (x.pipelines ?? [])
		.filter(p => t(p.created_at) <= T)
		.map(p => ({ id: p.id, sha: p.sha, status: p.finished_at && t(p.finished_at) <= T ? p.status : "running-or-pending", created_at: p.created_at }));
	return {
		state,
		labels: [...labels].sort(),
		notes: notes.length,
		lastNoteAt: notes.length ? notes[notes.length - 1]?.created_at : undefined,
		pipelines,
		latestPipeline: pipelines.sort((a, b) => t(b.created_at) - t(a.created_at) || b.id - a.id)[0],
	};
}

async function exportAll(ro: GitlabRo, project: string): Promise<GitlabExport> {
	const p = encodeURIComponent(project);
	const items: Tracked[] = [];
	for (const kind of ["issue", "mr"] as const) {
		const list = await ro.getAll<Json>(`projects/${p}/${kind === "issue" ? "issues" : "merge_requests"}?state=all&order_by=created_at&sort=asc`);
		for (const o of list) {
			const iid = Number(o.iid);
			const base = `projects/${p}/${kind === "issue" ? "issues" : "merge_requests"}/${iid}`;
			const x: Tracked = {
				kind,
				iid,
				title: String(o.title ?? ""),
				created_at: String(o.created_at),
				updated_at: String(o.updated_at ?? ""),
				closed_at: (o.closed_at as string | null) ?? null,
				state: String(o.state),
				description: String(o.description ?? ""),
				stateEvents: (await ro.getAll<Json>(`${base}/resource_state_events`)).map(e => ({ created_at: String(e.created_at), state: String(e.state) })),
				labelEvents: (await ro.getAll<Json>(`${base}/resource_label_events`)).map(e => ({
					created_at: String(e.created_at),
					action: e.action === "remove" ? "remove" : "add",
					label: e.label && typeof e.label === "object" ? { name: String((e.label as Json).name) } : null,
				})),
				notes: (await ro.getAll<Json>(`${base}/notes?sort=asc&order_by=created_at`)).map(n => ({
					id: Number(n.id),
					created_at: String(n.created_at),
					updated_at: String(n.updated_at ?? ""),
					body: String(n.body ?? ""),
					system: n.system === true,
					author: { username: String((n.author as Json | undefined)?.username ?? "") },
				})),
			};
			if (kind === "mr") {
				x.merged_at = (o.merged_at as string | null) ?? null;
				x.source_branch = String(o.source_branch ?? "");
				x.target_branch = String(o.target_branch ?? "");
				const mrPipes = await ro.getAll<Json>(`${base}/pipelines`);
				x.pipelines = [];
				for (const mp of mrPipes) x.pipelines.push(await ro.get<Pipeline>(`projects/${p}/pipelines/${Number(mp.id)}`));
			}
			items.push(x);
		}
	}
	const pipelines = await ro.getAll<Pipeline>(`projects/${p}/pipelines?order_by=id&sort=asc`);
	return { exportedAt: new Date().toISOString(), project, items, pipelines, requests: ro.requests.length };
}

export interface Fact {
	subject: string;
	/** created | state | label | merged | system-note | note | description | title | pipeline-created | pipeline-finished */
	type: string;
	/** GitLab time of the fact (inclusive semantics). */
	at: string;
	value: string;
	/** Why the text is known to be what it was at `at`. */
	basis: "event" | "unedited-note" | "unedited-description" | "unchanged-title";
}

const SAME_MS = 1000;
const MR_BRANCH_ISSUE = /(?:^|\/)issue-(\d+)(?:-|$)/;
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|implement[sd]?)\s+#(\d+)/gi;

/** Facts and MR→issue links from the export, with omission counts (see the header). */
export function buildFacts(ex: GitlabExport) {
	const facts: Fact[] = [];
	const omitted: Record<string, number> = { "edited-note": 0, "edited-description": 0, "changed-title": 0, "running-pipeline": 0 };
	const links: { mr: number; issue: number; via: string }[] = [];
	for (const x of ex.items) {
		const subject = `${x.kind}:${x.iid}`;
		const sys = x.notes.filter(n => n.system);
		const descChanged = sys.some(n => n.body.startsWith("changed the description"));
		const titleChanged = sys.some(n => n.body.includes("changed title"));
		facts.push({ subject, type: "created", at: x.created_at, value: x.kind, basis: "event" });
		if (titleChanged) omitted["changed-title"] = (omitted["changed-title"] ?? 0) + 1;
		else facts.push({ subject, type: "title", at: x.created_at, value: x.title, basis: "unchanged-title" });
		if (x.description) {
			if (descChanged) omitted["edited-description"] = (omitted["edited-description"] ?? 0) + 1;
			else facts.push({ subject, type: "description", at: x.created_at, value: x.description, basis: "unedited-description" });
		}
		for (const e of x.stateEvents) facts.push({ subject, type: "state", at: e.created_at, value: e.state, basis: "event" });
		for (const e of x.labelEvents) if (e.label) facts.push({ subject, type: "label", at: e.created_at, value: `${e.action} ${e.label.name}`, basis: "event" });
		if (x.merged_at) facts.push({ subject, type: "merged", at: x.merged_at, value: x.target_branch ?? "", basis: "event" });
		for (const n of x.notes) {
			if (n.system) {
				facts.push({ subject, type: "system-note", at: n.created_at, value: n.body, basis: "event" });
				continue;
			}
			if (n.updated_at && Math.abs(t(n.updated_at) - t(n.created_at)) <= SAME_MS) facts.push({ subject, type: "note", at: n.created_at, value: n.body, basis: "unedited-note" });
			else omitted["edited-note"] = (omitted["edited-note"] ?? 0) + 1;
		}
		for (const p of x.pipelines ?? []) {
			facts.push({ subject, type: "pipeline-created", at: p.created_at, value: `${p.id} ${p.sha ?? ""}`.trim(), basis: "event" });
			if (p.finished_at) facts.push({ subject, type: "pipeline-finished", at: p.finished_at, value: `${p.id} ${p.status}`, basis: "event" });
			else omitted["running-pipeline"] = (omitted["running-pipeline"] ?? 0) + 1;
		}
		if (x.kind === "mr") {
			const b = MR_BRANCH_ISSUE.exec(x.source_branch ?? "");
			if (b?.[1]) links.push({ mr: x.iid, issue: Number(b[1]), via: "source-branch" });
			if (!descChanged) for (const m of x.description.matchAll(CLOSES)) links.push({ mr: x.iid, issue: Number(m[1]), via: "unedited-description" });
		}
	}
	const known = new Set(ex.items.filter(x => x.kind === "issue").map(x => x.iid));
	const kept = links.filter(l => known.has(l.issue));
	facts.sort((a, b) => t(a.at) - t(b.at) || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
	return { facts, omitted, links: kept, droppedLinks: links.length - kept.length };
}

if (import.meta.main) {
	const P = privateRoot();
	const dir = path.join(P, "d3-eng/gitlab");
	const cfg = JSON.parse(fs.readFileSync(assertPrivate(path.join(dir, "config.json")), "utf8")) as { configDir: string; project: string };
	const cmd = process.argv[2];
	if (cmd === "export") {
		const ro = new GitlabRo({ configDir: cfg.configDir });
		const ex = await exportAll(ro, cfg.project);
		writePrivate(path.join(dir, "export.json"), JSON.stringify(ex));
		writePrivate(path.join(dir, "requests.txt"), `${ro.requests.join("\n")}\n`);
		console.log(`exported ${ex.items.length} issues/MRs, ${ex.pipelines.length} pipelines, ${ex.requests} GET requests`);
	} else if (cmd === "check") {
		const ex = JSON.parse(fs.readFileSync(assertPrivate(path.join(dir, "export.json")), "utf8")) as GitlabExport;
		// Self-check: the replayed state at export time equals the current state; before creation: undefined.
		let ok = 0;
		const bad: string[] = [];
		for (const x of ex.items) {
			const s = stateAt(x, ex.exportedAt);
			const want = x.state === "reopened" ? "opened" : x.state;
			if (s?.state === want && stateAt(x, new Date(Date.parse(x.created_at) - 1).toISOString()) === undefined) ok++;
			else bad.push(`${x.kind}:${x.iid} replay=${s?.state} current=${x.state}`);
		}
		const withEvents = ex.items.filter(x => x.stateEvents.length > 0).length;
		const mrs = ex.items.filter(x => x.kind === "mr");
		const mergedWithPipeline = mrs.filter(x => x.merged_at && (x.pipelines ?? []).length > 0);
		const passedAtMerge = mergedWithPipeline.filter(x => stateAt(x, x.merged_at as string)?.latestPipeline?.status === "success").length;
		const report = { checkedAt: new Date().toISOString(), items: ex.items.length, replayMatchesCurrent: ok, mismatches: bad, withStateEvents: withEvents, mergedMrsWithPipelines: mergedWithPipeline.length, latestPipelinePassedAtMerge: passedAtMerge };
		writePrivate(path.join(dir, "replay-check.json"), JSON.stringify(report, null, 1));
		console.log(JSON.stringify(report, null, 1));
	} else if (cmd === "facts") {
		const ex = JSON.parse(fs.readFileSync(assertPrivate(path.join(dir, "export.json")), "utf8")) as GitlabExport;
		if (ex.items.some(x => x.notes.some(n => n.updated_at === undefined))) throw new Error("export lacks note updated_at: re-export");
		const f = buildFacts(ex);
		writePrivate(path.join(dir, "facts.jsonl"), `${f.facts.map(x => JSON.stringify(x)).join("\n")}\n`);
		writePrivate(path.join(dir, "links.json"), JSON.stringify(f.links, null, 1));
		const byType: Record<string, number> = {};
		for (const x of f.facts) byType[x.type] = (byType[x.type] ?? 0) + 1;
		const report = { builtAt: new Date().toISOString(), exportedAt: ex.exportedAt, facts: f.facts.length, byType, omitted: f.omitted, links: f.links.length, linksByVia: Object.fromEntries(["source-branch", "unedited-description"].map(v => [v, f.links.filter(l => l.via === v).length])), droppedLinks: f.droppedLinks };
		writePrivate(path.join(dir, "facts-report.json"), JSON.stringify(report, null, 1));
		console.log(JSON.stringify(report, null, 1));
	} else throw new Error("usage: eng.gitlab.ts export|check|facts");
}
