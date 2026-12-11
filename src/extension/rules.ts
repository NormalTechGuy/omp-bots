import * as fs from "node:fs";
import * as path from "node:path";
import type { Identity, LibraryReader } from "../core/types";

/** The parts of the library the fixed block reads. */
export interface RulesLibrary extends LibraryReader {
	ownerEdited(rel: string): boolean;
}

/**
 * The fixed block appended to the system prompt for a whole conversation:
 * the owner's preferences for every agent (`_shared/Owner.md`, only once the
 * owner has written in it) and the project's rule files copied word for word.
 * The agent's own identity (its SOUL) is rendered into the system prompt by
 * the launcher. Computed once per conversation so the prompt-cache prefix
 * stays byte-identical; edits apply from the next conversation. Returns ""
 * when there is nothing to add.
 */
export function buildRulesBlock(id: Identity, lib: RulesLibrary): string {
	const budget = id.brain.rulesBytes;
	const sections: string[] = [];
	const owner = "_shared/Owner.md";
	const note = lib.read(owner);
	if (note?.body.trim() && lib.ownerEdited(owner)) sections.push(`## ${owner} (written by the owner)\n\n${note.body.trim()}`);
	if (id.projectPath) {
		for (const rel of id.project?.rules ?? []) {
			const abs = path.resolve(id.projectPath, rel);
			if (!abs.startsWith(`${id.projectPath}${path.sep}`)) continue;
			let text: string;
			try {
				text = fs.readFileSync(abs, "utf8");
			} catch {
				sections.push(`## ${rel}\n\n(configured as a rule file but missing from the repository)`);
				continue;
			}
			sections.push(`## ${rel} (project rule file, authoritative)\n\n${text.trim()}`);
		}
	}
	if (!sections.length) return "";
	const head =
		"# Standing context for this conversation\n\nCopied word for word when the conversation started. Project rule files are authoritative: when a request or a memory conflicts with them, say so and ask before going against them. Edits to these files apply from the next conversation; read the file itself for its current text.";
	let out = `${head}\n\n${sections.join("\n\n")}`;
	const bytes = Buffer.byteLength(out);
	if (bytes > budget) {
		let cut = Buffer.from(out).subarray(0, budget).toString("utf8");
		cut = cut.slice(0, Math.max(cut.lastIndexOf("\n"), 0));
		out = `${cut}\n\n(The rest is cut to fit; read the files themselves for the full text.)`;
	}
	return out;
}
