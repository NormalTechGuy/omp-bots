/**
 * Package 1b acceptance: the sampler sees a child process's PSS inside a unit in hsr.slice.
 * Starts a transient user unit (bash → python child holding 300 MiB), samples, stops the unit.
 * Run: bun test research/hindsight/harness/sample.test.ts  (needs systemd --user and hsr.slice installed)
 */
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sampleOnce, startSampler, userCgroupDir } from "./sample.ts";

// paths.ts reads HSR_PRIVATE_ROOT at call time, so setting it here covers every write below
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hsr-sample-test-"));
process.env.HSR_PRIVATE_ROOT = root;

const unit = `hsr-sampletest-${process.pid}`;
const MiB = 300;

afterAll(() => {
	Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.service`]);
	fs.rmSync(root, { recursive: true, force: true });
});

test("sampler sees a child process's PSS in hsr.slice", async () => {
	const start = Bun.spawnSync([
		"systemd-run", "--user", "--slice=hsr.slice", `--unit=${unit}`, "-p", "UMask=0077", "-p", "Nice=10",
		"bash", "-c", `python3 -c "b = b'\\x01' * (${MiB} * 2**20); import time; time.sleep(60)" & wait`,
	]);
	expect(start.exitCode).toBe(0);
	const unitDir = userCgroupDir(`${unit}.service`);
	let child: { pid: number; ppid: number; comm: string; pssKb: number } | undefined;
	// integration test against a real systemd unit: poll until the child has touched its memory
	for (let i = 0; i < 50 && !(child && child.pssKb > MiB * 1024 * 0.95); i++) {
		await Bun.sleep(200);
		const s = sampleOnce(unitDir);
		const bash = s.procs.find((p) => p.comm === "bash");
		child = s.procs.find((p) => p.comm.startsWith("python") && bash && p.ppid === bash.pid);
	}
	expect(child).toBeDefined();
	expect(child!.pssKb).toBeGreaterThan(MiB * 1024 * 0.95);

	// whole-slice sampler: the child appears under its unit, slice cgroup counters are read, summary written
	const out = path.join(root, "run", "resources.jsonl");
	const sampler = startSampler({ out, slice: "hsr.slice", intervalMs: 300 });
	await Bun.sleep(1000); // the sampler's own real interval timer is what is under test

	const sum = await sampler.stop();
	const last = sampler.samples[sampler.samples.length - 1]!;
	const seen = last.procs.find((p) => p.pid === child!.pid);
	expect(seen?.unit).toBe(`${unit}.service`);
	expect(sum.peakPssKb).toBeGreaterThanOrEqual(seen!.pssKb);
	expect(last.memoryCurrent).toBeGreaterThan(MiB * 2 ** 20 * 0.95);
	expect(sum.memoryPeak).toBeGreaterThanOrEqual(last.memoryCurrent);
	const lines = fs.readFileSync(out, "utf8").trim().split("\n");
	expect(JSON.parse(lines[lines.length - 1]!).type).toBe("summary");
	expect(fs.statSync(out).mode & 0o777).toBe(0o600);
	console.error(`child ${child!.comm} pid ${child!.pid} PSS ${(child!.pssKb / 1024).toFixed(1)} MiB; slice memory.current ${(last.memoryCurrent / 2 ** 20).toFixed(0)} MiB; samples ${sum.samples}`);
}, 30_000);
