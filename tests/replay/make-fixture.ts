/**
 * Synthetic omp session journal for the replay tests and scripts/replay-session.ts.
 * Plausible shape, no real data: an owner and a PM agent working on a made-up
 * "acme-api" repository. Owner messages, assistant thinking + text + tool calls,
 * large tool results, an image, worker reports (async-result), side entries off
 * the main path, one long autonomous turn (24 tool steps on one owner message),
 * one 70-minute pause and one compaction.
 *
 * Usage numbers come from the generator's own accounting, independent of the
 * replay's fit: a message costs ceil(chars / 2.35) + 5 tokens (an image 1,600),
 * the system prompt and tools 21,000; a request reads what the previous request
 * sent unless the cache expired (60 minutes) or a compaction rewrote the history.
 *
 * Regenerate the checked-in copy:
 *   bun tests/replay/make-fixture.ts > tests/replay/fixtures/synthetic-session.jsonl
 */
import type { AssistantBlock, ImageBlock, Msg, SessionEntryLike, TextBlock } from "../../src/core/types";

export interface SyntheticOptions {
	seed?: number;
	/** Owner turns (default 12). */
	turns?: number;
}

const OVERHEAD_TOKENS = 21_000;
const CHARS_PER_TOKEN = 2.35;
const FRAME_TOKENS = 5;
const IMAGE_TOKENS = 1_600;
const TTL_MS = 60 * 60_000;
const PRICE = { input: 5, output: 25, cacheRead: 0.2, cacheWrite: 8 };
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const WORDS = (
	"order invoice refund ledger worker queue retry handler request response schema migration column index " +
	"cache latency timeout deploy release branch review pipeline job stage test fixture mock client server " +
	"token session config flag rollout metric alert log trace span batch export import parser report owner " +
	"customer payment webhook signature backoff limit page cursor offset account tenant region service"
).split(" ");
const FILES = [
	"src/orders/refund.ts",
	"src/billing/invoice.ts",
	"src/ledger/sync.ts",
	"src/workers/queue.ts",
	"src/api/webhooks.ts",
	"src/db/migrations/0042_add_refund_reason.sql",
	"tests/orders/refund.test.ts",
	"docs/runbooks/ledger-sync.md",
];
const ASKS = [
	"Can you check why the nightly ledger sync failed and whether it blocks the release?",
	"Please look at the refund handler again; support says partial refunds show the wrong total.",
	"What is left before we can cut the 2.4 release? Keep it short.",
	"The webhook retries look too aggressive. Find where the backoff is set and propose a change.",
	"Add a reason column to refunds and wire it through the API, with a migration and tests.",
	"Summarise what the workers reported this morning and what needs my decision.",
	"Review the open merge request for the invoice export and tell me if it is safe to merge.",
	"Run the full test suite and tell me which failures are new.",
];

