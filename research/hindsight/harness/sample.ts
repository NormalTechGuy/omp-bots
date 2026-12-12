/**
 * Resource sampler (design v2 §5.6, §9.8).
 *
 * Every `intervalMs` (default 2 s) while a measured job runs, one JSON line with:
 *  - PSS / RSS / swap-PSS of every process in the cgroup subtree (default `hsr.slice`), from
 *    `/proc/<pid>/smaps_rollup`, with its comm, ppid and leaf cgroup (unit name); command lines are not
 *    recorded (they may hold private paths);
 *  - the slice's cgroup `memory.current`, `memory.peak`, `memory.swap.current`, `cpu.stat` and
 *    `pids.current`, read directly from /sys/fs/cgroup;
 *  - `nvidia-smi --query-gpu` (memory used/total, utilisation) and the GPU memory of compute processes that
 *    belong to the subtree;
 *  - disk usage (`du -sb`) of the given run directories.
 * On stop (SIGTERM/SIGINT for the CLI, `stop()` for the library) it takes a final sample, then writes one
 * `summary` line (peaks and CPU seconds over the window). Units are stopped only after that final sample.
 *
 * CLI: bun research/hindsight/harness/sample.ts --out <P path .jsonl> [--slice hsr.slice | --cgroup /sys/fs/cgroup/...]
 *        [--interval-ms 2000] [--dirs a,b] [--duration-s N]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { appendPrivate, assertPrivate } from "../tools/paths.ts";

export interface ProcSample {
	pid: number;
	ppid: number;
	comm: string;
	unit: string;
	pssKb: number;
	rssKb: number;
	swapPssKb: number;
}

export interface Sample {
	type: "sample";
	ts: string;
	t: number;
	cgroup: string;
	procs: ProcSample[];
	pssKb: number;
	rssKb: number;
	memoryCurrent: number;
	memoryPeak: number;
	swapCurrent: number;
	cpuUsageUsec: number;
	cpuUserUsec: number;
	cpuSystemUsec: number;
	pids: number;
	gpu: { memUsedMiB: number; memTotalMiB: number; utilPct: number }[] | null;
	gpuProcMiB: number;
	diskBytes: Record<string, number>;
}

export interface Summary {
	type: "summary";
	cgroup: string;
	samples: number;
	start: string;
	end: string;
	seconds: number;
	peakPssKb: number;
	/** Peak summed PSS per leaf cgroup (unit): separates this job from other units sharing the slice. */
	peakPssKbByUnit: Record<string, number>;
	peakRssKb: number;
	peakMemoryCurrent: number;
	/** cgroup `memory.peak` at the end: the cgroup's lifetime peak, not only this window's. */
	memoryPeak: number;
	cpuSeconds: number;
	peakGpuProcMiB: number;
	peakGpuMemUsedMiB: number | null;
	peakProcs: number;
	diskBytesEnd: Record<string, number>;
}

export interface SamplerOptions {
	out: string;
	slice?: string;
	cgroup?: string;
	intervalMs?: number;
	dirs?: string[];
}

/** Absolute cgroup directory of a user slice (or of any user unit) via systemd. */
export function userCgroupDir(unit: string): string {
	const r = Bun.spawnSync(["systemctl", "--user", "show", unit, "-p", "ControlGroup", "--value"]);
	const rel = r.stdout.toString().trim();
	if (!rel) throw new Error(`no ControlGroup for ${unit} (is it started?)`);
	return path.join("/sys/fs/cgroup", rel);
}

function readInt(file: string): number {
	try {
		return Number(fs.readFileSync(file, "utf8").trim()) || 0;
	} catch {
		return 0;
	}
}

function keyed(file: string): Record<string, number> {
	const out: Record<string, number> = {};
	try {
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			const [k, v] = line.trim().split(/\s+/);
			if (k && v) out[k] = Number(v);
		}
	} catch {
		/* cgroup file absent: leave empty */
	}
	return out;
}

/** Every pid in the cgroup subtree with its leaf cgroup name. */
function subtreePids(dir: string): { pid: number; unit: string }[] {
	const out: { pid: number; unit: string }[] = [];
	const walk = (d: string) => {
		let procs = "";
		try {
			procs = fs.readFileSync(path.join(d, "cgroup.procs"), "utf8");
		} catch {
			return; // cgroup removed while walking
		}
		for (const p of procs.split("\n")) if (p) out.push({ pid: Number(p), unit: path.basename(d) });
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) if (e.isDirectory()) walk(path.join(d, e.name));
	};
	walk(dir);
	return out;
}

function procSample(pid: number, unit: string): ProcSample | null {
	try {
		const roll = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
		const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(roll)?.[1] ?? 0);
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		const comm = stat.slice(stat.indexOf("(") + 1, close);
		const ppid = Number(stat.slice(close + 2).split(" ")[1]);
		return { pid, ppid, comm, unit, pssKb: kb("Pss"), rssKb: kb("Rss"), swapPssKb: kb("SwapPss") };
	} catch {
		return null; // exited between listing and reading, or a kernel thread without smaps
	}
}

