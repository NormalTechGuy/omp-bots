/**
 * Window annotation of all 500 LongMemEval questions for Q3 (design v2 §4.2, Appendix A6).
 *
 *   python3 research/hindsight/llm-proxy/job.py run --name 1f-windows --batch 1 --heavy --wait-lock \
 *       --projected-tokens 900000 --wait -- bun research/hindsight/datasets/lme.windows.ts
 *
 * Reads only arm-readable files (`P/d1-lme/arm/queries.jsonl`, `splits.json`): the question text and its
 * date, never gold, types or the temporal parser (M3), so the annotation is independent of both.
 * Each question is annotated twice by openai-codex/gpt-6.3-astra (effort low) with the A6 rubric and the
 * same fictional few-shot examples in two different orders; when the two answers disagree a third call
 * (third order) is made and the majority decides. Window membership (W) is the majority of the `window`
 * booleans; the bounds are the majority (start, end) among the window-positive answers, flagged when no two
 * agree. Every model answer goes through the shim and the ledger (harness/llm.ts) and is cached there.
 *
 * `--pilot N` annotates only the first N dev questions and writes windows.pilot.json (prompt check; dev only).
 *
 * `--model openai-codex/gpt-6-luna` uses luna (approved deviation, see P/prereg/deviations.md).
 * `--agreement` (with --model luna): for every (question, few-shot order) astra already answered (read from the shim's
 * cache, no astra call), asks luna the same request and compares (window, start, end); writes windows.agreement.json.
 *
 * Writes P/d1-lme/windows.raw.jsonl (every call) and P/d1-lme/windows.json (per question token: window,
 * start, end, votes, split; summary with n_W on test and dev).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type ChatMessage, chat, exitOnStop, type NamespaceParts, namespaceId } from "../harness/llm";
import { assertPrivate, writePrivate } from "../tools/paths";
import { ARM, D1, type D1Query, P, sha256 } from "./lme.common";

const ASTRA = "openai-codex/gpt-6.3-astra" as const;
const LUNA = "openai-codex/gpt-6-luna" as const;
type WindowModel = typeof ASTRA | typeof LUNA;
const modelArg = process.argv.indexOf("--model");
/** Design §4.2: astra. Approved deviation (parent, 2026-12-12; P/prereg/deviations.md): luna while astra is at capacity. */
const MODEL: WindowModel = modelArg > 0 ? (process.argv[modelArg + 1] as WindowModel) : ASTRA;
if (MODEL !== ASTRA && MODEL !== LUNA) throw new Error(`--model must be ${ASTRA} or ${LUNA}`);
const PROMPT_VERSION = "A6-v1";
const MAX_TOKENS = 1500;
const PARALLEL = 6; // the shim enforces openai-codex concurrency 3; this only keeps its queue full

/** A6 verbatim, plus the output-format sentences the few-shot examples need. */
const SYSTEM = [
	"You annotate questions a user asks a chat assistant about their own past conversations.",
	"Does the question restrict the relevant events to a calendar window relative to the question date (e.g. last week, in March, yesterday)? Arithmetic over event dates ('how many days ago') is not a window.",
	'Answer {"window": true|false, "start": ISO|null, "end": ISO|null}.',
	"start and end are the first and last calendar day of the window as YYYY-MM-DD (inclusive), resolved against the question date; both null when window is false.",
	"Answer with the JSON object only.",
].join("\n");

/** Fictional examples (authored for this rubric; not LongMemEval text). */
interface Shot {
	q: string;
	date: string;
	a: { window: boolean; start: string | null; end: string | null };
}
const SHOTS: Shot[] = [
	{ q: "Which museum did I visit last weekend?", date: "2024/04/17 (Wed) 09:12", a: { window: true, start: "2024-04-13", end: "2024-04-14" } },
	{ q: "How many days ago did I repaint the fence?", date: "2024/04/17 (Wed) 09:12", a: { window: false, start: null, end: null } },
	{ q: "What did I cook for dinner yesterday?", date: "2023/11/02 (Thu) 18:40", a: { window: true, start: "2023-11-01", end: "2023-11-01" } },
	{ q: "Which came first, my dentist appointment or the car service?", date: "2023/11/02 (Thu) 18:40", a: { window: false, start: null, end: null } },
	{ q: "How many books did I finish in March?", date: "2022/06/09 (Thu) 14:05", a: { window: true, start: "2022-03-01", end: "2022-03-31" } },
	{ q: "What is the name of my neighbour's dog?", date: "2022/06/09 (Thu) 14:05", a: { window: false, start: null, end: null } },
];
/** Three fixed few-shot orders: as listed, reversed, interleaved. */
const ORDERS: number[][] = [
	[0, 1, 2, 3, 4, 5],
	[5, 4, 3, 2, 1, 0],
	[3, 0, 5, 2, 1, 4],
];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** LongMemEval's date format, e.g. "2023/05/30 (Tue) 23:40", from the arm-readable ISO `now` (UTC). */
function lmeDate(iso: string): string {
	const d = new Date(iso);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} (${WEEKDAYS[d.getUTCDay()]}) ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

