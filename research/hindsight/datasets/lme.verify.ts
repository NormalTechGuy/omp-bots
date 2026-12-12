/**
 * D1 round trip and leak check (design v2 §4.1, package 1c acceptance).
 *
 *   bun research/hindsight/datasets/lme.verify.ts
 *
 * Re-reads the source file, the arm-readable files, the sidecar and the
 * secret, and checks independently of lme.freeze.ts:
 *   - every question token is HMAC(secret, qid)[:6], unique, with its file;
 *   - per question, items = supplied turns; each (slot, turn) item carries the
 *     turn's exact text, role, session date; file order = (date, slot, turn);
 *   - gold slots and every has_answer turn map to ingested items;
 *   - original question ids and per-slot session ids rebuild exactly from the
 *     sidecar;
 *   - splits (60 / 440, per-type and abstention quotas) and the QA list
 *     (quotas, abstention positions, largest-remainder prefix bound);
 *   - no original question id, session id, `_abs`, question type or gold
 *     field name occurs in arm-readable files beyond its occurrences in the
 *     source text those files carry.
 * Writes P/d1-lme/roundtrip.json; exits 1 on any failure.
 */

import { readdirSync, readFileSync } from "node:fs";
import {
	ABS_TYPES,
	ARM,
	type D1Item,
	type D1Query,
	DEV_ABS_PER_TYPE,
	DEV_PER_TYPE,
	isAbstention,
	isoOf,
	itemId,
	type LmeQuestion,
	projectOf,
	QA_ABS_EVERY,
	QA_LIST,
	QA_QUOTA,
	type QType,
	qtokOf,
	ROUNDTRIP,
	SECRET,
	SIDECAR,
	type SidecarRow,
	slotOrder,
	SOURCE,
	TYPES,
} from "./lme.common";
import { assertPrivate, writePrivate } from "../tools/paths";

const failures: string[] = [];
const fail = (msg: string): void => {
	if (failures.length < 200) failures.push(msg);
};
const readJsonl = <T>(path: string): T[] =>
	readFileSync(assertPrivate(path), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);

