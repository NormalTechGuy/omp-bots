/**
 * The harness's only model client (design v2 §9.2): POST /v1/chat/completions on the research shim
 * (`research/hindsight/llm-proxy/shim.py`), which applies the model allowlist, the spend ledger, the
 * cache and the rate-limit pauses. Connection settings come from the job supervisor
 * (`llm-proxy/job.py exec`): HSR_SHIM_URL and HSR_SHIM_TOKEN_FILE.
 *
 * Private text: set `private: true`; the shim then redacts every message with tools/redact.ts and the deny list
 * before anything leaves the host. The job must run with `--data private` (owner consent on file); a private job
 * refuses calls without the flag and a public job refuses calls with it.
 *
 * A cap refusal, a job stop or a redaction failure surfaces as `HsrStop`; `exitOnStop` turns it into exit code 75 (§0).
 * The shim already pauses and retries rate-limited calls with the same model, so this client never retries
 * and never changes model or provider.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { assertPrivate } from "../tools/paths.ts";

export const EXIT_STOP = 75;

export type ResearchModel =
	| "openai-codex/gpt-6.3-astra"
	| "openai-codex/gpt-6-luna"
	| "anthropic/claude-sonnet-5-5"
	| "anthropic/claude-haiku-5-5";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

/** §9.2 cache identity fields; every field is part of the namespace hash. */
export interface NamespaceParts {
	dataId: string;
	asOf: string;
	promptVersion: string;
	model: string;
	effort: string;
	slice: string;
	seed: string | number;
	mode: string;
	replicate: string | number;
	protocolVersion: string;
}

export interface ChatRequest {
	model: ResearchModel;
	messages: ChatMessage[];
	/** Upper bound on output tokens; also what the ledger reserves. */
	maxTokens: number;
	/** openai-codex only: low (default) or medium (astra only). Anthropic runs with thinking off. */
	effort?: "low" | "medium";
	/** JSON Schema; the shim moves it into the prompt (the gateway rejects response_format). */
	schema?: object;
	purpose: string;
	run: string;
	namespace: NamespaceParts;
	/** The messages hold private text (PM, worker, GitLab): sends the redaction flag (Delta 2 item 5). */
	private?: boolean;
	/** C10 repeats only: replicate n ≥ 1 is cached separately from the original answer. */
	replicate?: number;
}

export interface ChatResult {
	text: string;
	usage: { prompt_tokens: number; completion_tokens: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
	cacheHit: boolean;
	ms: number;
}

/** The job must stop: a cap was reached, the shim stopped after repeated rate limits, or redaction failed. */
export class HsrStop extends Error {
	override name = "HsrStop";
}

export class LlmError extends Error {
	override name = "LlmError";
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export function namespaceId(p: NamespaceParts): string {
	return createHash("sha256")
		.update([p.dataId, p.asOf, p.promptVersion, p.model, p.effort, p.slice, p.seed, p.mode, p.replicate, p.protocolVersion].join("|"))
		.digest("hex");
}

let token: string | undefined;

export async function chat(req: ChatRequest): Promise<ChatResult> {
	const url = process.env.HSR_SHIM_URL;
	const tokenFile = process.env.HSR_SHIM_TOKEN_FILE;
	if (!url || !tokenFile) throw new Error("HSR_SHIM_URL / HSR_SHIM_TOKEN_FILE not set: run under llm-proxy/job.py");
	token ??= fs.readFileSync(assertPrivate(tokenFile), "utf8").trim();
	const body: Record<string, unknown> = { model: req.model, messages: req.messages, max_completion_tokens: req.maxTokens };
	if (req.effort) body.reasoning_effort = req.effort;
	if (req.schema) body.response_format = { type: "json_schema", json_schema: { name: "answer", schema: req.schema } };
	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"X-HSR-Purpose": req.purpose,
		"X-HSR-Run": req.run,
		"X-HSR-Namespace": namespaceId(req.namespace),
	};
	if (req.replicate) headers["X-HSR-Nocache"] = String(req.replicate);
	if (req.private) headers["X-HSR-Redact"] = "1";
	const t0 = performance.now();
	// No client timeout: the shim holds requests through 15-minute rate-limit pauses (Bun's default would cut them at 300 s);
	// the shim bounds each upstream attempt itself (--upstream-timeout).
	const res = await fetch(`${url.replace(/\/$/, "")}/chat/completions`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		timeout: false,
	});
	const out = (await res.json()) as {
		choices?: { message?: { content?: string } }[];
		usage?: ChatResult["usage"];
		error?: { type?: string; message?: string };
	};
	const stopTypes = ["hsr_stopped", "hsr_cap_exceeded", "hsr_redaction_failed"];
	if (res.status === 402 || stopTypes.includes(out.error?.type ?? "")) {
		throw new HsrStop(out.error?.message ?? `shim stopped (HTTP ${res.status})`);
	}
	if (res.status !== 200) throw new LlmError(out.error?.message ?? `HTTP ${res.status}`, res.status);
	return {
		text: out.choices?.[0]?.message?.content ?? "",
		usage: out.usage ?? { prompt_tokens: 0, completion_tokens: 0 },
		cacheHit: res.headers.get("X-HSR-Cache") === "hit",
		ms: performance.now() - t0,
	};
}

/** Wrap a job's main: an HsrStop ends the process with code 75 (the supervisor writes the ledger report). */
export async function exitOnStop<T>(main: () => Promise<T>): Promise<T> {
	try {
		return await main();
	} catch (e) {
		if (e instanceof HsrStop) {
			console.error(`HSR STOP: ${e.message}`);
			process.exit(EXIT_STOP);
		}
		throw e;
	}
}
