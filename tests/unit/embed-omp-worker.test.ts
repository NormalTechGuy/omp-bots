import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { OmpWorkerEmbedder, QUERY_PREFIX, WORKER_ARG } from "../../src/embed/omp-worker";
import { removeTempDirs, tempDir } from "./brain-fixtures";

/**
 * A fake worker speaking omp's embedding protocol. Each vector describes its
 * input: [text length, 1 if it has the query prefix, size of its batch,
 * order in which its batch was embedded]. Like the real worker it embeds one
 * batch at a time, blocking its event loop ("slow": 10 ms per text).
 * FAKE_MODE: ok | slow | init-error | init-hang | die-on-embed | embed-error.
 */
const WORKER = `
const mode = process.env.FAKE_MODE ?? "ok";
const send = o => process.stdout.write(JSON.stringify(o) + "\\n");
let seq = 0;
const handle = msg => {
	if (msg.type === "init") {
		send({ type: "log", level: "debug", msg: "loading" });
		process.stdout.write("not json at all\\n");
		send({ type: "pong", id: "zzz" });
		if (mode === "init-error") send({ type: "error", id: msg.id, error: "model missing" });
		else if (mode !== "init-hang") send({ type: "ready", id: msg.id });
	} else if (msg.type === "embed") {
		if (mode === "die-on-embed") process.exit(3);
		if (mode === "embed-error") return send({ type: "error", id: msg.id, error: "bad input" });
		if (mode === "slow") Bun.sleepSync(10 * msg.texts.length);
		seq++;
		send({ type: "vectors", id: msg.id, vectors: msg.texts.map(t => [t.length, t.startsWith(${JSON.stringify(QUERY_PREFIX)}) ? 1 : 0, msg.texts.length, seq]) });
	}
};
let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
		handle(JSON.parse(buf.slice(0, nl)));
		buf = buf.slice(nl + 1);
	}
}
`;

const embedders: OmpWorkerEmbedder[] = [];
afterAll(removeTempDirs);
afterEach(async () => {
	for (const e of embedders.splice(0)) await e.close();
});

function fake(mode: string, opts: { idleMs?: number; initTimeoutMs?: number; now?: () => number } = {}) {
	const dir = tempDir("embed-worker");
	const script = path.join(dir, "worker.ts");
	fs.writeFileSync(script, WORKER);
	const spawns: { command: string; args: string[]; proc: ChildProcess }[] = [];
	const embedder = new OmpWorkerEmbedder({
		model: "fast-bge-base-en-v1.5",
		ompBin: "/opt/omp/bin/omp",
		...opts,
		spawn: (command, args) => {
			const proc = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, FAKE_MODE: mode } });
			spawns.push({ command, args, proc });
			return proc;
		},
	});
	embedders.push(embedder);
	return { embedder, spawns };
}

/** Resolves when the worker process has exited. */
async function exited(proc: ChildProcess | undefined): Promise<void> {
	if (!proc) throw new Error("no worker was started");
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	proc.once("exit", () => resolve());
	await promise;
}

describe("OmpWorkerEmbedder", () => {
	test("speaks the protocol: one worker, batches of 32, texts cut to 2000 characters, query prefix", async () => {
		const { embedder, spawns } = fake("ok");
		const texts = Array.from({ length: 70 }, (_, i) => `doc ${i}`);
		texts[3] = "y".repeat(5000);
		const vecs = await embedder.embed(texts, "document");
		expect(vecs?.length).toBe(70);
		expect(vecs?.every(v => v instanceof Float32Array)).toBe(true);
		expect(vecs?.map(v => v[2])).toEqual([...Array(32).fill(32), ...Array(32).fill(32), ...Array(6).fill(6)]);
		expect(vecs?.[3]?.[0]).toBe(2000);
		expect(vecs?.[0]?.[1]).toBe(0);
		const [q] = (await embedder.embed(["y".repeat(5000)], "query")) ?? [];
		expect(q?.[1]).toBe(1);
		expect(q?.[0]).toBe(QUERY_PREFIX.length + 2000);
		expect(spawns.map(s => [s.command, s.args])).toEqual([["/opt/omp/bin/omp", [WORKER_ARG]]]);
		expect(await embedder.embed([], "document")).toEqual([]);
	});

	test("a failed init returns null and no worker is started again for 10 minutes", async () => {
		let now = 1_000_000;
		const { embedder, spawns } = fake("init-error", { now: () => now });
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(await embedder.embed(["a"], "query")).toBeNull();
		expect(spawns.length).toBe(1);
		await exited(spawns[0]?.proc);
		now += 9 * 60_000;
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(spawns.length).toBe(1);
		now += 2 * 60_000;
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(spawns.length).toBe(2);
	});

	test("an init that never answers times out to null and backs off", async () => {
		const { embedder, spawns } = fake("init-hang", { initTimeoutMs: 100 });
		const t0 = performance.now();
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(performance.now() - t0).toBeLessThan(2000);
		await exited(spawns[0]?.proc);
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(spawns.length).toBe(1);
	});

	test("a worker that dies mid-request gives null and backs off; an error reply gives null without back-off", async () => {
		const dying = fake("die-on-embed");
		expect(await dying.embedder.embed(["a"], "document")).toBeNull();
		expect(await dying.embedder.embed(["a"], "document")).toBeNull();
		expect(dying.spawns.length).toBe(1);
		const erring = fake("embed-error");
		expect(await erring.embedder.embed(["a"], "document")).toBeNull();
		expect(await erring.embedder.embed(["b"], "document")).toBeNull();
		expect(erring.spawns.length).toBe(1);
		expect(erring.spawns[0]?.proc.exitCode).toBeNull();
	});

	test("during an active conversation documents go in batches of 8 and a query waits for at most the one batch in flight", async () => {
		const { embedder } = fake("slow");
		const warm = await embedder.embed(["warm-up"], "query");
		expect(warm?.[0]?.[3]).toBe(1);
		// The first document batch goes out at once; the query, asked while it is being embedded, comes next.
		const docs = embedder.embed(
			Array.from({ length: 40 }, (_, i) => `doc ${i}`),
			"document",
		);
		const q = await embedder.embed(["what changed today?"], "query");
		const d = await docs;
		expect(q?.[0]?.[3]).toBe(3);
		expect(d?.map(v => v[2])).toEqual(Array(40).fill(8));
		expect([...new Set(d?.map(v => v[3]))]).toEqual([2, 4, 5, 6, 7]);
	});

	test("the worker stops after the idle time and a later request starts a new one", async () => {
		const { embedder, spawns } = fake("ok", { idleMs: 50 });
		expect((await embedder.embed(["a"], "document"))?.length).toBe(1);
		await exited(spawns[0]?.proc);
		expect((await embedder.embed(["b"], "document"))?.length).toBe(1);
		expect(spawns.length).toBe(2);
	});

	test("close stops the worker and later calls return null", async () => {
		const { embedder, spawns } = fake("ok");
		await embedder.embed(["a"], "document");
		await embedder.close();
		await exited(spawns[0]?.proc);
		expect(await embedder.embed(["a"], "document")).toBeNull();
		expect(spawns.length).toBe(1);
	});
});