const questions = JSON.parse(readFileSync(assertPrivate(SOURCE), "utf8")) as LmeQuestion[];
const secret = readFileSync(assertPrivate(SECRET), "utf8").trim();
const sidecar = readJsonl<SidecarRow>(SIDECAR);
const byTok = new Map(sidecar.map(r => [r.qtok, r]));
const queries = new Map(readJsonl<D1Query>(`${ARM}/queries.jsonl`).map(q => [q.queryId, q]));
const splits = JSON.parse(readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8")) as { dev: string[]; test: string[] };
const qa = JSON.parse(readFileSync(assertPrivate(QA_LIST), "utf8")) as { list: string[] };
const hayFiles = readdirSync(assertPrivate(`${ARM}/haystacks`));

// ---- identity and round trip -------------------------------------------------------------
if (sidecar.length !== questions.length) fail(`sidecar rows ${sidecar.length} != ${questions.length}`);
if (hayFiles.length !== questions.length) fail(`haystack files ${hayFiles.length} != ${questions.length}`);
if (new Set(sidecar.map(r => r.qtok)).size !== sidecar.length) fail("duplicate qtok in sidecar");
let items = 0;
let turnsSupplied = 0;
let goldSlotsChecked = 0;
let hasAnswerChecked = 0;
let reconstructedExact = 0;
const armStrings: string[] = [];
const sourceStrings: string[] = [];
for (const q of questions) {
	const tok = qtokOf(secret, q.question_id);
	const row = byTok.get(tok);
	if (!row) {
		fail(`${q.question_id}: no sidecar row for its token`);
		continue;
	}
	// Rebuild original ids from the sidecar alone.
	if (
		row.questionId === q.question_id &&
		JSON.stringify(row.slotSessionIds) === JSON.stringify(q.haystack_session_ids) &&
		JSON.stringify(row.answerSessionIds) === JSON.stringify(q.answer_session_ids) &&
		JSON.stringify(row.slotDates) === JSON.stringify(q.haystack_dates) &&
		row.type === q.question_type &&
		row.abstention === isAbstention(q.question_id) &&
		row.answer === q.answer
	)
		reconstructedExact++;
	else fail(`${tok}: sidecar does not rebuild the original ids`);

	const query = queries.get(tok);
	if (!query || query.text !== q.question || query.now !== isoOf(q.question_date) || query.project !== projectOf(tok))
		fail(`${tok}: query mismatch`);
	sourceStrings.push(q.question);

	const lines = readFileSync(assertPrivate(`${ARM}/haystacks/${tok}.jsonl`), "utf8").split("\n").filter(Boolean);
	const got = lines.map(l => JSON.parse(l) as D1Item);
	armStrings.push(...lines);
	const supplied = q.haystack_sessions.reduce((s, x) => s + x.length, 0);
	turnsSupplied += supplied;
	items += got.length;
	if (got.length !== supplied) fail(`${tok}: ${got.length} items for ${supplied} turns`);
	const expectedOrder = slotOrder(q).flatMap(slot => (q.haystack_sessions[slot] ?? []).map((_, turn) => itemId(tok, slot, turn)));
	if (JSON.stringify(got.map(i => i.id)) !== JSON.stringify(expectedOrder)) fail(`${tok}: item order is not (date, slot, turn)`);
	const byId = new Map(got.map(i => [i.id, i]));
	q.haystack_sessions.forEach((sess, slot) => {
		const when = isoOf(q.haystack_dates[slot] as string);
		sess.forEach((t, turn) => {
			const it = byId.get(itemId(tok, slot, turn));
			sourceStrings.push(t.content);
			if (
				!it ||
				it.text !== t.content ||
				it.kind !== (t.role === "user" ? "owner" : "agent") ||
				it.title !== (t.role === "user" ? "Owner" : "Agent") ||
				it.availableAt !== when ||
				it.mentionedAt !== when ||
				it.order[0] !== slot ||
				it.order[1] !== turn ||
				it.project !== projectOf(tok) ||
				it.unit?.source !== "session" ||
				it.unit.path !== `sessions/${tok}/s${String(slot).padStart(3, "0")}.jsonl`
			)
				fail(`${tok}: item s${slot}/t${turn} does not match its turn`);
			if (t.has_answer === true) {
				hasAnswerChecked++;
				if (!it || !row.hasAnswerItems.includes(it.id)) fail(`${tok}: has_answer turn s${slot}/t${turn} not mapped`);
			}
		});
	});
	const hasAnswerCount = q.haystack_sessions.flat().filter(t => t.has_answer === true).length;
	if (row.hasAnswerItems.length !== hasAnswerCount) fail(`${tok}: hasAnswerItems ${row.hasAnswerItems.length} != ${hasAnswerCount}`);
	for (const sid of q.answer_session_ids) {
		const slots = q.haystack_session_ids.flatMap((s, i) => (s === sid ? [i] : []));
		if (slots.length === 0 && !isAbstention(q.question_id)) fail(`${tok}: gold session not in the haystack`);
		for (const s of slots) {
			goldSlotsChecked++;
			if (!row.goldSlots.includes(s) || !byId.has(itemId(tok, s, 0))) fail(`${tok}: gold slot ${s} not mapped`);
		}
	}
	const future = q.haystack_dates.flatMap((d, i) => (isoOf(d) >= isoOf(q.question_date) ? [i] : []));
	if (JSON.stringify(future) !== JSON.stringify(row.futureSlots) || row.timeConsistent !== (future.length === 0))
		fail(`${tok}: time-consistency flag`);
}

// ---- splits --------------------------------------------------------------------------------
const typeOf = new Map(sidecar.map(r => [r.qtok, r]));
const splitCounts: Record<string, { dev: number; devAbs: number; test: number; testAbs: number }> = {};
for (const t of TYPES) splitCounts[t] = { dev: 0, devAbs: 0, test: 0, testAbs: 0 };
for (const [name, list] of [
	["dev", splits.dev],
	["test", splits.test],
] as const) {
	for (const tok of list) {
		const r = typeOf.get(tok);
		if (!r || r.split !== name) {
			fail(`split ${name}: ${tok} disagrees with sidecar`);
			continue;
		}
		const c = splitCounts[r.type] as { dev: number; devAbs: number; test: number; testAbs: number };
		c[name]++;
		if (r.abstention) c[name === "dev" ? "devAbs" : "testAbs"]++;
	}
}
if (splits.dev.length !== 60 || splits.test.length !== 440) fail(`split sizes ${splits.dev.length}/${splits.test.length}`);
if (new Set([...splits.dev, ...splits.test]).size !== 500) fail("splits overlap or miss questions");
for (const t of TYPES) {
	const c = splitCounts[t] as { dev: number; devAbs: number };
	if (c.dev !== DEV_PER_TYPE || c.devAbs !== (ABS_TYPES.includes(t) ? DEV_ABS_PER_TYPE : 0)) fail(`dev quota ${t}: ${c.dev}/${c.devAbs}`);
}
const testNonAbs = splits.test.filter(t => !typeOf.get(t)?.abstention).length;
if (testNonAbs !== 418) fail(`test non-abstention ${testNonAbs} != 418`);

// ---- QA list -------------------------------------------------------------------------------
const list = qa.list;
const nOrd = TYPES.reduce((s, t) => s + QA_QUOTA[t], 0);
if (list.length !== 150 || new Set(list).size !== 150) fail(`QA list size ${list.length}`);
const ordSeq: QType[] = [];
let maxPrefixDev = 0;
list.forEach((tok, i) => {
	const r = typeOf.get(tok);
	if (!r || r.split !== "test") fail(`QA ${tok} not a test question`);
	const absSlot = (i + 1) % QA_ABS_EVERY === 0;
	if (r && r.abstention !== absSlot) fail(`QA position ${i + 1}: abstention ${r.abstention}`);
	if (r && !r.abstention) ordSeq.push(r.type);
});
const cnt = Object.fromEntries(TYPES.map(t => [t, 0])) as Record<QType, number>;
ordSeq.forEach((t, i) => {
	cnt[t]++;
	for (const u of TYPES) maxPrefixDev = Math.max(maxPrefixDev, Math.abs(cnt[u] - (QA_QUOTA[u] * (i + 1)) / nOrd));
});
for (const t of TYPES) if (cnt[t] !== QA_QUOTA[t]) fail(`QA quota ${t}: ${cnt[t]} != ${QA_QUOTA[t]}`);
const spp = splits.test.filter(t => typeOf.get(t)?.type === "single-session-preference").length;
if (spp !== QA_QUOTA["single-session-preference"]) fail(`single-session-preference test ${spp} != its quota`);
if (maxPrefixDev > 1) fail(`QA prefix deviation ${maxPrefixDev} > 1`);

// ---- leak check over arm-readable files ---------------------------------------------------
// Needles: original question ids, session ids, question types, gold field names, `_abs`.
const needles = new Set<string>();
for (const q of questions) {
	needles.add(q.question_id);
	for (const s of q.haystack_session_ids) needles.add(s);
}
const words = [...TYPES, "has_answer", "answer_session_ids", "question_id", "question_type", "haystack_session_ids"];
const armText = [readFileSync(assertPrivate(`${ARM}/queries.jsonl`), "utf8"), readFileSync(assertPrivate(`${ARM}/splits.json`), "utf8"), ...armStrings].join("\n");
// Decode JSON escapes once so the tokens are those of the strings the files carry.
const decoded = armText.replace(/\\[nrt"\\/]/g, " ");
const srcText = sourceStrings.join("\n");
const tokenCounts = (text: string): Map<string, number> => {
	const m = new Map<string, number>();
	for (const tok of text.match(/[A-Za-z0-9_]+/g) ?? []) if (needles.has(tok)) m.set(tok, (m.get(tok) ?? 0) + 1);
	return m;
};
const occ = (text: string, w: string): number => text.split(w).length - 1;
const armIds = tokenCounts(decoded);
const srcIds = tokenCounts(srcText);
const leaks: { needle: string; arm: number; source: number }[] = [];
for (const [needle, n] of armIds) if (n > (srcIds.get(needle) ?? 0)) leaks.push({ needle, arm: n, source: srcIds.get(needle) ?? 0 });
for (const w of ["_abs", ...words]) {
	const a = occ(decoded, w);
	const s = occ(srcText, w);
	if (a > s) leaks.push({ needle: w, arm: a, source: s });
}
if (leaks.length) fail(`leaks: ${JSON.stringify(leaks.slice(0, 20))}`);
const inSourceText = [...armIds].map(([needle, n]) => ({ needle, n }));

const report = {
	checkedAt: new Date().toISOString(),
	ok: failures.length === 0,
	questions: questions.length,
	turnsSupplied,
	items,
	reconstructedExact,
	goldSlotsChecked,
	hasAnswerChecked,
	splits: { dev: splits.dev.length, test: splits.test.length, testNonAbstention: testNonAbs, perType: splitCounts },
	qaList: { size: list.length, maxPrefixDeviation: Number(maxPrefixDev.toFixed(4)), perType: cnt },
	leakCheck: {
		needles: needles.size + words.length + 1,
		leaks,
		/** Ids that occur only because the source text itself contains them (not leaks). */
		occurringInSourceText: inSourceText,
		absInArm: occ(decoded, "_abs"),
		absInSourceText: occ(srcText, "_abs"),
	},
	failures,
};
writePrivate(ROUNDTRIP, `${JSON.stringify(report, null, 1)}\n`);
console.log(JSON.stringify({ ...report, failures: failures.slice(0, 20) }, null, 1));
process.exit(failures.length === 0 ? 0 : 1);
