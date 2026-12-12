/**
 * Reranker worker process (`brain.rerank`): loads hs-rerank-1 (OnnxReranker),
 * writes `{ready:true}`, then answers JSON lines on stdin (`{id, query, docs,
 * deadline?}` → `{id, scores}` or `{id, error}`), one request at a time.
 *
 * Bounded at every step: a request whose `deadline` (epoch ms) has passed
 * before its turn is answered with an error, not scored; at most MAX_QUEUED
 * requests wait; one scoring that takes longer than `--max-request-ms` ends
 * the process (exit 1); it exits after `--idle-ms` without a request, and at
 * once when stdin closes (its parent is gone), even mid-request.
 *
 *   bun src/brain/rerank-worker.ts --model-dir DIR [--threads 4] [--batch 4]
 *       [--max-tokens 512] [--idle-ms 600000] [--max-request-ms 30000] [--no-arena]
 *
 * Under omp, the extension runs it with omp's own executable (BUN_BE_BUN=1).
 */

import { OnnxReranker } from "./rerank";

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

const modelDir = arg("--model-dir");
if (!modelDir) {
	process.stderr.write("rerank-worker: --model-dir required\n");
	process.exit(2);
}
const idleMs = Number(arg("--idle-ms") ?? 600_000);
const maxRequestMs = Number(arg("--max-request-ms") ?? 30_000);
/** Requests waiting or being scored, at most. */
const MAX_QUEUED = 8;
const rr = new OnnxReranker({
	modelDir,
	threads: Number(arg("--threads") ?? 4),
	arena: !process.argv.includes("--no-arena"),
	batch: Number(arg("--batch") ?? 4),
	maxTokens: Number(arg("--max-tokens") ?? 512),
});
await rr.load();
process.stdout.write(`${JSON.stringify({ ready: true })}\n`);

// The idle clock runs only while no request is waiting or being scored.
let idle: Timer | undefined;
let waiting = 0;
const armIdle = (): void => {
	clearTimeout(idle);
	if (waiting === 0) idle = setTimeout(() => process.exit(0), idleMs);
};
armIdle();

let queue = Promise.resolve();
let buf = "";
const dec = new TextDecoder();
const reply = (msg: Record<string, unknown>): void => {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
};
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const req = JSON.parse(line) as { id: number; query: string; docs: string[]; deadline?: number };
		if (waiting >= MAX_QUEUED) {
			reply({ id: req.id, error: `reranker busy: ${waiting} requests waiting` });
			continue;
		}
		waiting++;
		clearTimeout(idle);
		queue = queue.then(async () => {
			if (req.deadline !== undefined && Date.now() > req.deadline) {
				reply({ id: req.id, error: "deadline passed before scoring" });
			} else {
				const watchdog = setTimeout(() => process.exit(1), maxRequestMs);
				try {
					reply({ id: req.id, scores: await rr.score(req.query, req.docs) });
				} catch (err) {
					reply({ id: req.id, error: err instanceof Error ? err.message : String(err) });
				}
				clearTimeout(watchdog);
			}
			waiting--;
			armIdle();
		});
	}
}
// stdin closed: the parent is gone or done; nothing waiting is wanted any more.
process.exit(0);