interface Answer {
	window: boolean;
	start: string | null;
	end: string | null;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Parses a model answer; null when it is not a valid A6 object. Bounds are cut to the calendar day. */
export function parseAnswer(text: string): Answer | null {
	const m = text.match(/\{[\s\S]*\}/);
	if (!m) return null;
	let o: unknown;
	try {
		o = JSON.parse(m[0]);
	} catch {
		return null;
	}
	if (typeof o !== "object" || o === null || typeof (o as Answer).window !== "boolean") return null;
	const day = (v: unknown) => (typeof v === "string" && DAY.test(v.slice(0, 10)) ? v.slice(0, 10) : null);
	const a = o as Answer;
	if (!a.window) return { window: false, start: null, end: null };
	return { window: true, start: day(a.start), end: day(a.end) };
}

const SCHEMA = {
	type: "object",
	properties: {
		window: { type: "boolean" },
		start: { type: ["string", "null"] },
		end: { type: ["string", "null"] },
	},
	required: ["window", "start", "end"],
	additionalProperties: false,
};

interface Vote {
	order: number;
	answer: Answer | null;
	raw: string;
	cacheHit: boolean;
	usage: unknown;
}

const queriesFile = assertPrivate(`${ARM}/queries.jsonl`);
const queriesSha = sha256(readFileSync(queriesFile));

/** The exact request body harness/llm.ts sends and the namespace it hashes, for one question, order and model. */
function request(q: D1Query, order: number, model: WindowModel) {
	const messages: ChatMessage[] = [{ role: "system", content: SYSTEM }];
	for (const i of ORDERS[order] ?? []) {
		const s = SHOTS[i]!;
		messages.push({ role: "user", content: `Question date: ${s.date}\nQuestion: ${s.q}` }, { role: "assistant", content: JSON.stringify(s.a) });
	}
	messages.push({ role: "user", content: `Question date: ${lmeDate(q.now)}\nQuestion: ${q.text}` });
	const namespace: NamespaceParts = {
		dataId: `d1-lme/queries@${queriesSha}`,
		asOf: "",
		promptVersion: PROMPT_VERSION,
		model,
		effort: "low",
		slice: "all-500",
		seed: `order-${order}`,
		mode: "window-annotation",
		replicate: 0,
		protocolVersion: "v2",
	};
	return { messages, namespace };
}

async function annotate(q: D1Query, order: number): Promise<Vote> {
	const { messages, namespace } = request(q, order, MODEL);
	const r = await chat({ model: MODEL, effort: "low", messages, maxTokens: MAX_TOKENS, schema: SCHEMA, purpose: "window-annotation", run: "1f-windows", namespace });
	return { order, answer: parseAnswer(r.text), raw: r.text, cacheHit: r.cacheHit, usage: r.usage };
}

/** Python json.dumps(sort_keys=True, separators=(",", ":")) with its default ensure_ascii, as the shim keys its cache. */
function pyCanon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(pyCanon).join(",")}]`;
	if (v !== null && typeof v === "object")
		return `{${Object.keys(v)
			.sort()
			.map((k) => `${pyCanon(k)}:${pyCanon((v as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** An answer already in the shim's cache (no call, no spend), or null. Mirrors shim.py `_chat`'s cache key. */
export function cachedAnswer(q: D1Query, order: number, model: WindowModel): string | null {
	const { messages, namespace } = request(q, order, model);
	const body = { model, messages, max_completion_tokens: MAX_TOKENS, reasoning_effort: "low", response_format: { type: "json_schema", json_schema: { name: "answer", schema: SCHEMA } } };
	const k = createHash("sha256").update(`${namespaceId(namespace)}\n0\n${pyCanon(body)}`).digest("hex");
	const file = assertPrivate(`${P}/cache/llm/${k.slice(0, 2)}/${k}.json`);
	if (!existsSync(file)) return null;
	return (JSON.parse(readFileSync(file, "utf8")) as { response: { choices: { message: { content: string } }[] } }).response.choices[0]!.message.content;
}

const key = (a: Answer) => JSON.stringify([a.window, a.start, a.end]);

/** Majority over valid votes: window boolean, then bounds among window-positive votes. */
export function decide(votes: Answer[]): { window: boolean | null; start: string | null; end: string | null; boundsAgreed: boolean } {
	const t = votes.filter((v) => v.window).length;
	const f = votes.length - t;
	if (t === f) return { window: null, start: null, end: null, boundsAgreed: false };
	if (f > t) return { window: false, start: null, end: null, boundsAgreed: true };
	const counts = new Map<string, { a: Answer; n: number }>();
	for (const v of votes.filter((x) => x.window)) {
		const c = counts.get(key(v)) ?? { a: v, n: 0 };
		c.n++;
		counts.set(key(v), c);
	}
	const best = [...counts.values()].sort((x, y) => y.n - x.n)[0]!;
	return { window: true, start: best.a.start, end: best.a.end, boundsAgreed: best.n >= 2 };
}

async function pool<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(xs.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (next < xs.length) {
				const i = next++;
				out[i] = await f(xs[i]!);
			}
		}),
	);
	return out;
}

async function main() {
	const queries: D1Query[] = readFileSync(queriesFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const splits = JSON.parse(readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[]; test: string[] };
	const splitOf = new Map<string, "dev" | "test">([...splits.dev.map((t) => [t, "dev"] as const), ...splits.test.map((t) => [t, "test"] as const)]);
	if (queries.length !== 500 || splitOf.size !== 500) throw new Error(`expected 500 queries and splits, got ${queries.length}/${splitOf.size}`);
	if (process.argv.includes("--agreement")) {
		if (MODEL !== LUNA) throw new Error("--agreement compares luna with cached astra answers: pass --model " + LUNA);
		const pairs = queries.flatMap((q) => ORDERS.map((_, order) => ({ q, order, astra: cachedAnswer(q, order, ASTRA) }))).filter((x) => x.astra !== null);
		const rows = await pool(pairs, PARALLEL, async ({ q, order, astra }) => {
			const luna = await annotate(q, order);
			const a = parseAnswer(astra!);
			return { qtok: q.queryId, split: splitOf.get(q.queryId), order, question: q.text, now: q.now, astra: a && key(a), luna: luna.answer && key(luna.answer), agree: !!a && !!luna.answer && key(a) === key(luna.answer) };
		});
		const summary = { comparedAt: new Date().toISOString(), astraAnswers: rows.length, questions: new Set(rows.map((r) => r.qtok)).size, agree: rows.filter((r) => r.agree).length, rule: "full run with luna if agree >= 16 of 18 (parent, 2026-12-12)" };
		writePrivate(`${D1}/windows.agreement.json`, `${JSON.stringify({ summary, rows }, null, 1)}\n`);
		console.log(JSON.stringify({ summary, disagreements: rows.filter((r) => !r.agree) }, null, 1));
		return;
	}
	const pilotArg = process.argv.indexOf("--pilot");
	const pilot = pilotArg > 0 ? Number(process.argv[pilotArg + 1]) : 0;
	const selected = pilot ? queries.filter((q) => splitOf.get(q.queryId) === "dev").slice(0, pilot) : queries;

	const raw: string[] = [];
	const rows = await pool(selected, PARALLEL, async (q) => {
		const votes: Vote[] = await Promise.all([annotate(q, 0), annotate(q, 1)]);
		const [a, b] = votes as [Vote, Vote];
		if (!a.answer || !b.answer || key(a.answer) !== key(b.answer)) votes.push(await annotate(q, 2));
		for (const v of votes) raw.push(JSON.stringify({ qtok: q.queryId, ...v }));
		const valid = votes.map((v) => v.answer).filter((x): x is Answer => x !== null);
		const d = decide(valid);
		return {
			qtok: q.queryId,
			split: splitOf.get(q.queryId),
			question: q.text,
			now: q.now,
			...d,
			calls: votes.length,
			invalid: votes.length - valid.length,
			votes: votes.map((v) => (v.answer ? key(v.answer) : null)),
		};
	});

	const pos = (s?: string) => rows.filter((r) => r.window === true && (!s || r.split === s)).length;
	const summary = {
		annotatedAt: new Date().toISOString(),
		design: "v2 §4.2, Appendix A6",
		model: MODEL,
		effort: "low",
		promptVersion: PROMPT_VERSION,
		promptSha256: sha256(JSON.stringify({ SYSTEM, SHOTS, ORDERS })),
		queriesSha256: queriesSha,
		questions: rows.length,
		calls: rows.reduce((s, r) => s + r.calls, 0),
		thirdCalls: rows.filter((r) => r.calls === 3).length,
		invalidAnswers: rows.reduce((s, r) => s + r.invalid, 0),
		unresolved: rows.filter((r) => r.window === null).length,
		boundsNotAgreed: rows.filter((r) => r.window === true && !r.boundsAgreed).length,
		windowPositive: { all: pos(), test: pos("test"), dev: pos("dev") },
		n_W: pos("test"),
		q3Confirmatory: pos("test") >= 62,
	};
	const base = pilot ? "windows.pilot" : "windows";
	writePrivate(`${D1}/${base}.raw.jsonl`, `${raw.join("\n")}\n`);
	writePrivate(`${D1}/${base}.json`, `${JSON.stringify({ summary, questions: rows }, null, 1)}\n`);
	console.log(JSON.stringify(summary, null, 1));
}

if (import.meta.main) await exitOnStop(main);