function rngOf(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Generator-side size of a message: its own count, independent of the replay's. */
function tokensOf(content: string | readonly AssistantBlock[]): number {
	if (typeof content === "string") return Math.ceil(content.length / CHARS_PER_TOKEN) + FRAME_TOKENS;
	let chars = 0;
	let images = 0;
	for (const b of content) {
		if (b.type === "text" && "text" in b && typeof b.text === "string") chars += b.text.length;
		else if (b.type === "thinking" && "thinking" in b && typeof b.thinking === "string") chars += b.thinking.length;
		else if (b.type === "toolCall" && "name" in b && "arguments" in b) chars += String(b.name).length + JSON.stringify(b.arguments).length;
		else if (b.type === "image") images++;
	}
	return Math.ceil(chars / CHARS_PER_TOKEN) + FRAME_TOKENS + images * IMAGE_TOKENS;
}

interface ToolStep {
	id: string;
	name: string;
	args: Record<string, unknown>;
	result: (TextBlock | ImageBlock)[];
}

/** Deterministic synthetic session as JSONL text (one entry per line, trailing newline). */
export function makeSyntheticSession(opts: SyntheticOptions = {}): string {
	const rnd = rngOf(opts.seed ?? 7);
	const turns = opts.turns ?? 12;
	const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
	const chars = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
	const title = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
	const sentence = () => {
		const words = Array.from({ length: int(6, 16) }, () => pick(WORDS));
		return `${title(words.join(" "))}.`;
	};
	const prose = (n: number) => {
		let s = sentence();
		while (s.length < n) s += rnd() < 0.15 ? `\n\n${sentence()}` : ` ${sentence()}`;
		return s;
	};
	const lines = (n: number, line: () => string) => {
		const out: string[] = [];
		for (let len = 0; len < n; ) {
			const l = line();
			out.push(l);
			len += l.length + 1;
		}
		return out.join("\n");
	};
	const logLine = () =>
		pick([
			() => `${rnd() < 0.9 ? "PASS" : "FAIL"} ${pick(FILES)} (${int(3, 900)} ms)`,
			() => `${pick(FILES)}:${int(1, 400)}:${int(1, 60)}  ${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)} = ${int(0, 99999)}`,
			() =>
				`2026-03-02T0${int(0, 9)}:${int(10, 59)}:${int(10, 59)}Z INFO worker[${int(1, 8)}] job=${pick(WORDS)}-${pick(WORDS)} status=${pick(["ok", "ok", "retry", "error"])} ms=${int(5, 4000)}`,
		])();
	const codeLine = () =>
		pick([
			() => `export function ${pick(WORDS)}${title(pick(WORDS))}(input: ${title(pick(WORDS))}) {`,
			() => `\tconst ${pick(WORDS)} = await ${pick(WORDS)}.${pick(WORDS)}(${pick(WORDS)}, { limit: ${int(1, 500)} });`,
			() => `\tif (!${pick(WORDS)}) throw new Error("${sentence()}");`,
			() => `\treturn { ${pick(WORDS)}, ${pick(WORDS)}: ${int(0, 1000)} };`,
			() => "}",
			() => `// ${sentence()}`,
		])();

	const entries: SessionEntryLike[] = [];
	let clock = Date.UTC(2026, 2, 2, 8, 30, 0);
	let parent: string | null = null;
	/** Append an entry stamped now; side entries hang off the path without moving it. */
	const add = (e: { type: string; [key: string]: unknown }, side = false): string => {
		const id = chars("0123456789abcdef", 8);
		entries.push({ ...e, id, parentId: parent, timestamp: new Date(clock).toISOString() });
		if (!side) parent = id;
		return id;
	};

	// What the next request sends, as generator-side token counts per entry.
	let context: { id: string; tokens: number }[] = [];
	let prevTotal = 0;
	let prevAt: number | undefined;
	let rewritten = false;
	const addMessage = (m: Msg & { content: string | AssistantBlock[] }): string => {
		const id = add({ type: "message", message: m });
		context.push({ id, tokens: tokensOf(m.content) });
		return id;
	};
	const respond = (content: AssistantBlock[], stopReason: string) => {
		const total = OVERHEAD_TOKENS + context.reduce((s, c) => s + c.tokens, 0);
		const input = 3;
		const cold = prevAt === undefined || clock - prevAt > TTL_MS;
		const cacheRead = cold ? 0 : rewritten ? OVERHEAD_TOKENS : prevTotal;
		const cacheWrite = total - cacheRead - input;
		const output = tokensOf(content) - FRAME_TOKENS;
		const cost = {
			input: (input * PRICE.input) / 1e6,
			output: (output * PRICE.output) / 1e6,
			cacheRead: (cacheRead * PRICE.cacheRead) / 1e6,
			cacheWrite: (cacheWrite * PRICE.cacheWrite) / 1e6,
		};
		const usage = { input, output, cacheRead, cacheWrite, cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite } };
		prevTotal = total;
		prevAt = clock;
		rewritten = false;
		// Stamped when the stream starts, saved when it ends.
		const message: Msg = { role: "assistant", content, timestamp: clock, model: "claude-example-1", stopReason, usage };
		clock += int(4, 25) * 1000;
		addMessage(message);
	};
	const thinking = (): AssistantBlock => ({ type: "thinking", thinking: prose(int(250, 1400)), thinkingSignature: `sig-${chars("0123456789abcdef", 32)}` });

	add({ type: "session", version: 3, cwd: "/home/dev/Projects/acme-api" }, true);
	add({ type: "model_change", provider: "anthropic", modelId: "claude-example-1" });
	add({ type: "custom", customType: "system-prompt-digest", data: "5f1c0a9e2b7d4c31" });

	const gapTurn = Math.floor(turns / 2);
	const compactTurn = turns - 3;
	const longTurn = gapTurn - 2;
	let imageShown = false;
	let lastUserId: string | undefined;
	for (let turn = 0; turn < turns; turn++) {
		clock += turn === gapTurn ? 70 * 60_000 : int(60, 420) * 1000;
		if (turn === compactTurn && lastUserId) {
			const summary = `<summary>\n${prose(1800)}\n</summary>`;
			const keepFrom = context.findIndex(c => c.id === lastUserId);
			const tokensBefore = OVERHEAD_TOKENS + context.reduce((s, c) => s + c.tokens, 0);
			const id = add({ type: "compaction", summary, firstKeptEntryId: lastUserId, tokensBefore });
			context = [{ id, tokens: tokensOf(summary) }, ...context.slice(keepFrom)];
			rewritten = true;
			clock += 2000;
		}
		const ask = `${pick(ASKS)}${rnd() < 0.5 ? ` ${prose(int(40, 300))}` : ""}`;
		lastUserId = addMessage({ role: "user", content: [{ type: "text", text: ask }], attribution: "user", timestamp: clock });
		const steps = turn === longTurn ? 24 : int(2, 4);
		for (let step = 0; step < steps; step++) {
			clock += int(2, 9) * 1000;
			const calls: ToolStep[] = [];
			for (let c = int(1, 2); c > 0; c--) {
				const kind = !imageShown && turn === 2 ? "image" : pick(["bash", "bash", "read", "read", "write", "grep"]);
				const id = `toolu_01${chars(BASE62, 22)}`;
				if (kind === "image") {
					imageShown = true;
					const image: ImageBlock = { type: "image", data: chars(`${BASE62}+/`, 3000), mimeType: "image/png" };
					calls.push({ id, name: "read", args: { path: "docs/screens/checkout.png" }, result: [{ type: "text", text: "Read image file [image/png]" }, image] });
				} else if (kind === "bash") {
					const text = lines(int(1500, 9000), logLine);
					calls.push({ id, name: "bash", args: { command: `bun test ${pick(FILES)}`, timeout: 120 }, result: [{ type: "text", text }] });
				} else if (kind === "read") {
					calls.push({ id, name: "read", args: { path: pick(FILES) }, result: [{ type: "text", text: lines(int(2000, 10000), codeLine) }] });
				} else if (kind === "write") {
					const path = pick(FILES);
					const content = lines(int(1500, 4500), codeLine);
					calls.push({ id, name: "write", args: { path, content }, result: [{ type: "text", text: `Wrote ${content.length} bytes to ${path}` }] });
				} else {
					calls.push({ id, name: "grep", args: { pattern: pick(WORDS), path: "src" }, result: [{ type: "text", text: lines(int(300, 2500), logLine) }] });
				}
			}
			const blocks: AssistantBlock[] = [thinking()];
			if (rnd() < 0.4) blocks.push({ type: "text", text: prose(int(60, 240)) });
			for (const c of calls) blocks.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.args });
			respond(blocks, "toolUse");
			for (const c of calls) {
				clock += int(1, 30) * 1000;
				addMessage({ role: "toolResult", toolCallId: c.id, toolName: c.name, content: c.result, isError: false, timestamp: clock });
			}
			if (rnd() < 0.3) add({ type: "model_usage", model: "claude-example-small", purpose: "task-label", tokens: int(200, 900) }, true);
			if (step === 0 && turn % 3 === 1) {
				clock += int(20, 120) * 1000;
				const report = `<async-result job="${pick(WORDS)}-${chars("0123456789abcdef", 4)}" status="done">\n${prose(int(1500, 4500))}\n</async-result>`;
				const id = add({ type: "custom_message", customType: "async-result", content: report, display: true, attribution: "agent" });
				context.push({ id, tokens: tokensOf(report) });
			}
		}
		clock += int(2, 9) * 1000;
		respond([thinking(), { type: "text", text: prose(int(300, 1200)) }], "stop");
	}
	return `${entries.map(e => JSON.stringify(e)).join("\n")}\n`;
}

if (import.meta.main) process.stdout.write(makeSyntheticSession());
