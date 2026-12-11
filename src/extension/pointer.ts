import * as fs from "node:fs";
import * as path from "node:path";

interface Pointer {
	sessionId?: string;
	sessionFile?: string | null;
	startedAt?: string | null;
	history?: { sessionId: string; startedAt: string | null; endedAt: string }[];
	[key: string]: unknown;
}

/**
 * Keep the launcher's session pointer (`~/.local/state/omp-bots/<agent>/<project>.json`)
 * on the conversation the agent is actually in, so the Tern button reopens it after
 * /new, /resume or a fork. Writes atomically; a switch moves the previous id to history.
 */
export function writePointer(file: string, sessionId: string | undefined, sessionFile: string | undefined): void {
	// No file means an unsaved session (--no-session): nothing to reopen later.
	if (!sessionId || !sessionFile) return;
	let cur: Pointer = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cur = parsed as Pointer;
	} catch {
		// first write
	}
	if (cur.sessionId === sessionId && (cur.sessionFile ?? null) === sessionFile) return;
	const history = Array.isArray(cur.history) ? [...cur.history] : [];
	const switched = typeof cur.sessionId === "string" && cur.sessionId !== sessionId;
	if (switched && cur.sessionId) {
		history.push({ sessionId: cur.sessionId, startedAt: cur.startedAt ?? null, endedAt: new Date().toISOString() });
	}
	const next: Pointer = {
		...cur,
		sessionId,
		sessionFile,
		startedAt: switched || !cur.startedAt ? new Date().toISOString() : cur.startedAt,
		history,
	};
	const tmp = `${file}.${process.pid}.tmp`;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
	fs.renameSync(tmp, file);
}