function nvidia(pids: Set<number>): { gpu: Sample["gpu"]; procMiB: number } {
	const q = Bun.spawnSync(["nvidia-smi", "--query-gpu=memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"]);
	if (q.exitCode !== 0) return { gpu: null, procMiB: 0 };
	const gpu = q.stdout
		.toString()
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [u, t, p] = l.split(",").map((x) => Number(x.trim()));
			return { memUsedMiB: u ?? 0, memTotalMiB: t ?? 0, utilPct: p ?? 0 };
		});
	let procMiB = 0;
	const a = Bun.spawnSync(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]);
	for (const l of a.stdout.toString().trim().split("\n")) {
		const [pid, mib] = l.split(",").map((x) => Number(x.trim()));
		if (pid !== undefined && pids.has(pid)) procMiB += mib ?? 0;
	}
	return { gpu, procMiB };
}

/** One sample of the cgroup subtree `dir`. */
export function sampleOnce(dir: string, dirs: string[] = []): Sample {
	const procs = subtreePids(dir)
		.map(({ pid, unit }) => procSample(pid, unit))
		.filter((p): p is ProcSample => p !== null);
	const cpu = keyed(path.join(dir, "cpu.stat"));
	const g = nvidia(new Set(procs.map((p) => p.pid)));
	const now = new Date();
	return {
		type: "sample",
		ts: now.toISOString(),
		t: now.getTime(),
		cgroup: dir,
		procs,
		pssKb: procs.reduce((s, p) => s + p.pssKb, 0),
		rssKb: procs.reduce((s, p) => s + p.rssKb, 0),
		memoryCurrent: readInt(path.join(dir, "memory.current")),
		memoryPeak: readInt(path.join(dir, "memory.peak")),
		swapCurrent: readInt(path.join(dir, "memory.swap.current")),
		cpuUsageUsec: cpu.usage_usec ?? 0,
		cpuUserUsec: cpu.user_usec ?? 0,
		cpuSystemUsec: cpu.system_usec ?? 0,
		pids: readInt(path.join(dir, "pids.current")),
		gpu: g.gpu,
		gpuProcMiB: g.procMiB,
		diskBytes: Object.fromEntries(dirs.map((d) => [d, Number(Bun.spawnSync(["du", "-sb", d]).stdout.toString().split(/\s/)[0]) || 0])),
	};
}

export function summarise(samples: Sample[]): Summary {
	const first = samples[0];
	const last = samples[samples.length - 1];
	if (!first || !last) throw new Error("no samples");
	const max = (f: (s: Sample) => number) => Math.max(...samples.map(f));
	const byUnit: Record<string, number> = {};
	for (const s of samples) {
		const sums: Record<string, number> = {};
		for (const p of s.procs) sums[p.unit] = (sums[p.unit] ?? 0) + p.pssKb;
		for (const [u, kb] of Object.entries(sums)) byUnit[u] = Math.max(byUnit[u] ?? 0, kb);
	}
	const gpuMax = samples.some((s) => s.gpu) ? max((s) => Math.max(0, ...(s.gpu ?? []).map((g) => g.memUsedMiB))) : null;
	return {
		type: "summary",
		cgroup: first.cgroup,
		samples: samples.length,
		start: first.ts,
		end: last.ts,
		seconds: (last.t - first.t) / 1000,
		peakPssKb: max((s) => s.pssKb),
		peakPssKbByUnit: byUnit,
		peakRssKb: max((s) => s.rssKb),
		peakMemoryCurrent: max((s) => s.memoryCurrent),
		memoryPeak: last.memoryPeak,
		cpuSeconds: (last.cpuUsageUsec - first.cpuUsageUsec) / 1e6,
		peakGpuProcMiB: max((s) => s.gpuProcMiB),
		peakGpuMemUsedMiB: gpuMax,
		peakProcs: max((s) => s.procs.length),
		diskBytesEnd: last.diskBytes,
	};
}

/** Starts sampling immediately; `stop()` takes the final sample and appends the summary line. */
export function startSampler(opts: SamplerOptions): { stop(): Promise<Summary>; samples: Sample[] } {
	const out = assertPrivate(opts.out);
	const dir = opts.cgroup ?? userCgroupDir(opts.slice ?? "hsr.slice");
	const dirs = (opts.dirs ?? []).map((d) => assertPrivate(d));
	const samples: Sample[] = [];
	const take = () => {
		const s = sampleOnce(dir, dirs);
		samples.push(s);
		appendPrivate(out, `${JSON.stringify(s)}\n`);
	};
	take();
	const timer = setInterval(take, opts.intervalMs ?? 2000);
	let stopped: Summary | null = null;
	return {
		samples,
		async stop() {
			if (stopped) return stopped;
			clearInterval(timer);
			take();
			stopped = summarise(samples);
			appendPrivate(out, `${JSON.stringify(stopped)}\n`);
			return stopped;
		},
	};
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const opt = (name: string) => {
		const i = args.indexOf(`--${name}`);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const out = opt("out");
	if (!out) throw new Error("--out <private .jsonl path> is required");
	const s = startSampler({
		out,
		slice: opt("slice"),
		cgroup: opt("cgroup"),
		intervalMs: Number(opt("interval-ms") ?? 2000),
		dirs: opt("dirs")?.split(",").filter(Boolean),
	});
	const finish = async () => {
		const sum = await s.stop();
		console.error(`HSR SAMPLER summary ${JSON.stringify(sum)}`);
		process.exit(0);
	};
	process.on("SIGTERM", finish);
	process.on("SIGINT", finish);
	const dur = Number(opt("duration-s") ?? 0);
	if (dur > 0) setTimeout(finish, dur * 1000);
}
