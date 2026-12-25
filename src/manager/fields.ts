import { brainProblems, expandHome } from "../core/config";
import { type AgentConfig, DEFAULT_BRAIN, DEFAULT_CONTEXT, DEFAULT_OBSERVER, DEFAULT_RERANK } from "../core/types";
import type { Field, Mode } from "./protocol";
import { isAbsolute } from "node:path";

const presets = ["conversation", "read-only", "assisted", "autonomous", "custom"];
const pretty = (value: unknown) => value === undefined ? "" : JSON.stringify(value, null, 2);
const csv = (s?: string[]) => s?.join(", ") ?? "";
const list = (s: string) => s.split(",").map(x => x.trim()).filter(Boolean);

/** Project only known reusable values. In particular, never spread an existing bot into a copy. */
export function portable(a: AgentConfig): AgentConfig {
	const s = a.settings;
	return {
		name: a.name, instructions: a.instructions, systemPrompt: a.systemPrompt, model: a.model, thinking: a.thinking,
		projects: {}, preset: a.preset ?? "assisted", tools: a.tools,
		context: a.context, observer: a.observer,
		brain: a.brain && { ...a.brain, rerank: typeof a.brain.rerank === "object" ? { ...a.brain.rerank, modelDir: undefined } : a.brain.rerank },
		settings: s && { modelRoles: s.modelRoles, skills: s.skills && { enabled: s.skills.enabled, includeSkills: s.skills.includeSkills },
			mcp: s.mcp && { enableProjectConfig: s.mcp.enableProjectConfig, allowedServers: s.mcp.allowedServers },
			task: s.task && { isolation: s.task.isolation, maxConcurrency: s.task.maxConcurrency } },
	};
}

export function fields(mode: Mode, id: string, a: AgentConfig, soul: string): Field[] {
	const out: Field[] = [];
	let group = "Identity";
	function add(key: string, label: string, value = "", hint?: string, kind: Field["kind"] = "text", options?: string[]) {
		out.push({ group, key, label, value, hint, kind, options });
	}
	const template = mode === "template";
	add("name", template ? "Template name" : "Display name", a.name);
	add("id", template ? "Template ID" : "Bot ID", id, "Lowercase letters, digits and hyphens. Permanent after creation.");
	if (mode === "edit") out[1]!.readonly = true;
	add("instructions", "Role, personality and instructions", a.instructions, "Reusable in duplicates and templates. Keep private details out.", "multiline");
	if (!template) add("soul", "Private SOUL", soul, "This bot only. Never duplicated or sent to the setup AI.", "multiline");
	add("systemPrompt", "System prompt", a.systemPrompt ?? "append", "Append: add this identity to OMP's coding-agent prompt. Replace: send only this identity, without OMP's coding instructions.", "choice", ["append", "replace"]);
	group = "Models";
	add("model", "Provider/model", a.model, "Use a model ID from omp models, or leave blank for the profile default. For custom providers on a new bot, enable Link host models.yml in Models.");
	if (!template && mode !== "edit") add("linkModels", "Link host models.yml", "off", "Shares the default profile's custom provider file, including any credentials in it. Only enable for trusted bots.", "choice", ["off", "on"]);
	add("thinking", "Reasoning", a.thinking, "Blank inherits the profile.", "choice", [...new Set(["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto", a.thinking ?? ""])]);
	const s = a.settings;
	add("roles", "Worker model overrides", pretty(s?.modelRoles), 'Role to provider/model, e.g. {"task":"provider/model"}.', "json");
	group = "Permissions";
	add("preset", "Tool access", a.preset ?? "autonomous", "Conversation: no model tools. Read-only: read, grep, glob, brain search and recall. Assisted: approve each call. Autonomous: OMP defaults. Custom: only listed tools. Not an OS sandbox.", "choice", presets);
	add("tools", "Custom tool allowlist", csv(a.tools), "Comma-separated OMP names, including bash or task only if intended. Custom only.");
	const toggle = (key: string, label: string, value?: boolean) => add(key, label, value === undefined ? "inherit" : value ? "on" : "off", undefined, "choice", ["inherit", "on", "off"]);
	toggle("isolation", "Isolate delegated work", s?.task?.isolation?.enabled);
	add("workers", "Max parallel workers", s?.task?.maxConcurrency?.toString());
	group = "Integrations";
	toggle("skills", "Skills", s?.skills?.enabled);
	add("include", "Included skill names", csv(s?.skills?.includeSkills), "Comma-separated OMP skill names.");
	toggle("projectMcp", "Discover project MCP config", s?.mcp?.enableProjectConfig);
	add("servers", "Allowed MCP servers", csv(s?.mcp?.allowedServers), "Comma-separated server names. Blank inherits discovery, not deny-all.");
	if (!template) {
		const keys = Object.keys(a.env ?? {});
		add("env", "Environment changes", "", `Existing values hidden. Set strings or null to remove a key. Current keys: ${keys.join(", ") || "none"}.`, "json");
		out.at(-1)!.existingKeys = keys;
		add("label", "Tern widget label", a.tern?.label);
		add("keys", "Tern shortcuts", csv(a.tern?.keys), "Comma-separated, e.g. ctrl+alt+w.");
		group = "Workspace";
		add("cwd", "Working directory", a.cwd, "Optional. Without projects, blank uses a dedicated workspace on this host.");
		add("projects", "Optional projects", pretty(a.projects), 'Project IDs to paths and optional rules, docs and gitlab. Example: {"book":{"path":"~/Book","docs":["*.md"]}}', "json");
		add("defaultProject", "Default project ID", a.defaultProject);
	}
	group = "Memory and context";
	for (const [key, label, defaults] of [["brain", "Search and recall", DEFAULT_BRAIN], ["observer", "Note-taker", DEFAULT_OBSERVER], ["context", "Context engine", DEFAULT_CONTEXT]] as const) {
		add(key, label, pretty(a[key]), `Overrides only. Defaults: ${JSON.stringify(defaults)}`, "json");
		const field = out.at(-1)!;
		field.defaults = { ...defaults };
		if (key === "brain") field.rerankDefaults = DEFAULT_RERANK;
	}
	return out;
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}
function directory(s: unknown) {
	if (typeof s !== "string" || !isAbsolute(expandHome(s)) || /[\0\r\n]/.test(s)) throw new Error("Use an absolute directory or ~/path on the host");
}

