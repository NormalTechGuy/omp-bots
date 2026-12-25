/** Where the launcher renders the identity of a bot with `systemPrompt: "replace"`, in the profile's agent directory. */
export const IDENTITY_FILE = "BOT_SYSTEM.md";

/**
 * The system prompt of a bot that replaces omp's. `--system-prompt` alone
 * swaps only omp's first block: tool guides and a `<project-context>` footer
 * with coding rules still follow it. This keeps that first block (the
 * identity, then the skills and always-on rules omp lists under it) and drops
 * the rest. When the process was started without the launcher's flag, the first
 * block is omp's own prompt, so only the identity is sent.
 */
export function replaceSystemPrompt(blocks: readonly string[], identity: string): string[] {
	const text = identity.trim();
	const first = blocks[0];
	const opening = text.split("\n", 1)[0] ?? "";
	return [first?.trimStart().startsWith(opening) ? first : text];
}
