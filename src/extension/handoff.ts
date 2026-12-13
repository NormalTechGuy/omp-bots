import * as path from "node:path";
import type { Identity, LibraryReader } from "../core/types";
import { activeWorkPath, threadsPath } from "../observer/apply";
import { checkShas } from "../observer/sha-check";

/** Largest active-work note carried into a cut's handoff (characters). */
const HANDOFF_MAX_CHARS = 6_000;

type Where = Pick<Identity, "folder" | "projectId" | "projectPath">;

/**
 * The handoff for a new cut: the agent's active work note as the note-taker
 * last wrote it, introduced as notes from the conversation that may be out of
 * date, followed by the git facts about its SHAs. Undefined when nothing is
 * in flight.
 */
export async function handoffText(id: Where, lib: LibraryReader): Promise<string | undefined> {
	const rel = activeWorkPath(id.folder, id.projectId);
	const note = lib.read(rel);
	let body = note?.body.trim() ?? "";
	if (!body.includes("- **")) return undefined;
	if (body.length > HANDOFF_MAX_CHARS) {
		body = `${body.slice(0, body.lastIndexOf("\n", HANDOFF_MAX_CHARS))}\n\n(The rest is cut to fit; read the note for all of it.)`;
	}
	const updated = typeof note?.fm?.updated === "string" ? `, updated ${note.fm.updated}` : "";
	const facts = await checkShas(body, id.projectPath);
	const factsIntro = facts?.checked ? " The git facts after them were checked against the repository when this handoff was made; where they disagree with the notes, the facts win." : "";
	return `Your notes on the work in flight (${rel} in your library${updated}). Older output before this point was trimmed from your view; your note-taker wrote these notes from it so you can pick the work back up. They are notes from the conversation, not checked: SHAs and labels such as local, remote or MR head are as the note-taker heard them, and the notes can be out of date: check GitLab and your workers before acting on them.${factsIntro} Open threads: ${threadsPath(id.folder, id.projectId)}.\n\n${body}${facts ? `\n\n${facts.text}` : ""}`;
}

/** The fold's digest: active work (with the git facts about its SHAs), open threads and the last three daily logs. */
export async function foldDigest(id: Where, lib: LibraryReader): Promise<string> {
	const parts: string[] = [];
	const base = id.projectId ? `${id.folder}/Projects/${id.projectId}` : id.folder;
	const active = lib.read(activeWorkPath(id.folder, id.projectId));
	if (active?.body.includes("- **")) {
		const body = active.body.replace(/^# Active work\s*/, "").trim();
		parts.push(`## Active work (notes from the conversation; SHAs and their labels as heard, not checked)\n\n${body}`);
		const facts = await checkShas(body, id.projectPath);
		if (facts) parts.push(facts.text);
	}
	const threads = lib.read(`${base}/Open threads.md`);
	if (threads?.body.trim()) parts.push(`## Open threads\n\n${threads.body.trim()}`);
	const logs = lib.list(`${base}/Log`, { ext: ".md" }).slice(-3);
	for (const rel of logs) {
		const note = lib.read(rel);
		if (note?.body.trim()) parts.push(`## Log ${path.basename(rel, ".md")}\n\n${note.body.trim()}`);
	}
	return parts.join("\n\n");
}
