import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentConfig,
	type BotsConfig,
	type BrainSettings,
	DEFAULT_BRAIN,
	DEFAULT_CONTEXT,
	DEFAULT_OBSERVER,
	DEFAULT_RERANK,
	type Identity,
} from "./types";

export function homeDir(env: Record<string, string | undefined> = process.env): string {
	return env.HOME || os.homedir();
}

/** Expand a leading `~` to the home directory. */
export function expandHome(p: string, env: Record<string, string | undefined> = process.env): string {
	if (p === "~") return homeDir(env);
	if (p.startsWith("~/")) return path.join(homeDir(env), p.slice(2));
	return p;
}

export function configPath(env: Record<string, string | undefined> = process.env): string {
	if (env.OMP_BOTS_CONFIG) return env.OMP_BOTS_CONFIG;
	const base = env.XDG_CONFIG_HOME || path.join(homeDir(env), ".config");
	return path.join(base, "omp-bots", "config.json");
}

export function stateRoot(env: Record<string, string | undefined> = process.env): string {
	if (env.OMP_BOTS_STATE_DIR) return env.OMP_BOTS_STATE_DIR;
	const base = env.XDG_STATE_HOME || path.join(homeDir(env), ".local", "state");
	return path.join(base, "omp-bots");
}

/** The installed application folder (install.sh copies the app there; the reranker model lives under it). */
export function appRoot(env: Record<string, string | undefined> = process.env): string {
	if (env.OMP_BOTS_SHARE) return env.OMP_BOTS_SHARE;
	const base = env.XDG_DATA_HOME || path.join(homeDir(env), ".local", "share");
	return path.join(base, "omp-bots");
}

/** An agent's brain settings over the defaults; `rerank: true` or an object turns the reranker on. */
export function brainSettings(brain: AgentConfig["brain"], env: Record<string, string | undefined> = process.env): BrainSettings {
	const { rerank, ...rest } = brain ?? {};
	const on = rerank === true ? {} : rerank || undefined;
	return {
		...DEFAULT_BRAIN,
		...rest,
		rerank: on
			? { ...DEFAULT_RERANK, ...on, modelDir: expandHome(on.modelDir ?? path.join(appRoot(env), "models", "hs-rerank-1"), env) }
			: false,
	};
}

export class ConfigError extends Error {}

export function parseConfig(text: string, source = "config"): BotsConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		throw new ConfigError(`${source}: not valid JSON (${(err as Error).message})`);
	}
	if (!raw || typeof raw !== "object") throw new ConfigError(`${source}: expected an object`);
	const cfg = raw as BotsConfig;
	if (!cfg.agents || typeof cfg.agents !== "object") throw new ConfigError(`${source}: "agents" is missing`);
	for (const [id, agent] of Object.entries(cfg.agents)) {
		if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new ConfigError(`${source}: agent id "${id}" must match ^[a-z][a-z0-9-]*$`);
		if (!agent || typeof agent !== "object") throw new ConfigError(`${source}: agent "${id}" must be an object`);
		if (typeof agent.name !== "string" || !agent.name) throw new ConfigError(`${source}: agent "${id}" needs a name`);
		if (!agent.projects || typeof agent.projects !== "object") agent.projects = {};
		for (const [pid, p] of Object.entries(agent.projects)) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pid)) throw new ConfigError(`${source}: project id "${pid}" is not a safe name`);
			if (!p || typeof p.path !== "string") throw new ConfigError(`${source}: project "${pid}" of "${id}" needs a path`);
		}
	}
	cfg.version = 1;
	return cfg;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): BotsConfig | undefined {
	const file = configPath(env);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	return parseConfig(text, file);
}

function realOrResolved(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function isInside(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface ResolveOptions {
	config: BotsConfig;
	cwd: string;
	/** omp profile this process runs under. */
	profile?: string;
	env?: Record<string, string | undefined>;
}

/**
 * Work out which configured agent and project a session belongs to: the
 * launcher's environment first (OMP_BOTS_AGENT / OMP_BOTS_PROJECT), else the
 * agent whose profile this process runs under and the project whose path
 * contains the working directory. Returns undefined for sessions that are not
 * a configured agent (the extension then stays inert).
 */
export function resolveIdentity(opts: ResolveOptions): Identity | undefined {
	const env = opts.env ?? process.env;
	const { config } = opts;
	const agents = config.agents;
	const agentId =
		(env.OMP_BOTS_AGENT && agents[env.OMP_BOTS_AGENT] ? env.OMP_BOTS_AGENT : undefined) ??
		Object.keys(agents).find(id => (agents[id]?.profile ?? id) === opts.profile);
	if (!agentId) return undefined;
	const agent = agents[agentId] as AgentConfig;
	const profile = agent.profile ?? agentId;
	const here = realOrResolved(opts.cwd);
	let projectId = env.OMP_BOTS_PROJECT && agent.projects[env.OMP_BOTS_PROJECT] ? env.OMP_BOTS_PROJECT : undefined;
	if (!projectId) {
		let best: { id: string; len: number } | undefined;
		for (const [id, p] of Object.entries(agent.projects)) {
			const root = realOrResolved(expandHome(p.path, env));
			if (isInside(here, root) && (!best || root.length > best.len)) best = { id, len: root.length };
		}
		projectId = best?.id;
	}
	const project = projectId ? agent.projects[projectId] : undefined;
	const libraryRoot = path.resolve(expandHome(config.library ?? "~/Agents", env));
	const folder = agent.folder ?? agent.name;
	return {
		agentId,
		agent,
		profile,
		projectId,
		project,
		projectPath: project ? realOrResolved(expandHome(project.path, env)) : undefined,
		libraryRoot,
		agentDir: path.join(libraryRoot, folder),
		folder,
		stateDir: path.join(libraryRoot, ".omp-bots"),
		profileDir: path.join(homeDir(env), ".omp", "profiles", profile, "agent"),
		context: { ...DEFAULT_CONTEXT, ...agent.context },
		observer: { ...DEFAULT_OBSERVER, ...agent.observer },
		brain: brainSettings(agent.brain, env),
	};
}