export function apply(base: AgentConfig, schema: Field[], submitted: Field[]) {
	const v: Record<string, string> = Object.create(null);
	for (const f of schema) {
		const value = submitted.find(x => x.key === f.key)?.value;
		if (typeof value !== "string" || value.includes("\0") || (f.readonly && value !== f.value) || (f.options && !f.options.includes(value))) throw new Error(`Invalid ${f.label}`);
		v[f.key] = f.kind === "multiline" ? value : value.trim();
	}
	const get = (key: string) => v[key] ?? "";
	function json(key: string) {
		let value: unknown;
		try { value = JSON.parse(get(key) || "{}"); } catch { throw new Error(`${key}: invalid JSON`); }
		return object(value, key);
	}
	const id = get("id");
	if (!schema.find(f => f.key === "id")?.readonly && (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || /^(default|backups|bot-manager-panel|con|prn|aux|nul|com\d|lpt\d)$/.test(id))) throw new Error("Choose a non-reserved ID: start with a lowercase letter, then lowercase letters, digits or hyphens (64 max).");
	if (!get("name") || /[\x00-\x1f]/.test(get("name"))) throw new Error("Enter a display name");
	const a: AgentConfig = { ...base, name: get("name"), instructions: get("instructions") || undefined,
		systemPrompt: get("systemPrompt") === "replace" ? "replace" : undefined, model: get("model") || undefined, thinking: get("thinking") || undefined,
		preset: get("preset") as AgentConfig["preset"], tools: get("tools") ? list(get("tools")) : undefined };
	if (a.preset === "custom" && !a.tools?.length) throw new Error("Choose at least one custom tool or use Conversation");
	if (v.projects !== undefined) {
		a.cwd = get("cwd") || undefined;
		if (a.cwd) directory(a.cwd);
		a.projects = json("projects") as AgentConfig["projects"];
		for (const [pid, project] of Object.entries(a.projects)) {
			object(project, pid);
			directory(project.path);
			for (const key of ["rules", "docs"] as const) if (project[key] !== undefined && (!Array.isArray(project[key]) || project[key].some(x => typeof x !== "string"))) throw new Error(`${pid}.${key} must be a list of strings`);
		}
		a.defaultProject = get("defaultProject") || undefined;
		if (a.defaultProject && !Object.hasOwn(a.projects, a.defaultProject)) throw new Error("Default project not found");
		if (get("label") || get("keys") || a.tern) a.tern = { ...a.tern, label: get("label") || undefined, keys: list(get("keys")) };
		for (const [key, value] of Object.entries(json("env"))) {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /^(OMP_BOTS_|PI_|OMP_PROFILE$|HOME$|BUN_BE_BUN$)/.test(key)) throw new Error("Invalid or reserved environment key");
			a.env = { ...a.env };
			if (value === null) delete a.env[key];
			else if (typeof value === "string" && !/[\0\r\n\t]/.test(value)) a.env[key] = value;
			else throw new Error("Environment changes need single-line strings or null");
		}
	}
	for (const [key, defaults] of [["context", DEFAULT_CONTEXT], ["observer", DEFAULT_OBSERVER], ["brain", DEFAULT_BRAIN]] as const) {
		const data = json(key);
		for (const [k, val] of Object.entries(data)) {
			if (key === "brain" && (k === "rerank" || (k === "embedModel" && val === false))) continue;
			if (!Object.hasOwn(defaults, k) || typeof val !== typeof Reflect.get(defaults, k) || (typeof val === "number" && (val < 0 || !Number.isFinite(val) || (k === "charsPerToken" && !val)))) throw new Error(`Invalid ${key}.${k}`);
		}
		a[key] = get(key) ? data : undefined;
	}
	const errors = brainProblems(a.brain);
	if (errors.length) throw new Error(errors.join("; "));
	const roles = json("roles");
	if (Object.values(roles).some(x => typeof x !== "string" || !x.trim())) throw new Error("Worker roles need model names");
	const toggle = (key: string) => get(key) === "inherit" ? undefined : get(key) === "on";
	const workers = get("workers") ? Number(get("workers")) : undefined;
	if (workers !== undefined && (!Number.isSafeInteger(workers) || workers < 1)) throw new Error("Worker count must be a positive integer");
	const settings: AgentConfig["settings"] = {};
	if (get("roles")) settings.modelRoles = roles as Record<string, string>;
	if (get("include") || toggle("skills") !== undefined) settings.skills = { enabled: toggle("skills"), includeSkills: get("include") ? list(get("include")) : undefined };
	if (get("servers") || toggle("projectMcp") !== undefined) settings.mcp = { enableProjectConfig: toggle("projectMcp"), allowedServers: get("servers") ? list(get("servers")) : undefined };
	if (workers || toggle("isolation") !== undefined) settings.task = { maxConcurrency: workers, isolation: toggle("isolation") === undefined ? undefined : { enabled: toggle("isolation") } };
	a.settings = Object.keys(settings).length ? settings : undefined;
	return { id, agent: a, soul: get("soul"), linkModels: get("linkModels") === "on" };
}
