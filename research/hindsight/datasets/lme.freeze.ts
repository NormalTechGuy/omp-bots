/**
 * D1 LongMemEval_S freeze (design v2 §4.1, Delta 1 item 4).
 *
 *   bun research/hindsight/datasets/lme.freeze.ts [--new-secret]
 *
 * Writes, all under P/d1-lme (mode 0700 dirs, 0600 files):
 *   secret                      random per-run HMAC key (kept unless --new-secret)
 *   order-seed                  random seed of the arm-readable list order (kept; Delta 2 item 3)
 *   arm/haystacks/<qtok>.jsonl  every supplied turn as a §9.1 item, in ingest order
 *                               (session date, then slot, then turn)
 *   arm/queries.jsonl           {queryId, text, project, now, history, historyAsOf} per
 *                               question, in seeded random order (Delta 2 items 3, 7)
 *   arm/splits.json             dev / test question tokens, in the same seeded order
 *   sidecar.jsonl               original ids, type, abstention, gold, feasibility
 *                               exposure (D-002) (scorers only)
 *   qa-list.json                150 test tokens in QA order (private: positions reveal abstention)
 *   freeze.json                 counts, seed, source and output sha256
 * Then run lme.verify.ts for the round trip and the leak check.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import {
	ABS_TYPES,
	armOrderKey,
	ORDER_SEED,
	ARM,
	type D1Item,
	type D1Query,
	DEV_ABS_PER_TYPE,
	DEV_PER_TYPE,
	FREEZE,
	isAbstention,
	isoOf,
	itemId,
	blockIdOf,
	type LmeQuestion,
	projectOf,
	QA_ABS_EVERY,
	QA_ABSTENTION,
	QA_LIST,
	QA_QUOTA,
	type QType,
	qtokOf,
	rankKey,
	SECRET,
	SEED,
	SIDECAR,
	type SidecarRow,
	sha256,
	slotOrder,
	SOURCE,
	TYPES,
} from "./lme.common";
import { itemVersion } from "../harness/types";
import { feasibilityExposures } from "./lme.exposures";
import { assertPrivate, ensurePrivateDir, writePrivate } from "../tools/paths";

const newSecret = process.argv.includes("--new-secret");

function write(path: string, data: string): string {
	writePrivate(path, data);
	return sha256(data);
}

const srcBytes = readFileSync(assertPrivate(SOURCE));
const sourceSha = sha256(srcBytes);
const questions = JSON.parse(srcBytes.toString("utf8")) as LmeQuestion[];
if (questions.length !== 500) throw new Error(`expected 500 questions, got ${questions.length}`);

ensurePrivateDir(`${ARM}/haystacks`);

if (newSecret || !existsSync(SECRET)) write(SECRET, randomBytes(32).toString("hex"));
const secret = readFileSync(assertPrivate(SECRET), "utf8").trim();
if (!existsSync(ORDER_SEED)) write(ORDER_SEED, randomBytes(32).toString("hex"));
const orderSeed = readFileSync(assertPrivate(ORDER_SEED), "utf8").trim();
const exposures = feasibilityExposures(questions);

const qtok = new Map<string, string>();
for (const q of questions) qtok.set(q.question_id, qtokOf(secret, q.question_id));
if (new Set(qtok.values()).size !== questions.length) throw new Error("qtok collision: rerun with --new-secret");

// ---- splits (seeded rank, independent of the secret) -------------------------------------
const byRank = [...questions].sort((a, b) => rankKey(a.question_id).localeCompare(rankKey(b.question_id)));
const dev = new Set<string>();
for (const t of TYPES) {
	const ofType = byRank.filter(q => q.question_type === t);
	const nAbs = ABS_TYPES.includes(t) ? DEV_ABS_PER_TYPE : 0;
	const abs = ofType.filter(q => isAbstention(q.question_id)).slice(0, nAbs);
	const ord = ofType.filter(q => !isAbstention(q.question_id)).slice(0, DEV_PER_TYPE - nAbs);
	if (abs.length !== nAbs || ord.length !== DEV_PER_TYPE - nAbs) throw new Error(`not enough questions for dev in ${t}`);
	for (const q of [...abs, ...ord]) dev.add(q.question_id);
}
const splitOf = (qid: string): "dev" | "test" => (dev.has(qid) ? "dev" : "test");

// ---- QA list: 135 ordinary by largest remainder + 15 abstention at 10, 20, …, 150 ---------
const testOrd = new Map<QType, LmeQuestion[]>();
for (const t of TYPES) {
	const pool = byRank.filter(q => q.question_type === t && !isAbstention(q.question_id) && splitOf(q.question_id) === "test");
	if (pool.length < QA_QUOTA[t]) throw new Error(`QA quota ${t}: ${pool.length} < ${QA_QUOTA[t]}`);
	testOrd.set(t, pool.slice(0, QA_QUOTA[t]));
}
const nOrd = TYPES.reduce((s, t) => s + QA_QUOTA[t], 0);
const count = Object.fromEntries(TYPES.map(t => [t, 0])) as Record<QType, number>;
const ordSeq: LmeQuestion[] = [];
for (let k = 1; k <= nOrd; k++) {
	let best: QType | undefined;
	let bestGap = Number.NEGATIVE_INFINITY;
	for (const t of TYPES) {
		if (count[t] >= QA_QUOTA[t]) continue;
		const gap = (QA_QUOTA[t] * k) / nOrd - count[t];
		if (gap > bestGap + 1e-12) {
			best = t;
			bestGap = gap;
		}
	}
	if (!best) throw new Error("QA sequencing ran out of types");
	ordSeq.push((testOrd.get(best) as LmeQuestion[])[count[best]] as LmeQuestion);
	count[best]++;
}
const testAbs = byRank.filter(q => isAbstention(q.question_id) && splitOf(q.question_id) === "test").slice(0, QA_ABSTENTION);
if (testAbs.length !== QA_ABSTENTION) throw new Error("not enough test abstention questions");
const qaList: string[] = [];
for (let pos = 1, o = 0, a = 0; pos <= nOrd + QA_ABSTENTION; pos++) {
	const q = pos % QA_ABS_EVERY === 0 ? testAbs[a++] : ordSeq[o++];
	qaList.push(qtok.get((q as LmeQuestion).question_id) as string);
}

/** Question tokens in the seeded arm-readable order. */
function armOrder(toks: string[]): string[] {
	return [...toks].sort((a, b) => armOrderKey(orderSeed, a).localeCompare(armOrderKey(orderSeed, b)));
}

