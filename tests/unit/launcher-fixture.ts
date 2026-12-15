import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const REPO = path.resolve(import.meta.dir, "../..");
export const LAUNCHER = path.join(REPO, "bin", "omp-bots");

/**
 * A fake `omp` for the launcher and installer: every call writes its argv
 * (NUL-separated) and the omp-bots environment it saw to FAKE_OMP_DIR.
 * `session lease` reports the session as held when FAKE_OMP_HELD is set;
 * a main run sleeps (keeping the launcher's lock) when FAKE_OMP_SLEEP is set.
 */
const FAKE_OMP = `#!/usr/bin/env bash
n=$(date +%s%N)-$$
printf '%s\\0' "$@" > "$FAKE_OMP_DIR/call-$n.args"
printf '%s\\0' "OMP_BOTS_AGENT=\${OMP_BOTS_AGENT:-}" "OMP_BOTS_AGENT_NAME=\${OMP_BOTS_AGENT_NAME:-}" \\
	"OMP_BOTS_PROJECT=\${OMP_BOTS_PROJECT:-}" "OMP_BOTS_POINTER=\${OMP_BOTS_POINTER:-}" \\
	"OMP_BOTS_CONFIG=\${OMP_BOTS_CONFIG:-}" "GLAB_CONFIG_DIR=\${GLAB_CONFIG_DIR:-}" > "$FAKE_OMP_DIR/call-$n.env"
case "\${1:-}" in
--version) echo "omp 0.0.0-fake"; exit 0 ;;
session)
	if [ -n "\${FAKE_OMP_HELD:-}" ]; then printf '{"held":["%s"]}\\n' "\${@: -1}"; else echo '{"held":[]}'; fi
	exit 0 ;;
esac
if [ -n "\${FAKE_OMP_SLEEP:-}" ]; then echo $$ > "$FAKE_OMP_DIR/pid"; echo ready; exec sleep "$FAKE_OMP_SLEEP"; fi
exit 0
`;

export interface OmpCall {
	argv: string[];
	env: Record<string, string>;
}

export interface Fixture {
	root: string;
	home: string;
	share: string;
	calls: string;
	config: string;
	state: string;
	library: string;
	projects: { alpha: string; beta: string };
	env(extra?: Record<string, string>): Record<string, string>;
	/** Calls the fake omp received, oldest first. */
	ompCalls(): OmpCall[];
	/** The calls that started an agent (not `session lease` or `--version`). */
	agentRuns(): OmpCall[];
	cleanup(): void;
}

function splitNul(text: string): string[] {
	const parts = text.split("\0");
	parts.pop();
	return parts;
}

export function makeFixture(opts: { name?: string; template?: string; soul?: string; withConfig?: boolean } = {}): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-launcher-"));
	const home = path.join(root, "home");
	const bin = path.join(root, "bin");
	const share = path.join(root, "share");
	const calls = path.join(root, "calls");
	const library = path.join(root, "library");
	const projects = { alpha: path.join(root, "proj-alpha"), beta: path.join(root, "proj-beta") };
	for (const d of [home, bin, calls, projects.alpha, projects.beta]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(bin, "omp"), FAKE_OMP, { mode: 0o755 });

	const config = path.join(home, ".config", "omp-bots", "config.json");
	if (opts.withConfig !== false) {
		fs.mkdirSync(path.dirname(config), { recursive: true });
		fs.writeFileSync(
			config,
			JSON.stringify({
				version: 1,
				library,
				defaultAgent: "pm",
				agents: {
					pm: {
						name: opts.name ?? "PM",
						profile: "pm-test",
						model: "acme/model-1",
						thinking: "high",
						defaultProject: "alpha",
						projects: { alpha: { path: projects.alpha }, beta: { path: projects.beta } },
						env: { GLAB_CONFIG_DIR: "~/glab" },
					},
				},
			}),
		);
	}
	if (opts.template !== undefined) {
		fs.mkdirSync(path.join(share, "agents", "pm"), { recursive: true });
		fs.writeFileSync(path.join(share, "agents", "pm", "APPEND_SYSTEM.md.tpl"), opts.template);
	}
	if (opts.soul !== undefined) {
		fs.mkdirSync(path.join(share, "agents", "pm"), { recursive: true });
		fs.writeFileSync(path.join(share, "agents", "pm", "SOUL.md"), opts.soul);
	}

	const ompCalls = (): OmpCall[] =>
		fs
			.readdirSync(calls)
			.filter(f => f.endsWith(".args"))
			.sort()
			.map(f => {
				const base = path.join(calls, f.slice(0, -".args".length));
				const env = Object.fromEntries(
					splitNul(fs.readFileSync(`${base}.env`, "utf8")).map(kv => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
				);
				return { argv: splitNul(fs.readFileSync(`${base}.args`, "utf8")), env };
			});

	return {
		root,
		home,
		share,
		calls,
		config,
		state: path.join(home, ".local", "state", "omp-bots"),
		library,
		projects,
		env: (extra = {}) => ({
			HOME: home,
			PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			LANG: "C.UTF-8",
			FAKE_OMP_DIR: calls,
			OMP_BOTS_SHARE: share,
			...extra,
		}),
		ompCalls,
		agentRuns: () => ompCalls().filter(c => c.argv[0] === "--profile"),
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}

export function launcher(fx: Fixture, args: string[], extraEnv: Record<string, string> = {}) {
	const res = Bun.spawnSync(["bash", LAUNCHER, ...args], { env: fx.env(extraEnv), cwd: fx.root, stdout: "pipe", stderr: "pipe" });
	return { status: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}
