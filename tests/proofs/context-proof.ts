/**
 * Day-1 proof extension (not shipped). Loaded with `omp -e` on the pm-dev
 * profile to check, against the real provider, that:
 *   1. a `context` handler may replace old tool output and drop old thinking
 *      blocks, and the provider accepts the request;
 *   2. the cache reads the unchanged prefix and writes only from the first
 *      changed message on;
 *   3. a `session_before_compact` result replaces omp's own summary.
 * Controlled per request by /tmp/proof/ctrl.json; logs to /tmp/proof/context.log.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs";

const CTRL = "/tmp/proof/ctrl.json";
const LOG = "/tmp/proof/context.log";

interface Ctrl {
	mask?: boolean;
	dropThinking?: boolean;
	compact?: "custom" | "cancel";
}

function ctrl(): Ctrl {
	try {
		return JSON.parse(fs.readFileSync(CTRL, "utf8")) as Ctrl;
	} catch {
		return {};
	}
}

function log(line: unknown): void {
	fs.appendFileSync(LOG, `${JSON.stringify(line)}\n`);
}

type Msg = { role: string; content?: unknown; toolCallId?: string; toolName?: string; synthetic?: boolean };

export default function contextProof(pi: ExtensionAPI) {
	pi.on("context", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const c = ctrl();
		const messages = event.messages as unknown as Msg[];
		let lastUser = -1;
		messages.forEach((m, i) => {
			if (m.role === "user" && !m.synthetic) lastUser = i;
		});
		const roles = messages.map(m => m.role[0]).join("");
		if (!c.mask || lastUser <= 0) {
			log({ t: Date.now(), n: messages.length, roles, masked: 0 });
			return;
		}
		let masked = 0;
		let firstChanged = -1;
		const out = messages.map((m, i) => {
			if (i >= lastUser) return m;
			if (m.role === "toolResult" && Array.isArray(m.content)) {
				const chars = (m.content as { type: string; text?: string }[]).reduce((s, b) => s + (b.text?.length ?? 0), 0);
				if (chars < 200) return m;
				masked++;
				if (firstChanged < 0) firstChanged = i;
				return {
					...m,
					content: [{ type: "text", text: `[stored output p:${(m.toolCallId ?? "").slice(-8)} ${m.toolName}: ${chars} chars]` }],
				};
			}
			if (c.dropThinking && m.role === "assistant" && Array.isArray(m.content)) {
				const blocks = m.content as { type: string }[];
				const kept = blocks.filter(b => b.type !== "thinking" && b.type !== "redactedThinking");
				if (kept.length !== blocks.length && kept.length > 0) {
					masked++;
					if (firstChanged < 0) firstChanged = i;
					return { ...m, content: kept };
				}
			}
			return m;
		});
		log({ t: Date.now(), n: messages.length, roles, masked, firstChanged, lastUser });
		return { messages: out as never };
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const c = ctrl();
		log({
			t: Date.now(),
			compact: c.compact ?? "default",
			firstKept: event.preparation.firstKeptEntryId,
			toSummarize: event.preparation.messagesToSummarize.length,
			recent: event.preparation.recentMessages.length,
			tokensBefore: event.preparation.tokensBefore,
		});
		if (c.compact === "cancel") return { cancel: true };
		if (c.compact === "custom") {
			return {
				compaction: {
					summary: "PROOF-SUMMARY: the earlier part of this conversation was about reading notes.txt in /tmp/proof/proj.",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: { proof: true },
				},
			};
		}
	});
}
