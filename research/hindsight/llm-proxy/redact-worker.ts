/**
 * Redaction worker for the research shim (Delta 2 item 5): the shim's only route to `tools/redact.ts`, so Python
 * and TypeScript share one redaction implementation and one deny list (`P/privacy/deny.txt`).
 *
 * Protocol (JSON lines): first line `{"ready": true, "deny": <entries>, "version": <sha256>}`, where `version`
 * hashes the deny list and redact.ts (part of the cache identity of private calls). Then per request
 * `{"id", "texts": [...]}` → `{"id", "texts": [...], "counts": {rule: n}, "residual": n}`, where `residual` counts
 * non-host deny-list entries still present after redaction (host names are replaced; other literals are not).
 * A missing, empty or invalid deny list exits non-zero before `ready`: the shim then refuses private calls.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { privatePath } from "../tools/paths.ts";
import { denyHits, loadDenyList, redact } from "../tools/redact.ts";

const denyFile = privatePath("privacy", "deny.txt");
const deny = loadDenyList(denyFile);
const nonHost = deny.filter((d) => !d.host);
const version = createHash("sha256")
	.update(fs.readFileSync(denyFile))
	.update(fs.readFileSync(path.join(import.meta.dir, "..", "tools", "redact.ts")))
	.digest("hex");
process.stdout.write(`${JSON.stringify({ ready: true, deny: deny.length, version })}\n`);

for await (const line of createInterface({ input: process.stdin })) {
	if (!line.trim()) continue;
	const req = JSON.parse(line) as { id: number; texts: string[] };
	const counts: Record<string, number> = {};
	let residual = 0;
	const texts = req.texts.map((t) => {
		const r = redact(t, deny);
		for (const [k, n] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + n;
		residual += denyHits(r.text, nonHost).length;
		return r.text;
	});
	process.stdout.write(`${JSON.stringify({ id: req.id, texts, counts, residual })}\n`);
}
