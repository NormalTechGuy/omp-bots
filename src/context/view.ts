/**
 * Cache-aware view of the conversation sent to the model.
 *
 * The provider caches the longest unchanged prefix of a request and re-writes
 * everything after the first changed message at 40x the read price. So the
 * view is a pure function of (messages, cut, settings): no clocks, counters or
 * locale in its output, and between two cuts it only grows at the end. Old
 * content becomes a deterministic pointer only when a new cut is taken, and
 * cuts are taken in batches (or when the cache is cold anyway).
 *
 * Aged region: the messages whose effective timestamp is at or before
 * `cut.throughTs`. The effective timestamp is the running maximum of message
 * timestamps (a message without one inherits the previous message's), so the
 * aged region is always a prefix of the history: a message that arrives late
 * with an older timestamp is never trimmed retroactively under the same cut.
 *
 * Keep window, never modified: from the later of the `keepTurns`-th most recent
 * owner message (at least one) and the start of the tail holding
 * `keepTailTokens`, so a cut can fall inside one long owner turn. The tail
 * always starts at a step (an assistant message with its tool results).
 *
 * Turn rules: the provider needs the thinking and tool calls of the ongoing
 * assistant turn back unchanged. Aged messages of the turn that was open when
 * the cut was taken (effective timestamp at or after `cut.openTurnTs`) only
 * have tool results and custom messages trimmed; earlier turns also lose
 * thinking and long tool-call arguments. The rule a message gets depends only
 * on the cut record, so it does not change when that turn ends; a later cut
 * applies the earlier-turn rules to it.
 */
import type {
	AssistantBlock,
	AssistantMsg,
	ContextSettings,
	CustomMsg,
	CutRecord,
	Msg,
	SessionEntryLike,
	TextBlock,
	ToolCallBlock,
	ToolResultMsg,
} from "../core/types";
import { CUT_ENTRY_TYPE, HANDOFF_TYPE } from "../core/types";

/** Character equivalent of one image in size estimates (about 1.6k tokens, the provider's cost of a full-size image). */
export const IMAGE_CHARS = 4_000;

/** Characters of a long tool-call argument string kept in front of its pointer. */
const ARG_HEAD_CHARS = 200;

/** Result of projecting a conversation through a cut. */
export interface ProjectedView {
	/** The view to send; unchanged messages are the input objects, changed ones are new objects. */
	messages: Msg[];
	/** Number of messages changed. */
	masked: number;
	/** Characters removed (images counted as {@link IMAGE_CHARS}). */
	savedChars: number;
}

/** Text characters and image count of a message's content. */
export interface ContentSize {
	chars: number;
	images: number;
}

/**
 * Recall key of a tool-call id: its last 8 characters among `[A-Za-z0-9_-]`.
 * Used both to write pointers and to resolve them, so the two always agree.
 */
export function idKey(id: string): string {
	return id.replace(/[^A-Za-z0-9_-]/g, "").slice(-8);
}

/** Recall key of a custom message: its timestamp (ms) in base 36. */
export function tsKey(timestamp: number): string {
	return Math.trunc(timestamp).toString(36);
}

