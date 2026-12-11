#!/usr/bin/env bun
/**
 * Replay an omp session journal through the prompt-cache simulator and print
 * baseline (omp as is) against the context engine, and, for a session that ran
 * with omp-bots and took cuts, what was really sent ("recorded") against the
 * provider's usage. For a recorded session pass the settings it ran with.
 * Local tool: point it at a session file on your machine; real sessions never
 * belong in the repository.
 *
 * Usage:
 *   bun scripts/replay-session.ts <session.jsonl> [--batch 30000] [--keep 2] [--tail 24000] [--ttl 60]
 *     [--min-mask 400] [--arg-max 600] [--read 0.2] [--write 8]
 */
import * as fs from "node:fs";
import { formatReplay, parseSessionJsonl, replaySession } from "../src/context/replay";
import { type ContextSettings, DEFAULT_CONTEXT } from "../src/core/types";

const USAGE =
	"usage: bun scripts/replay-session.ts <session.jsonl> [--batch tokens] [--keep turns] [--tail tokens] [--ttl minutes] [--min-mask chars] [--arg-max chars] [--read $/M] [--write $/M]";

const FLAGS = {
	"--batch": "batchTokens",
	"--keep": "keepTurns",
	"--tail": "keepTailTokens",
	"--ttl": "cacheTtlMinutes",
	"--min-mask": "minMaskChars",
	"--arg-max": "argMaxChars",
	"--read": "readPerM",
	"--write": "writePerM",
} as const;

function fail(message: string): never {
	process.stderr.write(`${message}\n${USAGE}\n`);
	process.exit(2);
}

const settings: ContextSettings = { ...DEFAULT_CONTEXT };
const prices: { readPerM?: number; writePerM?: number } = {};
let file: string | undefined;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i] as string;
	if (arg === "-h" || arg === "--help") {
		process.stdout.write(`${USAGE}\n`);
		process.exit(0);
	}
	if (!(arg in FLAGS)) {
		if (arg.startsWith("--") || file) fail(`unexpected argument: ${arg}`);
		file = arg;
		continue;
	}
	const key = FLAGS[arg as keyof typeof FLAGS];
	const value = Number(argv[++i]);
	if (!Number.isFinite(value) || value < 0) fail(`${arg} needs a non-negative number`);
	if (key === "readPerM" || key === "writePerM") prices[key] = value;
	else settings[key] = value;
}
if (!file) fail("no session file given");

let text: string;
try {
	text = fs.readFileSync(file, "utf8");
} catch (err) {
	fail(`cannot read ${file}: ${(err as Error).message}`);
}
const { entries, malformed } = parseSessionJsonl(text);
const report = replaySession(entries, { settings, prices });
if (report.requests === 0) fail(`${file}: no provider requests with usage found`);
const notes = [
	`settings: keep ${settings.keepTurns} turns, tail ${settings.keepTailTokens} tokens, batch ${settings.batchTokens} tokens, ttl ${settings.cacheTtlMinutes} min, min mask ${settings.minMaskChars} chars, arg max ${settings.argMaxChars} chars`,
	malformed > 0 ? `skipped ${malformed} malformed line(s)` : "",
].filter(Boolean);
process.stdout.write(`${notes.join("\n")}\n${formatReplay(report)}\n`);
