/** Test helpers for the note-taker tests: session entry builders, a temp library, a model caller fake. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelCaller, SessionEntryLike } from "../../src/core/types";
import { Library } from "../../src/library/notes";
import { MemoryStore } from "../../src/memory/store";

/** Local time on 2026-12-11 at hh:mm, in ms. */
export function at(hh: number, mm: number): number {
	return new Date(2026, 11, 11, hh, mm).getTime();
}

function entry(id: string, ms: number, message: Record<string, unknown>): SessionEntryLike {
	return { type: "message", id, parentId: null, timestamp: new Date(ms).toISOString(), message: { ...message, timestamp: ms } as never };
}

export function owner(id: string, ms: number, text: string, extra: Record<string, unknown> = {}): SessionEntryLike {
	return entry(id, ms, { role: "user", content: text, ...extra });
}

export function agent(id: string, ms: number, blocks: Record<string, unknown>[]): SessionEntryLike {
	return entry(id, ms, { role: "assistant", content: blocks });
}

export function toolResult(id: string, ms: number, text: string, isError = false): SessionEntryLike {
	return entry(id, ms, { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text }], isError });
}

export function tempLibrary(): Library {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-observer-"));
	return new Library({ root });
}

/** A real memory store over `lib` whose clock is fixed at 2026-12-11 10:00 local. */
export function memoryStore(lib: Library): MemoryStore {
	return new MemoryStore(lib, { agentFolder: "PM", now: () => new Date(at(10, 0)) });
}

/** Model caller returning canned answers in order and recording each call. */
export class FakeCaller implements ModelCaller {
	readonly calls: { system: string; user: string; maxTokens: number }[] = [];

	constructor(private readonly answers: { text: string; costUsd: number }[]) {}

	async complete(system: string, user: string, opts: { maxTokens: number }): Promise<{ text: string; costUsd: number }> {
		this.calls.push({ system, user, maxTokens: opts.maxTokens });
		const answer = this.answers.shift();
		if (!answer) throw new Error("no canned answer left");
		return answer;
	}
}
