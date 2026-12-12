/**
 * D3 GitLab truth (design §4.5): a GET-only export (through `gitlab-ro.ts`)
 * of issues, merge requests, their resource state and label events, notes,
 * MR pipelines and project pipelines, and an event replay that computes the
 * state of an issue or MR at a time t from the events up to t, never from the
 * current object.
 *
 *   bun research/hindsight/datasets/eng.gitlab.ts export   → P/d3-eng/gitlab/export.json
 *   bun research/hindsight/datasets/eng.gitlab.ts check    → replay self-check report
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

/** State of an issue or MR at time `at`, replayed from its events (events at exactly `at` count). */
export function stateAt(x: Tracked, at: string) {
	const T = Date.parse(at);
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
	} else throw new Error("usage: eng.gitlab.ts export|check");
}