// ---- items, queries, sidecar ---------------------------------------------------------------
for (const f of readdirSync(assertPrivate(`${ARM}/haystacks`))) rmSync(assertPrivate(`${ARM}/haystacks/${f}`));
const hayShas: Record<string, string> = {};
const queries = new Map<string, string>();
const sidecar: string[] = [];
let totalItems = 0;
let timeConsistent = 0;
for (const q of questions) {
	const tok = qtok.get(q.question_id) as string;
	const project = projectOf(tok);
	const now = isoOf(q.question_date);
	const hasAnswer: string[] = [];
	const futureEvidence: string[] = [];
	const lines: string[] = [];
	for (const slot of slotOrder(q)) {
		const when = isoOf(q.haystack_dates[slot] as string);
		const turns = q.haystack_sessions[slot] as LmeQuestion["haystack_sessions"][number];
		turns.forEach((t, turn) => {
			const id = itemId(tok, slot, turn);
			const base: Omit<D1Item, "version"> = {
				id,
				project,
				kind: t.role === "user" ? "owner" : "agent",
				availableAt: when,
				mentionedAt: when,
				order: [slot, turn],
				canonicalKey: id,
				blockId: blockIdOf(tok, slot),
				...(turn > 0 ? { parentId: itemId(tok, slot, turn - 1) } : {}),
				title: t.role === "user" ? "Owner" : "Agent",
				text: t.content,
				unit: { source: "session", path: `sessions/${blockIdOf(tok, slot)}.jsonl`, embed: true },
			};
			lines.push(JSON.stringify({ ...base, version: itemVersion(base) }));
			if (t.has_answer === true) {
				hasAnswer.push(id);
				if (when >= now) futureEvidence.push(id);
			}
		});
	}
	totalItems += lines.length;
	hayShas[tok] = write(`${ARM}/haystacks/${tok}.jsonl`, `${lines.join("\n")}\n`);
	const lastSession = Math.max(...q.haystack_dates.map(d => Date.parse(isoOf(d))));
	const query: D1Query = { queryId: tok, text: q.question, project, now, history: "complete", historyAsOf: new Date(lastSession + 1000).toISOString() };
	queries.set(tok, JSON.stringify(query));
	const exposure = exposures.get(q.question_id)?.level ?? null;
	const slotIso = q.haystack_dates.map(isoOf);
	const futureSlots = slotIso.flatMap((d, i) => (d >= now ? [i] : []));
	const gold = new Set(q.answer_session_ids);
	const row: SidecarRow = {
		qtok: tok,
		questionId: q.question_id,
		type: q.question_type,
		abstention: isAbstention(q.question_id),
		split: splitOf(q.question_id),
		answer: q.answer,
		questionDate: q.question_date,
		now,
		slotSessionIds: q.haystack_session_ids,
		slotDates: q.haystack_dates,
		answerSessionIds: q.answer_session_ids,
		goldSlots: q.haystack_session_ids.flatMap((s, i) => (gold.has(s) ? [i] : [])),
		hasAnswerItems: hasAnswer.sort(),
		timeConsistent: futureSlots.length === 0,
		futureSlots,
		turns: lines.length,
		futureEvidenceItems: futureEvidence.sort(),
		feasibilityExposure: exposure,
		headlineExcluded: exposure === "gold-scored" && splitOf(q.question_id) === "test",
	};
	if (row.timeConsistent) timeConsistent++;
	sidecar.push(JSON.stringify(row));
}

