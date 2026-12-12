/**
 * Reranker worker process (`brain.rerank`): loads hs-rerank-1 (OnnxReranker),
 * writes `{ready:true}`, then answers JSON lines on stdin (`{id, query, docs}`
 * → `{id, scores}` or `{id, error}`), one request at a time. It exits after
 * `--idle-ms` without a request, or when stdin closes (its parent is gone).
 *
 *   bun src/brain/rerank-worker.ts --model-dir DIR [--threads 4] [--batch 4]
 *       [--max-tokens 512] [--idle-ms 600000] [--no-arena]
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
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const req = JSON.parse(line) as { id: number; query: string; docs: string[] };
		waiting++;
		clearTimeout(idle);
		queue = queue.then(async () => {
			try {
				const scores = await rr.score(req.query, req.docs);
				process.stdout.write(`${JSON.stringify({ id: req.id, scores })}\n`);
			} catch (err) {
				process.stdout.write(`${JSON.stringify({ id: req.id, error: err instanceof Error ? err.message : String(err) })}\n`);
			}
			waiting--;
			armIdle();
		});
	}
}
await queue;
process.exit(0);
