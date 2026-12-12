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
 *     source text those files carry;
 *   - queries.jsonl and the split lists follow the private seeded order, not
 *     source order (Delta 2 item 3);
 *   - complete-history mode (Delta 2 item 7): every query carries
 *     history = complete and historyAsOf = last session + 1 s; every item is
 *     before it; all `has_answer` items are indexable (non-empty trimmed
 *     text) and have a vector in the D1 cache;
 *   - feasibility exposures (D-002) in the sidecar equal lme.exposures.ts.
 * Writes P/d1-lme/roundtrip.json; exits 1 on any failure.
 */

import { readdirSync, readFileSync } from "node:fs";
import {
	ABS_TYPES,
	armOrderKey,
	ORDER_SEED,
	sha256,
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
import { Database } from "bun:sqlite";
import { assertPrivate, writePrivate } from "../tools/paths";
import { CACHE_DB, modelInput } from "./lme.embed-cache";
import { feasibilityExposures } from "./lme.exposures";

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
const queryRows = readJsonl<D1Query>(`${ARM}/queries.jsonl`);
const queries = new Map(queryRows.map(q => [q.queryId, q]));
const orderSeed = readFileSync(assertPrivate(ORDER_SEED), "utf8").trim();
const exposures = feasibilityExposures(questions);
const cache = new Database(assertPrivate(CACHE_DB), { readonly: true });
const hasVector = cache.query<{ n: number }, [string]>("SELECT count(*) n FROM vectors WHERE key = ?");
let evidenceReachable = 0;
let futureEvidence = 0;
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
	// Complete-history mode: the availability cut is after the last session; evidence is indexable and embedded.
	const asOf = new Date(Math.max(...q.haystack_dates.map(d => Date.parse(isoOf(d)))) + 1000).toISOString();
	if (query?.history !== "complete" || query.historyAsOf !== asOf) fail(`${tok}: history mode fields`);
	if (got.some(it => it.availableAt >= asOf)) fail(`${tok}: item at or after historyAsOf`);
	for (const id of row.hasAnswerItems) {
		const it = byId.get(id);
		const text = it?.text.trim() ?? "";
		if (it && text && it.availableAt < asOf && it.unit.embed && (hasVector.get(sha256(modelInput(text, "document")))?.n ?? 0) === 1) evidenceReachable++;
		else fail(`${tok}: evidence ${id} not reachable`);
	}
	const fut = row.hasAnswerItems.filter(id => (byId.get(id)?.availableAt ?? "") >= (query?.now ?? ""));
	futureEvidence += fut.length;
	if (JSON.stringify(fut.sort()) !== JSON.stringify(row.futureEvidenceItems)) fail(`${tok}: futureEvidenceItems`);
	const exp = exposures.get(q.question_id)?.level ?? null;
	if (row.feasibilityExposure !== exp || row.headlineExcluded !== (exp === "gold-scored" && row.split === "test")) fail(`${tok}: exposure flags`);
	const future = q.haystack_dates.flatMap((d, i) => (isoOf(d) >= isoOf(q.question_date) ? [i] : []));
	if (JSON.stringify(future) !== JSON.stringify(row.futureSlots) || row.timeConsistent !== (future.length === 0))
		fail(`${tok}: time-consistency flag`);
}

// ---- arm-readable order (Delta 2 item 3) ----------------------------------------------------
const seeded = (toks: string[]): string[] => [...toks].sort((a, b) => armOrderKey(orderSeed, a).localeCompare(armOrderKey(orderSeed, b)));
const queryToks = queryRows.map(q => q.queryId);
const sourceToks = questions.map(q => qtokOf(secret, q.question_id));
if (JSON.stringify(queryToks) !== JSON.stringify(seeded(queryToks))) fail("queries.jsonl is not in the seeded order");
if (JSON.stringify(queryToks) === JSON.stringify(sourceToks)) fail("queries.jsonl is in source order");
// Longest run of one question type in file order (source order had runs of 70, 62, 30, 71, 133, 78, 56).
let longestTypeRun = 0;
for (let i = 0, run = 0; i < queryToks.length; i++) {
	run = i > 0 && byTok.get(queryToks[i] as string)?.type === byTok.get(queryToks[i - 1] as string)?.type ? run + 1 : 1;
	longestTypeRun = Math.max(longestTypeRun, run);
}
const absPositions = queryToks.flatMap((t, i) => (byTok.get(t)?.abstention ? [i] : []));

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
if (JSON.stringify(splits.dev) !== JSON.stringify(seeded(splits.dev)) || JSON.stringify(splits.test) !== JSON.stringify(seeded(splits.test)))
	fail("split lists are not in the seeded order");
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
	armOrder: { seeded: true, longestTypeRun, abstentionPositions: absPositions },
	completeHistory: { evidenceItems: hasAnswerChecked, evidenceReachable, futureEvidence },
	exposures: {
		goldScored: [...exposures.values()].filter(e => e.level === "gold-scored").length,
		textOnly: [...exposures.values()].filter(e => e.level === "text-only").length,
		headlineExcludedTest: sidecar.filter(r => r.headlineExcluded).length,
		goldScoredDev: sidecar.filter(r => r.feasibilityExposure === "gold-scored" && r.split === "dev").map(r => r.qtok),
	},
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