/** Integer with comma thousands separators, independent of the host locale. */
export function formatCount(n: number): string {
	return Math.round(n)
		.toString()
		.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Text characters and images in a string or block-array content; other block types count as nothing. */
export function contentSize(content: unknown): ContentSize {
	if (typeof content === "string") return { chars: content.length, images: 0 };
	let chars = 0;
	let images = 0;
	if (Array.isArray(content)) {
		for (const b of content) {
			if (!b || typeof b !== "object" || !("type" in b)) continue;
			if (b.type === "text" && "text" in b && typeof b.text === "string") chars += b.text.length;
			else if (b.type === "image") images++;
		}
	}
	return { chars, images };
}

/**
 * Estimated characters a message contributes to the model's input: text,
 * thinking, tool-call names and JSON arguments, summaries and command output;
 * images count as {@link IMAGE_CHARS}. Signatures and metadata are not counted.
 */
export function messageChars(m: Msg): number {
	if (m.role === "assistant") {
		let n = 0;
		for (const b of m.content) {
			if (b.type === "text" && "text" in b && typeof b.text === "string") n += b.text.length;
			else if (b.type === "thinking" && "thinking" in b && typeof b.thinking === "string") n += b.thinking.length;
			else if (b.type === "redactedThinking" && "data" in b && typeof b.data === "string") n += b.data.length;
			else if (b.type === "toolCall" && "name" in b && "arguments" in b) n += String(b.name).length + JSON.stringify(b.arguments ?? {}).length;
			else if (b.type === "image") n += IMAGE_CHARS;
		}
		return n;
	}
	const size = contentSize(m.content);
	let n = size.chars + size.images * IMAGE_CHARS;
	if (m.role === "user" || m.role === "custom" || m.role === "toolResult") return n;
	for (const v of [m.summary, m.command, m.output, m.code]) if (typeof v === "string") n += v.length;
	return n;
}

/** Newest valid cut recorded in `entries` (custom entries of type {@link CUT_ENTRY_TYPE}); malformed records are ignored. */
export function latestCut(entries: readonly SessionEntryLike[]): CutRecord | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type !== "custom" || e.customType !== CUT_ENTRY_TYPE) continue;
		const d = e.data;
		if (!d || typeof d !== "object" || !("v" in d) || d.v !== 1) continue;
		if (!("throughTs" in d) || typeof d.throughTs !== "number" || !Number.isFinite(d.throughTs)) continue;
		if (!("at" in d) || typeof d.at !== "number" || !Number.isFinite(d.at)) continue;
		if (!("reason" in d) || (d.reason !== "batch" && d.reason !== "cold" && d.reason !== "manual")) continue;
		const cut: CutRecord = { v: 1, throughTs: d.throughTs, at: d.at, reason: d.reason };
		if ("openTurnTs" in d && typeof d.openTurnTs === "number" && Number.isFinite(d.openTurnTs)) cut.openTurnTs = d.openTurnTs;
		if ("handoff" in d && typeof d.handoff === "string" && d.handoff.trim()) cut.handoff = d.handoff;
		return cut;
	}
	return undefined;
}

/**
 * Apply `cut` to `messages`. Without a cut the view equals the input. Never
 * mutates the input. User messages, assistant text, compaction and branch
 * summaries, and every message in the keep window are passed through as is;
 * assistant messages of the turn in progress (now, or when the cut was taken)
 * are passed through as well. A cut with a handoff adds it as one custom
 * message right after the aged region (after any tool results there, so a
 * call and its results stay together); its text and place depend only on the
 * cut and the messages before it, so the view still only grows at the end.
 */
export function projectView(messages: readonly Msg[], cut: CutRecord | undefined, s: ContextSettings): ProjectedView {
	const out = messages.slice();
	if (!cut) return { messages: out, masked: 0, savedChars: 0 };
	const { keepStart, eff, turnTs } = layout(messages, s);
	const lightFrom = Math.min(cut.openTurnTs ?? Number.POSITIVE_INFINITY, turnTs);
	let masked = 0;
	let savedChars = 0;
	let end = 0;
	for (; end < messages.length; end++) {
		const ts = eff[end] as number;
		if (ts > cut.throughTs) break;
		if (end >= keepStart) continue;
		const t = trimMessage(messages[end] as Msg, s, ts >= lightFrom);
		if (!t) continue;
		out[end] = t.msg;
		masked++;
		savedChars += t.saved;
	}
	if (cut.handoff && end > 0) {
		while (end < messages.length && messages[end]?.role === "toolResult") end++;
		const note: CustomMsg = { role: "custom", customType: HANDOFF_TYPE, content: cut.handoff, display: false, timestamp: cut.throughTs };
		out.splice(end, 0, note);
	}
	return { messages: out, masked, savedChars };
}

/**
 * Decide whether to take a new cut before this request.
 *
 * The candidate boundary is the effective timestamp of the last message before
 * the keep window (lowered below the first kept message's when they tie, so a
 * cut never reaches into the keep window). It must be later than the current
 * cut. The gain of the candidate is what it trims beyond the current cut:
 * newly aged messages, plus the thinking and arguments of a turn the current
 * cut caught open and that has ended since. Returns a batch cut when the gain
 * reaches `batchTokens`, a cold cut when the provider cache has expired (no
 * assistant message within `cacheTtlMinutes`) and the gain is positive, else
 * undefined. The cut records the turn in progress in `openTurnTs`.
 */
