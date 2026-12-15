/**
 * Compact text serialization of an omp session span for the note-taker:
 * the owner's words and the agent's replies in full, tool calls by name with
 * short arguments, short heads of tool output and worker reports. Thinking,
 * custom (non-message) entries, model usage and similar bookkeeping are left out.
 */

import type { AssistantBlock, AssistantMsg, Msg, SessionEntryLike, ToolCallBlock } from "../core/types";

/** Result of {@link serializeSpan}. */
export interface SerializedSpan {
	/** One line per item; empty when the span holds nothing serializable. */
	text: string;
	/** Id of the first entry that contributed a line to `text`. */
	firstId?: string;
	/** Id of the last entry of the span (serializable or not); the next span starts after it. */
	lastId?: string;
	/** `text.length`. */
	chars: number;
	/** Ids of the entries whose lines are in `text`, in order. */
	ids: string[];
}

const ARG_CHARS = 200;
const RESULT_CHARS = 300;
const CUSTOM_CHARS = 500;
/** Argument keys that say the most about a tool call, in order of preference. */
const ARG_KEYS = ["command", "path", "query", "pattern", "url", "file", "code"];

/** Room kept for the line that reports a cut. */
const CUT_NOTE_CHARS = 100;

/** Local wall-clock "HH:MM" of a time in ms. */
export function clock(ms: number): string {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			const t = block.text;
			if (typeof t === "string") parts.push(t);
		}
	}
	return parts.join("\n");
}

function shortArgs(call: ToolCallBlock): string {
	const args = call.arguments ?? {};
	for (const key of ARG_KEYS) {
		const v = args[key];
		if (typeof v === "string" && v.trim()) return oneLine(v, ARG_CHARS);
	}
	if (call.intent) return oneLine(call.intent, ARG_CHARS);
	const json = JSON.stringify(args);
	return json === "{}" ? "" : oneLine(json, ARG_CHARS);
}

function entryTime(entry: SessionEntryLike, msg?: Msg): number {
	const ts = msg?.timestamp;
	if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : 0;
}

function isToolCall(block: AssistantBlock): block is ToolCallBlock {
	return block.type === "toolCall" && "name" in block && typeof block.name === "string";
}

function assistantLines(msg: AssistantMsg, time: string, id: string): string[] {
	const lines: string[] = [];
	const text = msg.content
		.map(b => (b.type === "text" && "text" in b && typeof b.text === "string" ? b.text : ""))
		.filter(Boolean)
		.join("\n")
		.trim();
	if (text) lines.push(`[${time} agent] ${text} #${id}`);
	for (const block of msg.content) {
		if (!isToolCall(block)) continue;
		const call = block;
		const args = shortArgs(call);
		lines.push(`[${time} agent → ${call.name}]${args ? ` ${args}` : ""} #${id}`);
	}
	return lines;
}

/** Lines contributed by one entry (empty for entries the note-taker does not read). */
function entryLines(entry: SessionEntryLike): string[] {
	if (entry.type === "custom_message") {
		if (entry.customType?.startsWith("omp-bots/")) return [];
		const text = contentText(entry.content).trim();
		if (!text) return [];
		return [`[${clock(entryTime(entry))} ${entry.customType ?? "custom"}] ${oneLine(text, CUSTOM_CHARS)} #${entry.id}`];
	}
	if (entry.type !== "message" || !entry.message) return [];
	const msg = entry.message;
	const time = clock(entryTime(entry, msg));
	switch (msg.role) {
		case "user": {
			if (msg.synthetic || msg.attribution === "agent") return [];
			const text = contentText(msg.content).trim();
			return text ? [`[${time} owner] ${text} #${entry.id}`] : [];
		}
		case "assistant":
			return assistantLines(msg, time, entry.id);
		case "toolResult": {
			const text = oneLine(contentText(msg.content), RESULT_CHARS);
			if (msg.isError) return [`  ↳ error: ${text || "(no output)"}`];
			return [`  ↳ ${text || "(no output)"}`];
		}
		case "custom": {
			if (msg.customType.startsWith("omp-bots/")) return [];
			const text = contentText(msg.content).trim();
			return text ? [`[${time} ${msg.customType}] ${oneLine(text, CUSTOM_CHARS)} #${entry.id}`] : [];
		}
		case "bashExecution": {
			const command = typeof msg.command === "string" ? msg.command : "";
			if (!command.trim()) return [];
			const output = typeof msg.output === "string" ? oneLine(msg.output, RESULT_CHARS) : "";
			const exit = typeof msg.exitCode === "number" && msg.exitCode !== 0 ? `error (exit ${msg.exitCode}): ` : "";
			return [`[${time} owner → bash] ${oneLine(command, ARG_CHARS)} #${entry.id}`, `  ↳ ${exit}${output || "(no output)"}`];
		}
		default:
			return [];
	}
}

/**
 * Characters `serializeSpan` would give for the entries after `fromEntryId`
 * (no `maxChars` limit), counting stopped once `stopAt` is reached: a cheap
 * "is there enough new conversation" check that does not build the text.
 */
export function spanChars(entries: readonly SessionEntryLike[], fromEntryId: string | undefined, stopAt = Number.POSITIVE_INFINITY): number {
	let start = 0;
	if (fromEntryId !== undefined) {
		const at = entries.findIndex(e => e.id === fromEntryId);
		if (at >= 0) start = at + 1;
	}
	let chars = -1;
	for (let i = start; i < entries.length; i++) {
		for (const text of entryLines(entries[i] as SessionEntryLike)) {
			chars += text.length + 1;
			if (chars >= stopAt) return chars;
		}
	}
	return Math.max(0, chars);
}

/**
 * Serialize the entries after `fromEntryId` (exclusive), in the order given.
 * When `fromEntryId` is undefined or not among the entries, the whole list is
 * the span. When the text exceeds `maxChars`, the oldest lines are dropped and
 * a first line says how much was cut; the newest part is always kept.
 */
export function serializeSpan(
	entries: readonly SessionEntryLike[],
	fromEntryId: string | undefined,
	opts: { maxChars: number },
): SerializedSpan {
	let start = 0;
	if (fromEntryId !== undefined) {
		const at = entries.findIndex(e => e.id === fromEntryId);
		if (at >= 0) start = at + 1;
	}
	// A group is one entry plus the tool results that follow it; cuts never split one.
	const lines: { id: string; group: number; text: string }[] = [];
	let group = 0;
	for (const entry of entries.slice(start)) {
		if (entry.message?.role !== "toolResult") group++;
		for (const text of entryLines(entry)) lines.push({ id: entry.id, group, text });
	}
	const lastId = entries.length > start ? entries[entries.length - 1]?.id : undefined;
	let total = lines.reduce((n, l) => n + l.text.length + 1, 0) - 1;
	let first = 0;
	let cutChars = 0;
	if (total > opts.maxChars) {
		while (first < lines.length && total + CUT_NOTE_CHARS > opts.maxChars) {
			const cut = lines[first]?.group;
			while (first < lines.length && lines[first]?.group === cut) {
				const len = (lines[first]?.text.length ?? 0) + 1;
				total -= len;
				cutChars += len;
				first++;
			}
		}
	}
	const kept = lines.slice(first);
	const body = kept.map(l => l.text);
	if (first > 0) body.unshift(`[… ${cutChars} chars of older conversation cut (${first} lines); the newest part follows]`);
	const text = body.join("\n");
	const ids: string[] = [];
	for (const l of kept) if (ids[ids.length - 1] !== l.id) ids.push(l.id);
	return { text, firstId: kept[0]?.id, lastId, chars: text.length, ids };
}
