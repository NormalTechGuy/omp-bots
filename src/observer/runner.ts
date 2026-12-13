/**
 * The note-taker loop: decides when a session has enough new conversation,
 * calls the cheap model once per run and writes its answer into the library.
 * State (last observed entry per session, spend per UTC day, kept as a record)
 * lives in one JSON file written atomically.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ModelCaller, ObserverSettings, SessionEntryLike } from "../core/types";
import { commitLibrary } from "../library/git";
import { activeWorkPath, type ObserverLibrary, type ObserverMemory, applyObservation, findSessionNote, localDate, threadsPath } from "./apply";
import { OBSERVER_SYSTEM, buildUserMessage, parseObserverOutput } from "./prompt";
import { serializeSpan, spanChars } from "./serialize";
import { checkShas } from "./sha-check";

/** Characters per token used for thresholds. */
const CHARS_PER_TOKEN = 2.3;
/** Answer budget of one call (tokens). */
const MAX_OUTPUT_TOKENS = 6000;
/** Largest span sent in one call (characters); older text beyond it is cut. */
const MAX_SPAN_CHARS = 120_000;
/** Existing memory statements shown to the model to avoid duplicates. */
const MAX_MEMORY_LINES = 200;
/** Days of spend history kept in the state file. */
const SPEND_DAYS_KEPT = 31;

export interface ObserverRun {
	/** True when the model was called. */
	ran: boolean;
	/** Why nothing (or not everything) was done. */
	reason?: string;
	costUsd: number;
	/** Library-relative paths written. */
	wrote: string[];
	/** Candidate memory notes created. */
	candidates: number;
	/** Commit sha when the library was committed. */
	committed?: string;
}

export type CommitFn = (root: string, message: string) => { committed: boolean; sha?: string; error?: string };

export interface ObserverOptions {
	caller: ModelCaller;
	lib: ObserverLibrary;
	memory: ObserverMemory;
	/** JSON state file (created on first write). */
	stateFile: string;
	settings: ObserverSettings;
	/** Library-relative agent folder, e.g. "PM"; also the agent name shown to the model. */
	agentFolder: string;
	now?: () => Date;
	/** Library commit (default: commitLibrary from src/library/git). */
	commit?: CommitFn;
}

interface ObserverState {
	v: 1;
	sessions: Record<string, { lastEntryId: string; at: string; title?: string }>;
	/** UTC day "YYYY-MM-DD" → USD spent. */
	spend: Record<string, number>;
}

function emptyState(): ObserverState {
	return { v: 1, sessions: {}, spend: {} };
}

function loadState(file: string): ObserverState {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return emptyState();
	}
	if (!raw || typeof raw !== "object" || !("sessions" in raw) || !("spend" in raw)) return emptyState();
	const { sessions, spend } = raw;
	if (!sessions || typeof sessions !== "object" || !spend || typeof spend !== "object") return emptyState();
	const state: ObserverState = emptyState();
	for (const [sid, s] of Object.entries(sessions)) {
		if (s && typeof s === "object" && "lastEntryId" in s && typeof s.lastEntryId === "string") {
			const at = "at" in s && typeof s.at === "string" ? s.at : "";
			const title = "title" in s && typeof s.title === "string" ? s.title : undefined;
			state.sessions[sid] = { lastEntryId: s.lastEntryId, at, title };
		}
	}
	for (const [day, usd] of Object.entries(spend)) if (typeof usd === "number" && Number.isFinite(usd)) state.spend[day] = usd;
	return state;
}