export function decideCut(args: { messages: readonly Msg[]; cut: CutRecord | undefined; settings: ContextSettings; now: number }): CutRecord | undefined {
	const { messages, cut, settings: s, now } = args;
	const { keepStart, eff, turnTs } = layout(messages, s);
	if (keepStart === 0) return undefined;
	let candidate = eff[keepStart - 1] as number;
	const firstKept = eff[keepStart];
	if (firstKept !== undefined && firstKept <= candidate) candidate = firstKept - 1;
	if (!Number.isFinite(candidate)) return undefined;
	const from = cut?.throughTs ?? Number.NEGATIVE_INFINITY;
	if (candidate <= from) return undefined;

	const oldLightFrom = Math.min(cut?.openTurnTs ?? Number.POSITIVE_INFINITY, turnTs);
	let gain = 0;
	for (let i = 0; i < keepStart; i++) {
		const ts = eff[i] as number;
		if (ts > candidate) break;
		const m = messages[i] as Msg;
		if (ts > from) gain += trimMessage(m, s, ts >= turnTs)?.saved ?? 0;
		// Caught open by the current cut, ended since: its assistant messages now lose thinking and long arguments.
		else if (m.role === "assistant" && ts >= oldLightFrom && ts < turnTs) gain += trimAssistant(m, s)?.saved ?? 0;
	}
	// No owner message yet: the whole conversation is the turn in progress.
	const openTurnTs = Number.isFinite(turnTs) ? turnTs : Number.MIN_SAFE_INTEGER;
	if (gain <= 0) return undefined;
	if (gain >= s.batchTokens * s.charsPerToken) return { v: 1, throughTs: candidate, at: now, reason: "batch", openTurnTs };
	let lastAssistant: number | undefined;
	for (let i = messages.length - 1; i >= 0 && lastAssistant === undefined; i--) {
		const m = messages[i] as Msg;
		if (m.role === "assistant" && Number.isFinite(m.timestamp)) lastAssistant = m.timestamp;
	}
	const cold = lastAssistant === undefined || now - lastAssistant > s.cacheTtlMinutes * 60_000;
	return cold ? { v: 1, throughTs: candidate, at: now, reason: "cold", openTurnTs } : undefined;
}

/**
 * Where the keep window starts, the effective (running maximum) timestamp of
 * every message, and the effective timestamp of the last owner message
 * (negative infinity when there is none: everything is the turn in progress).
 */
function layout(messages: readonly Msg[], s: ContextSettings): { keepStart: number; eff: number[]; turnTs: number } {
	const eff: number[] = [];
	const users: number[] = [];
	let last = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i] as Msg;
		const ts = m.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts) && ts > last) last = ts;
		eff.push(last);
		if (m.role === "user" && !m.synthetic) users.push(i);
	}
	const lastUser = users.at(-1);
	const turnTs = lastUser === undefined ? Number.NEGATIVE_INFINITY : (eff[lastUser] as number);
	const turns = Math.max(1, Math.floor(s.keepTurns));
	const turnStart = users.length >= turns ? (users[users.length - turns] as number) : 0;

	// The tail holding keepTailTokens, extended back to the assistant message whose calls its first results answer.
	const tailChars = s.keepTailTokens * s.charsPerToken;
	let tailStart = 0;
	let tail = 0;
	for (let i = messages.length - 1; i > turnStart; i--) {
		tail += messageChars(messages[i] as Msg);
		if (tail >= tailChars) {
			tailStart = i;
			break;
		}
	}
	while (tailStart > turnStart && messages[tailStart]?.role === "toolResult") tailStart--;
	return { keepStart: Math.max(turnStart, tailStart), eff, turnTs };
}

interface Trim {
	msg: Msg;
	saved: number;
}

/**
 * The aged form of one message, or undefined when the rules leave it unchanged.
 * `currentTurn`: only tool results and custom messages may change. Never grows a message.
 */
function trimMessage(m: Msg, s: ContextSettings, currentTurn: boolean): Trim | undefined {
	switch (m.role) {
		case "toolResult":
			return trimToolResult(m, s);
		case "custom":
			return trimCustom(m, s);
		case "assistant":
			return currentTurn ? undefined : trimAssistant(m, s);
		default:
			return undefined;
	}
}

/** Pointer text standing in for aged content: what it was, its size, that it was used, and the recall call that returns it. */
function pointerText(what: string, ref: string, size: ContentSize): string {
	const parts: string[] = [];
	if (size.chars > 0 || size.images === 0) parts.push(`${formatCount(size.chars)} chars`);
	if (size.images > 0) parts.push(`${size.images} ${size.images === 1 ? "image" : "images"}`);
	const recall = size.images > 0 ? `brain_recall("${ref}") returns it word for word, images included` : `brain_recall("${ref}") returns it word for word`;
	return `[earlier ${what}, ${parts.join(" and ")}, seen and used before; trimmed from context to save space. ${recall}]`;
}

function trimToolResult(m: ToolResultMsg, s: ContextSettings): Trim | undefined {
	if (typeof m.toolCallId !== "string" || !Array.isArray(m.content)) return undefined;
	const key = idKey(m.toolCallId);
	if (!key) return undefined;
	const size = contentSize(m.content);
	if (size.chars < s.minMaskChars && size.images === 0) return undefined;
	const text = pointerText(`${m.toolName} output`, `t:${key}`, size);
	const saved = size.chars + size.images * IMAGE_CHARS - text.length;
	if (saved <= 0) return undefined;
	const content: TextBlock[] = [{ type: "text", text }];
	return { msg: { ...m, content }, saved };
}

