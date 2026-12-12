/**
 * D1 LongMemEval_S freeze (design v2 §4.1, Delta 1 item 4): shared constants,
 * source types and helpers for `lme.freeze.ts`, `lme.verify.ts` and the
 * embedding tools. Every read and write goes through tools/paths.ts.
 */

import { createHash, createHmac } from "node:crypto";
import type { HistoryItem } from "../harness/types";
import { privateRoot } from "../tools/paths";

/** Private research root (design §0 PATHS), checked by tools/paths.ts. */
export const P = privateRoot();

export const SOURCE = `${P}/data/longmemeval/longmemeval_s_cleaned.json`;
export const D1 = `${P}/d1-lme`;
/** Arm-readable files: haystacks, queries, splits. Never gold, types, original ids. */
export const ARM = `${D1}/arm`;
export const SECRET = `${D1}/secret`;
/** Private seed of the order of queries.jsonl and the split lists (Delta 2 item 3). */
export const ORDER_SEED = `${D1}/order-seed`;
export const SIDECAR = `${D1}/sidecar.jsonl`;
export const QA_LIST = `${D1}/qa-list.json`;
export const FREEZE = `${D1}/freeze.json`;
export const ROUNDTRIP = `${D1}/roundtrip.json`;

export const SEED = "20261212";
export const TYPES = [
	"knowledge-update",
	"multi-session",
	"temporal-reasoning",
	"single-session-user",
	"single-session-assistant",
	"single-session-preference",
] as const;
export type QType = (typeof TYPES)[number];
/** Types whose dev share is 8 ordinary + 2 abstention (§4.1). */
export const ABS_TYPES: readonly QType[] = ["knowledge-update", "multi-session", "temporal-reasoning", "single-session-user"];
export const DEV_PER_TYPE = 10;
export const DEV_ABS_PER_TYPE = 2;
/** QA list quotas over ordinary test questions (§4.1). */
export const QA_QUOTA: Record<QType, number> = {
	"knowledge-update": 23,
	"multi-session": 23,
	"temporal-reasoning": 23,
	"single-session-user": 23,
	"single-session-assistant": 23,
	"single-session-preference": 20,
};
export const QA_ABSTENTION = 15;
export const QA_ABS_EVERY = 10;

export interface LmeTurn {
	role: "user" | "assistant";
	content: string;
	has_answer?: boolean;
}
export interface LmeQuestion {
	question_id: string;
	question_type: QType;
	question: string;
	answer: string | number;
	question_date: string;
	haystack_dates: string[];
	haystack_session_ids: string[];
	haystack_sessions: LmeTurn[][];
	answer_session_ids: string[];
}

/** A D1 item: a §9.1 `HistoryItem` with one owner or agent turn (no memory fields). */
export type D1Item = HistoryItem & {
	kind: "owner" | "agent";
	title: "Owner" | "Agent";
	order: [number, number];
	unit: { source: "session"; path: string; embed: true };
};
export interface D1Query {
	queryId: string;
	text: string;
	project: string;
	/** Question date: anchor for temporal parsing, recency and the answer prompt's "Current Date". */
	now: string;
	/** D1 complete-history mode (Delta 2 item 7): every supplied turn is available to every arm. */
	history: "complete";
	/** Availability cut in that mode: the haystack's last session date + 1 s (every item is before it). */
	historyAsOf: string;
}
/** Private gold and original ids; read by scorers only, never by an arm or a model prompt. */
export interface SidecarRow {
	qtok: string;
	questionId: string;
	type: QType;
	abstention: boolean;
	split: "dev" | "test";
	answer: string | number;
	questionDate: string;
	now: string;
	/** Original session id per slot (slot = index in the supplied list). */
	slotSessionIds: string[];
	slotDates: string[];
	answerSessionIds: string[];
	goldSlots: number[];
	/** Item ids of `has_answer` turns. */
	hasAnswerItems: string[];
	/** No session dated at or after the question date. */
	timeConsistent: boolean;
	/** Slots dated at or after the question date. */
	futureSlots: number[];
	turns: number;
	/** `has_answer` items dated at or after `now` (reachable only in complete-history mode). */
	futureEvidenceItems: string[];
	/** Feasibility-probe exposure before the freeze (D-002; lme.exposures.ts), null if none. */
	feasibilityExposure: "gold-scored" | "text-only" | null;
	/** Excluded from LongMemEval test headlines (D-002: gold-scored exposure); reported with them for sensitivity. */
	headlineExcluded: boolean;
}

export function sha256(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
/** RFC 4648 base32 (lower case, no padding). */
export function base32(buf: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of buf) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += B32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += B32[(value << (5 - bits)) & 31];
	return out;
}

/** qtok = base32(HMAC-SHA256(secret, qid))[:6] (§4.1). */
export function qtokOf(secret: string, qid: string): string {
	return base32(createHmac("sha256", secret).update(qid).digest()).slice(0, 6);
}

export const itemId = (qtok: string, slot: number, turn: number): string =>
	`${qtok}/s${String(slot).padStart(3, "0")}/t${String(turn).padStart(3, "0")}`;
export const blockIdOf = (qtok: string, slot: number): string => `${qtok}/s${String(slot).padStart(3, "0")}`;
export const projectOf = (qtok: string): string => `lme-${qtok}`;

/** "2023/05/20 (Sat) 02:21" → "2023-05-20T02:21:00.000Z" (dates carry no zone; read as UTC). */
export function isoOf(d: string): string {
	const m = /^(\d{4})\/(\d{2})\/(\d{2}) \(\w{3}\) (\d{2}):(\d{2})$/.exec(d);
	if (!m) throw new Error(`unparsable LongMemEval date: ${d}`);
	return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00.000Z`;
}

/** Deterministic rank key for seeded selection (independent of the run secret). */
export const rankKey = (qid: string): string => sha256(`${SEED}|${qid}`);
export const isAbstention = (qid: string): boolean => qid.endsWith("_abs");

/** Seeded position key of a question token in arm-readable lists (never source order). */
export const armOrderKey = (orderSeed: string, qtok: string): string => sha256(`${orderSeed}|${qtok}`);

/** Ingest order of a haystack (Delta 1 item 4): session date, then slot. */
export function slotOrder(q: LmeQuestion): number[] {
	const iso = q.haystack_dates.map(isoOf);
	return iso.map((_, i) => i).sort((a, b) => (iso[a] as string).localeCompare(iso[b] as string) || a - b);
}
