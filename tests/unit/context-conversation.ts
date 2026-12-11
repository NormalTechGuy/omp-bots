/** Deterministic conversation builder shared by the context engine tests (not a test file itself). */
import type {
	AssistantBlock,
	AssistantMsg,
	CustomMsg,
	ImageBlock,
	Msg,
	SessionEntryLike,
	TextBlock,
	ToolCallBlock,
	ToolResultMsg,
	UserMsg,
} from "../../src/core/types";

/** Text of exactly `n` characters, distinct per `tag`. */
export function filler(tag: string, n: number): string {
	let s = "";
	for (let i = 0; s.length < n; i++) s += `${tag} line ${i}: lorem ipsum dolor sit amet\n`;
	return s.slice(0, n);
}

export class Conversation {
	readonly messages: Msg[] = [];
	/** Timestamp of the latest message; each new message is one second later. */
	now = Date.UTC(2026, 0, 5, 9, 0, 0);
	#calls = 0;
	#turns = 0;

	#stamp(): number {
		this.now += 1000;
		return this.now;
	}

	user(text: string, synthetic = false): UserMsg {
		const m: UserMsg = { role: "user", content: [{ type: "text", text }], timestamp: this.#stamp(), ...(synthetic ? { synthetic } : {}) };
		this.messages.push(m);
		return m;
	}

	assistant(content: AssistantBlock[]): AssistantMsg {
		const m: AssistantMsg = { role: "assistant", content, timestamp: this.#stamp(), stopReason: "toolUse" };
		this.messages.push(m);
		return m;
	}

	/** A tool-call block with a unique id whose last 8 characters are a zero-padded counter. */
	call(name: string, args: Record<string, unknown>): ToolCallBlock {
		this.#calls++;
		return { type: "toolCall", id: `toolu_01T${String(this.#calls).padStart(8, "0")}`, name, arguments: args };
	}

	result(call: ToolCallBlock, text: string, images = 0): ToolResultMsg {
		const content: (TextBlock | ImageBlock)[] = text ? [{ type: "text", text }] : [];
		for (let i = 0; i < images; i++) content.push({ type: "image", data: filler(`img${i}`, 900), mimeType: "image/png" });
		const m: ToolResultMsg = { role: "toolResult", toolCallId: call.id, toolName: call.name, content, isError: false, timestamp: this.#stamp() };
		this.messages.push(m);
		return m;
	}

	/** A custom message (worker report); `at` overrides its timestamp without moving the clock. */
	custom(customType: string, text: string, at?: number): CustomMsg {
		const m: CustomMsg = { role: "custom", customType, content: text, display: true, timestamp: at ?? this.#stamp() };
		this.messages.push(m);
		return m;
	}

	/** One owner turn: ask, assistant thinking + tool call, `outChars` of tool output, short reply. */
	turn(outChars = 2000): void {
		this.#turns++;
		this.user(`ask ${this.#turns}`);
		const c = this.call("bash", { command: `make check-${this.#turns}` });
		this.assistant([{ type: "thinking", thinking: filler(`think${this.#turns}`, 300) }, c]);
		this.result(c, filler(`out${this.#turns}`, outChars));
		this.assistant([{ type: "text", text: `Turn ${this.#turns} done.` }]);
	}

	/** Session journal entries for the messages so far (custom messages as `custom_message` entries). */
	entries(): SessionEntryLike[] {
		let parent: string | null = null;
		return this.messages.map((m, i) => {
			const id = `e${String(i).padStart(7, "0")}`;
			const timestamp = new Date(m.timestamp ?? 0).toISOString();
			const entry: SessionEntryLike =
				m.role === "custom"
					? { type: "custom_message", id, parentId: parent, timestamp, customType: m.customType, content: m.content, display: m.display }
					: { type: "message", id, parentId: parent, timestamp, message: m };
			parent = id;
			return entry;
		});
	}
}

/** Index of the `n`-th most recent non-synthetic user message (where the keep window of `n` turns starts). */
export function keepStartOf(messages: readonly Msg[], n: number): number {
	let seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === "user" && !m.synthetic && ++seen === n) return i;
	}
	return 0;
}
