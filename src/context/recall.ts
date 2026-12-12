/**
 * Resolve a pointer written by the view (`t:`, `a:`, `w:`) back to the exact
 * original from the session journal. omp keeps every entry, including those
 * before a compaction, so a pointer stays resolvable for the session's life.
 */
import type { ImageBlock, SessionEntryLike } from "../core/types";
import { idKey, tsKey } from "./view";

/** The original behind a pointer. */
export interface PointerHit {
	title: string;
	text: string;
	/** Images of the original, as stored in the journal (base64, or a `blob:sha256:` reference). */
	images: ImageBlock[];
}

/**
 * Find the original behind `id` in `entries`:
 * - `t:<key>`: the tool result whose toolCallId has recall key `key` (text blocks joined by newlines, and its images);
 * - `a:<key>`: the assistant tool call with that id key (pretty JSON of name and arguments);
 * - `w:<ts36>`: the custom message(s) with that timestamp, from `custom_message` entries
 *   (ISO timestamp) or `message` entries of role custom (ms timestamp); several at the
 *   same millisecond are returned together.
 * Returns undefined for an unknown or malformed pointer. The first match in entry order wins for `t:` and `a:`.
 */
export function findByPointer(entries: readonly SessionEntryLike[], id: string): PointerHit | undefined {
	const m = /^([taw]):([A-Za-z0-9_-]+)$/.exec(id.trim());
	if (!m) return undefined;
	const key = m[2] as string;
	if (m[1] === "t") return findToolResult(entries, key);
	if (m[1] === "a") return findToolCall(entries, key);
	return findCustom(entries, key);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content) {
		if (b && typeof b === "object" && "type" in b && b.type === "text" && "text" in b && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n");
}

function imagesOf(content: unknown): ImageBlock[] {
	if (!Array.isArray(content)) return [];
	const out: ImageBlock[] = [];
	for (const b of content) {
		if (b && typeof b === "object" && "type" in b && b.type === "image" && "data" in b && typeof b.data === "string" && b.data) {
			const mimeType = "mimeType" in b && typeof b.mimeType === "string" ? b.mimeType : "image/png";
			out.push({ type: "image", data: b.data, mimeType });
		}
	}
	return out;
}

function findToolResult(entries: readonly SessionEntryLike[], key: string): PointerHit | undefined {
	for (const e of entries) {
		const msg = e.type === "message" ? e.message : undefined;
		if (msg?.role !== "toolResult" || typeof msg.toolCallId !== "string" || idKey(msg.toolCallId) !== key) continue;
		return { title: `${msg.toolName} output`, text: textOf(msg.content), images: imagesOf(msg.content) };
	}
	return undefined;
}

function findToolCall(entries: readonly SessionEntryLike[], key: string): PointerHit | undefined {
	for (const e of entries) {
		const msg = e.type === "message" ? e.message : undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const b of msg.content) {
			if (b.type !== "toolCall" || !("id" in b) || typeof b.id !== "string" || idKey(b.id) !== key) continue;
			const name = "name" in b && typeof b.name === "string" ? b.name : "tool";
			const args = "arguments" in b ? b.arguments : undefined;
			return { title: `${name} call`, text: JSON.stringify({ name, arguments: args }, null, 2), images: [] };
		}
	}
	return undefined;
}

function findCustom(entries: readonly SessionEntryLike[], key: string): PointerHit | undefined {
	const found: { type: string; text: string; images: ImageBlock[] }[] = [];
	for (const e of entries) {
		if (e.type === "custom_message") {
			const ts = Date.parse(e.timestamp);
			if (!Number.isFinite(ts) || tsKey(ts) !== key) continue;
			found.push({ type: e.customType ?? "custom", text: textOf(e.content), images: imagesOf(e.content) });
		} else if (e.type === "message" && e.message?.role === "custom") {
			const msg = e.message;
			if (!Number.isFinite(msg.timestamp) || tsKey(msg.timestamp) !== key) continue;
			found.push({ type: msg.customType, text: textOf(msg.content), images: imagesOf(msg.content) });
		}
	}
	const first = found[0];
	if (!first) return undefined;
	const images = found.flatMap(f => f.images);
	if (found.length === 1) return { title: `${first.type} message`, text: first.text, images };
	const types = [...new Set(found.map(f => f.type))].join(", ");
	return { title: `${found.length} messages (${types})`, text: found.map(f => `[${f.type}]\n${f.text}`).join("\n\n"), images };
}
