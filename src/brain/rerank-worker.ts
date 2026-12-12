/**
 * Reranker worker process (Delta 1 option a): loads an ONNX cross-encoder
 * (`OnnxReranker`), answers JSON lines on stdin (`{id, query, docs}` →
 * `{id, scores}` or `{id, error}`, after one `{ready:true}`) and exits after
 * `--idle-ms` without a request, or when stdin closes.
 *
 *   bun src/brain/rerank-worker.ts --model-dir DIR [--threads 4] [--arena] [--batch 16]
 *       [--max-tokens 8192] [--idle-ms 600000] [--providers cpu]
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
	arena: process.argv.includes("--arena"),
	batch: Number(arg("--batch") ?? 16),
	maxTokens: Number(arg("--max-tokens") ?? 8192),
	providers: (arg("--providers") ?? "cpu").split(","),
});
await rr.load();
process.stdout.write(`${JSON.stringify({ ready: true })}\n`);

let idle: Timer | undefined;
const armIdle = (): void => {
	clearTimeout(idle);
	idle = setTimeout(() => process.exit(0), idleMs);
};
armIdle();

// Requests are answered one at a time, in order.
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
		clearTimeout(idle);
		queue = queue.then(async () => {
			try {
				const scores = await rr.score(req.query, req.docs);
				process.stdout.write(`${JSON.stringify({ id: req.id, scores })}\n`);
			} catch (err) {
				process.stdout.write(`${JSON.stringify({ id: req.id, error: err instanceof Error ? err.message : String(err) })}\n`);
			}
			armIdle();
		});
	}
}
await queue;
process.exit(0);
