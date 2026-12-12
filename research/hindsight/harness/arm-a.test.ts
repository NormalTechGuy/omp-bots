/**
 * Arm A's state (Delta 2 item 8): a restored snapshot reproduces exactly the
 * rows an uninterrupted ingest holds (a doc whose file date changed while its
 * text did not, as for R1's 73 doc keys), and settle fails closed on missing
 * vectors. Fictional data. Run: bun test research/hindsight/harness/arm-a.test.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Embedder } from "../../../src/core/types";
import { ensurePrivateDir, privatePath } from "../tools/paths";
import { ProductionArm } from "./arm-a";
import { type HistoryItem, itemVersion, type RecallQuery } from "./types";

const ROOT = ensurePrivateDir(privatePath("tmp", `1g-arm-tests-${crypto.randomUUID().slice(0, 8)}`));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** Deterministic bag-of-words vectors; `fail` makes every call unavailable. */
class Bow implements Embedder {
	readonly model = "bow-64";
	fail = false;
	async embed(texts: string[]): Promise<Float32Array[] | null> {
		if (this.fail) return null;
		return texts.map(t => {
			const v = new Float32Array(64);
			for (const m of t.toLowerCase().matchAll(/[a-z]+/g)) v[(m[0].charCodeAt(0) * 7 + m[0].length) % 64] = (v[(m[0].charCodeAt(0) * 7 + m[0].length) % 64] as number) + 1;
			return v;
		});
	}
	async close() {}
}

function doc(id: string, text: string, at: string): HistoryItem {
	const base = { id, project: "kestrel", kind: "doc" as const, availableAt: at, mentionedAt: at, order: [0, 0] as [number, number], canonicalKey: `${id}@${at}`, blockId: `doc-${at}`, title: "Runbook#Deploys", text };
	return { ...base, version: itemVersion(base), unit: { source: "doc", path: "docs/runbook.md", anchor: "Deploys", ts: at, project: "kestrel", embed: true } };
}

const q: RecallQuery = { queryId: "q", text: "deploy runbook kestrel", project: "kestrel", now: "2031-06-01T00:00:00Z", mode: "manual", budgetBytes: 12_000, limit: 12 };

describe("arm A state", () => {
	test("restore reproduces the latest row of an unchanged version (changed file date), as uninterrupted ingest does", async () => {
		const first = doc("d:kestrel/docs/runbook.md#Deploys", "Deploys go through the kestrel runbook checklist.", "2031-05-01T10:00:00Z");
		const second = doc("d:kestrel/docs/runbook.md#Deploys", "Deploys go through the kestrel runbook checklist.", "2031-05-03T10:00:00Z");
		expect(second.version).toBe(first.version);
		const emb = new Bow();
		const a = new ProductionArm({ id: "A", dir: path.join(ROOT, "uninterrupted"), embedder: emb, caps: { tool: 2000, custom: 6000 }, overfetch: true });
		await a.ingest([first], [], first.availableAt);
		await a.ingest([second], [], second.availableAt);
		expect((await a.settle()).ok).toBe(true);
		const want = await a.candidates(q, 0);
		expect(want.map(c => c.when)).toEqual(["2031-05-03T10:00:00Z"]);
		await a.snapshot("s1");
		await a.close();
		// A fresh process: a new arm on the same directory restores the snapshot.
		const b = new ProductionArm({ id: "A", dir: path.join(ROOT, "uninterrupted"), embedder: emb, caps: { tool: 2000, custom: 6000 }, overfetch: true });
		await b.restore("s1");
		expect(await b.candidates(q, 0)).toEqual(want);
		await b.close();
	});

	test("restore to a snapshot taken before the date change gives the old date", async () => {
		const first = doc("d:kestrel/docs/runbook.md#Deploys", "Deploys go through the kestrel runbook checklist.", "2031-05-01T10:00:00Z");
		const second = doc("d:kestrel/docs/runbook.md#Deploys", "Deploys go through the kestrel runbook checklist.", "2031-05-03T10:00:00Z");
		const emb = new Bow();
		const a = new ProductionArm({ id: "A", dir: path.join(ROOT, "early"), embedder: emb, caps: { tool: 2000, custom: 6000 }, overfetch: true });
		await a.ingest([first], [], first.availableAt);
		await a.snapshot("early");
		await a.ingest([second], [], second.availableAt);
		await a.restore("early");
		expect((await a.candidates(q, 0)).map(c => c.when)).toEqual(["2031-05-01T10:00:00Z"]);
		await a.close();
	});

	test("settle fails closed when embeddable units lack vectors", async () => {
		const emb = new Bow();
		emb.fail = true;
		const a = new ProductionArm({ id: "A", dir: path.join(ROOT, "novec"), embedder: emb, caps: { tool: 2000, custom: 6000 }, overfetch: true });
		const d = doc("d:kestrel/docs/runbook.md#Deploys", "Deploys go through the kestrel runbook checklist.", "2031-05-01T10:00:00Z");
		await a.ingest([d], [], d.availableAt);
		const s = await a.settle();
		expect(s.ok).toBe(false);
		expect(s.pending).toBe(1);
		await a.close();
	});
});