function trimCustom(m: CustomMsg, s: ContextSettings): Trim | undefined {
	if (!Number.isFinite(m.timestamp)) return undefined;
	const size = contentSize(m.content);
	if (size.chars < s.minMaskChars && size.images === 0) return undefined;
	const text = pointerText(`${m.customType} message`, `w:${tsKey(m.timestamp)}`, size);
	const saved = size.chars + size.images * IMAGE_CHARS - text.length;
	if (saved <= 0) return undefined;
	const content: CustomMsg["content"] = typeof m.content === "string" ? text : [{ type: "text", text }];
	return { msg: { ...m, content }, saved };
}

function isToolCall(b: AssistantBlock): b is ToolCallBlock {
	return b.type === "toolCall" && "id" in b && typeof b.id === "string" && "arguments" in b && !!b.arguments && typeof b.arguments === "object";
}

/** Characters of a thinking or redacted-thinking block; undefined for any other block. */
function thinkingChars(b: AssistantBlock): number | undefined {
	if (b.type === "thinking") return "thinking" in b && typeof b.thinking === "string" ? b.thinking.length : 0;
	if (b.type === "redactedThinking") return "data" in b && typeof b.data === "string" ? b.data.length : 0;
	return undefined;
}

function trimAssistant(m: AssistantMsg, s: ContextSettings): Trim | undefined {
	if (!Array.isArray(m.content)) return undefined;
	// Thinking goes only when a block remains that keeps the message valid on its own.
	const dropThinking = m.content.some(
		b => thinkingChars(b) === undefined && (b.type !== "text" || ("text" in b && typeof b.text === "string" && b.text.trim().length > 0)),
	);
	const content: AssistantBlock[] = [];
	let saved = 0;
	let changed = false;
	for (const b of m.content) {
		const thinking = thinkingChars(b);
		if (dropThinking && thinking !== undefined) {
			saved += thinking;
			changed = true;
			continue;
		}
		const t = isToolCall(b) ? trimToolCall(b, s) : undefined;
		if (t) {
			content.push(t.block);
			saved += t.saved;
			changed = true;
			continue;
		}
		content.push(b);
	}
	return changed ? { msg: { ...m, content }, saved } : undefined;
}

function trimToolCall(b: ToolCallBlock, s: ContextSettings): { block: ToolCallBlock; saved: number } | undefined {
	const key = idKey(b.id);
	if (!key) return undefined;
	const suffix = ` … [trimmed; brain_recall("a:${key}") returns the full call]`;
	const acc = { saved: 0 };
	// shortenStrings returns its input or a copy of the same shape: a plain object here.
	const args = shortenStrings(b.arguments, s.argMaxChars, suffix, acc) as Record<string, unknown>;
	if (args === b.arguments) return undefined;
	return { block: { ...b, arguments: args }, saved: acc.saved };
}

/**
 * Copy of `v` with every string longer than `max` (at any depth) shortened to
 * its head plus `suffix`. Returns `v` itself when nothing changed, so callers
 * can detect a no-op by identity. Object key order and non-string values are kept.
 */
function shortenStrings(v: unknown, max: number, suffix: string, acc: { saved: number }): unknown {
	if (typeof v === "string") {
		if (v.length <= max) return v;
		// Never end on half of a surrogate pair.
		const code = v.charCodeAt(ARG_HEAD_CHARS - 1);
		const short = v.slice(0, code >= 0xd800 && code <= 0xdbff ? ARG_HEAD_CHARS - 1 : ARG_HEAD_CHARS) + suffix;
		if (short.length >= v.length) return v;
		acc.saved += v.length - short.length;
		return short;
	}
	if (Array.isArray(v)) {
		let out: unknown[] | undefined;
		for (let i = 0; i < v.length; i++) {
			const next = shortenStrings(v[i], max, suffix, acc);
			if (next !== v[i]) {
				out ??= v.slice();
				out[i] = next;
			}
		}
		return out ?? v;
	}
	if (v && typeof v === "object") {
		let out: Record<string, unknown> | undefined;
		for (const [k, value] of Object.entries(v)) {
			const next = shortenStrings(value, max, suffix, acc);
			if (next !== value) {
				out ??= { ...v };
				out[k] = next;
			}
		}
		return out ?? v;
	}
	return v;
}