function saveState(file: string, state: ObserverState): void {
	const days = Object.keys(state.spend).sort();
	for (const day of days.slice(0, Math.max(0, days.length - SPEND_DAYS_KEPT))) delete state.spend[day];
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

function entryMs(entries: readonly SessionEntryLike[], id: string | undefined): number | undefined {
	if (id === undefined) return undefined;
	const entry = entries.find(e => e.id === id);
	if (!entry) return undefined;
	const ts = entry.message?.timestamp;
	if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The note-taker of one agent. Invariants: never calls the model when
 * disabled or when nothing new is pending; advances a session's last observed
 * entry only after the answer was parsed and written.
 */
export class Observer {
	readonly #opts: ObserverOptions;
	readonly #now: () => Date;
	readonly #commit: CommitFn;

	constructor(opts: ObserverOptions) {
		this.#opts = opts;
		this.#now = opts.now ?? (() => new Date());
		this.#commit = opts.commit ?? ((root, message) => commitLibrary(root, message));
	}

	/**
	 * Characters of serializable conversation after the session's last observed
	 * entry; counting stops at `stopAt` when given.
	 */
	pending(sessionId: string, entries: readonly SessionEntryLike[], stopAt?: number): { newChars: number; fromEntryId?: string } {
		const fromEntryId = loadState(this.#opts.stateFile).sessions[sessionId]?.lastEntryId;
		return { newChars: spanChars(entries, fromEntryId, stopAt), fromEntryId };
	}

	/** Time (ms) of the last entry the note-taker has observed in this session, if any. */
	observedThrough(sessionId: string, entries: readonly SessionEntryLike[]): number | undefined {
		return entryMs(entries, loadState(this.#opts.stateFile).sessions[sessionId]?.lastEntryId);
	}

	/**
	 * Whether a run is due: enabled, at least `minNewTokens` of new conversation
	 * and idle for `idleMinutes` since `lastActivityAt` (ms); or four times that
	 * much new conversation regardless of idleness.
	 */
	due(sessionId: string, entries: readonly SessionEntryLike[], lastActivityAt: number): boolean {
		const { settings } = this.#opts;
		if (!settings.enabled) return false;
		const threshold = settings.minNewTokens * CHARS_PER_TOKEN;
		const { newChars } = this.pending(sessionId, entries, 4 * threshold);
		if (newChars >= 4 * threshold) return true;
		return newChars >= threshold && this.#now().getTime() - lastActivityAt >= settings.idleMinutes * 60_000;
	}

	/**
	 * Observe the new span of a session once (see the class invariants). `repo` is the
	 * project's git repository: the SHAs of the current active work note are checked in
	 * it and the facts given to the model beside the note.
	 */
	async run(args: { sessionId: string; entries: readonly SessionEntryLike[]; project?: string; repo?: string; signal?: AbortSignal }): Promise<ObserverRun> {
		const { caller, lib, memory, settings, agentFolder, stateFile } = this.#opts;
		const idle = (reason: string): ObserverRun => ({ ran: false, reason, costUsd: 0, wrote: [], candidates: 0 });
		if (!settings.enabled) return idle("note-taker is disabled");
		const state = loadState(stateFile);
		const fromEntryId = state.sessions[args.sessionId]?.lastEntryId;
		const span = serializeSpan(args.entries, fromEntryId, { maxChars: MAX_SPAN_CHARS });
		if (span.chars === 0) return idle("nothing new to observe");

		const now = this.#now();
		const day = now.toISOString().slice(0, 10);

		const sessionRel = findSessionNote(lib, agentFolder, args.sessionId);
		const memories = memory
			.list({ states: ["active", "candidate"], project: args.project })
			.sort((a, b) => b.fm.created.localeCompare(a.fm.created))
			.slice(0, MAX_MEMORY_LINES)
			.map(m => m.statement);
		const activeWork = lib.read(activeWorkPath(agentFolder, args.project))?.body;
		const user = buildUserMessage({
			agentName: agentFolder,
			project: args.project,
			today: localDate(now),
			openThreads: lib.read(threadsPath(agentFolder, args.project))?.body,
			activeWork,
			activeWorkGit: activeWork ? (await checkShas(activeWork, args.repo, { now }))?.text : undefined,
			previousSummary: sessionRel ? sessionSummary(lib.read(sessionRel)?.body) : undefined,
			memories,
			span: span.text,
		});

		let answer: { text: string; costUsd: number };
		try {
			answer = await caller.complete(OBSERVER_SYSTEM, user, { maxTokens: MAX_OUTPUT_TOKENS, signal: args.signal });
		} catch (err) {
			return idle(`model call failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		const costUsd = answer.costUsd;
		state.spend[day] = (state.spend[day] ?? 0) + costUsd;

		const parsed = parseObserverOutput(answer.text);
		if (!parsed.ok) {
			saveState(stateFile, state);
			return { ran: true, reason: `unusable answer: ${parsed.error}`, costUsd, wrote: [], candidates: 0 };
		}
		const firstEntry = args.entries[0];
		const sessionStart = firstEntry ? Date.parse(firstEntry.timestamp) : Number.NaN;
		const wrote = applyObservation(parsed.value, {
			lib,
			memory,
			agentFolder,
			project: args.project,
			sessionId: args.sessionId,
			sessionDate: Number.isFinite(sessionStart) ? new Date(sessionStart) : now,
			now,
			spanFrom: entryMs(args.entries, span.firstId),
			spanTo: entryMs(args.entries, span.ids[span.ids.length - 1]),
			spanIds: span.ids,
		});
		const title = parsed.value.sessionTitle || state.sessions[args.sessionId]?.title;
		if (span.lastId !== undefined) state.sessions[args.sessionId] = { lastEntryId: span.lastId, at: now.toISOString(), title };
		saveState(stateFile, state);

		const run: ObserverRun = {
			ran: true,
			costUsd,
			wrote,
			candidates: wrote.filter(p => p.startsWith(`${agentFolder}/Memory/`)).length,
		};
		if (settings.autoCommit && wrote.length) {
			const commit = this.#commit(lib.root, `${agentFolder}: notes for ${title || args.sessionId.slice(0, 8)}`);
			if (commit.sha) run.committed = commit.sha;
			if (commit.error) run.reason = `library commit failed: ${commit.error}`;
		}
		return run;
	}
}

/** The summary paragraph of a session note body (text between the title and the first section). */
function sessionSummary(body: string | undefined): string | undefined {
	if (!body) return undefined;
	const text = body
		.replace(/^# .*\n/, "")
		.split(/^## /m)[0]
		?.trim();
	return text || undefined;
}