const shas = {
	queries: write(`${ARM}/queries.jsonl`, `${armOrder([...queries.keys()]).map(t => queries.get(t)).join("\n")}\n`),
	splits: write(
		`${ARM}/splits.json`,
		`${JSON.stringify(
			{
				seed: SEED,
				dev: armOrder(questions.filter(q => splitOf(q.question_id) === "dev").map(q => qtok.get(q.question_id) as string)),
				test: armOrder(questions.filter(q => splitOf(q.question_id) === "test").map(q => qtok.get(q.question_id) as string)),
			},
			null,
			1,
		)}\n`,
	),
	sidecar: write(SIDECAR, `${sidecar.join("\n")}\n`),
	qaList: write(QA_LIST, `${JSON.stringify({ seed: SEED, absEvery: QA_ABS_EVERY, list: qaList }, null, 1)}\n`),
};
const nTest = questions.filter(q => splitOf(q.question_id) === "test");
const freeze = {
	frozenAt: new Date().toISOString(),
	design: "v2 §4.1 + Delta 1 item 4",
	source: { path: SOURCE, bytes: srcBytes.length, sha256: sourceSha },
	seed: SEED,
	secretSha256: sha256(secret),
	orderSeedSha256: sha256(orderSeed),
	historyMode: "complete: every query carries history=complete and historyAsOf = last session date + 1 s; now = question date (Delta 2 item 7)",
	counts: {
		questions: questions.length,
		items: totalItems,
		dev: dev.size,
		test: nTest.length,
		testNonAbstention: nTest.filter(q => !isAbstention(q.question_id)).length,
		timeConsistent,
		qaList: qaList.length,
		headlineExcludedTest: questions.filter(q => exposures.get(q.question_id)?.level === "gold-scored" && splitOf(q.question_id) === "test").length,
		exposedGoldScored: [...exposures.values()].filter(e => e.level === "gold-scored").length,
		exposedTextOnly: [...exposures.values()].filter(e => e.level === "text-only").length,
	},
	sha256: { ...shas, haystacks: sha256(Object.entries(hayShas).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join("\n")) },
	haystackSha256: hayShas,
};
write(FREEZE, `${JSON.stringify(freeze, null, 1)}\n`);
console.log(JSON.stringify({ ...freeze, haystackSha256: undefined }, null, 1));
