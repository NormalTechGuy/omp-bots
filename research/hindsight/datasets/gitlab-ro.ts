/**
 * Read-only GitLab access for the research datasets (design §1.6): GET requests
 * through `glab api` and nothing else. The argv is built here from a validated
 * endpoint; callers cannot pass flags, fields or a method, so a request that is
 * not a plain GET throws before any process is spawned. `glab api` turns any
 * `-f`/`-F` field into a POST, so fields are never accepted: query parameters
 * go into the endpoint's query string.
 */

/** Characters allowed in an endpoint path segment or query (no spaces, quotes, shell or control characters). */
const SAFE_ENDPOINT = /^[A-Za-z0-9_.~%\-/]+(\?[A-Za-z0-9_.~%\-=&+,:]*)?$/;
/** API areas that can mutate or run code even when reached by GET-like tooling. */
const DENIED_PREFIXES = ["graphql"];

export interface GitlabRoOptions {
	/** glab config directory (GLAB_CONFIG_DIR); the token stays inside it and is never read here. */
	configDir: string;
	/** glab executable (default "glab"). */
	glabBin?: string;
	/** Per-request timeout (ms, default 60 s). */
	timeoutMs?: number;
}

/** Spawn hook (tests inject a fake); returns stdout or throws. */
export type GlabRunner = (argv: string[], env: Record<string, string>, timeoutMs: number) => Promise<string>;

export class ReadOnlyViolation extends Error {
	override name = "ReadOnlyViolation";
}

/**
 * Validate an endpoint (relative REST path, e.g. `projects/2/issues?per_page=100&page=1`)
 * and return the exact argv for a GET. Throws ReadOnlyViolation on anything else.
 */
export function buildGetArgv(endpoint: string, glabBin = "glab"): string[] {
	if (typeof endpoint !== "string" || endpoint.length === 0) throw new ReadOnlyViolation("empty endpoint");
	if (endpoint.startsWith("-")) throw new ReadOnlyViolation(`endpoint looks like a flag: ${endpoint}`);
	if (/^[a-z]+:/i.test(endpoint) || endpoint.startsWith("//")) throw new ReadOnlyViolation(`absolute URL refused: ${endpoint}`);
	const ep = endpoint.replace(/^\/+/, "").replace(/^api\/v4\//, "");
	if (!SAFE_ENDPOINT.test(ep)) throw new ReadOnlyViolation(`unsafe characters in endpoint: ${endpoint}`);
	const pathPart = ep.split("?")[0] ?? "";
	if (pathPart.split("/").some(seg => seg === ".." || seg === ".")) throw new ReadOnlyViolation(`path traversal refused: ${endpoint}`);
	if (DENIED_PREFIXES.some(p => pathPart === p || pathPart.startsWith(`${p}/`))) throw new ReadOnlyViolation(`endpoint area refused: ${endpoint}`);
	return [glabBin, "api", "--method", "GET", ep];
}

const defaultRunner: GlabRunner = async (argv, env, timeoutMs) => {
	const proc = Bun.spawn(argv, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const timer = setTimeout(() => proc.kill(), timeoutMs);
	try {
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`glab api GET ${argv[argv.length - 1]} failed (${code}): ${err.slice(0, 300)}`);
		return out;
	} finally {
		clearTimeout(timer);
	}
};

/** GET-only GitLab client over `glab api`. */
export class GitlabRo {
	readonly #opts: GitlabRoOptions;
	readonly #run: GlabRunner;
	/** Endpoints requested, in order (for the export manifest). */
	readonly requests: string[] = [];

	constructor(opts: GitlabRoOptions, runner: GlabRunner = defaultRunner) {
		this.#opts = opts;
		this.#run = runner;
	}

	/** One GET; parsed JSON. */
	async get<T = unknown>(endpoint: string): Promise<T> {
		const argv = buildGetArgv(endpoint, this.#opts.glabBin);
		this.requests.push(argv[argv.length - 1] ?? "");
		const out = await this.#run(argv, { GLAB_CONFIG_DIR: this.#opts.configDir }, this.#opts.timeoutMs ?? 60_000);
		return JSON.parse(out) as T;
	}

	/** Every page of a list endpoint (page-number pagination, 100 per page, stops on a short page). */
	async getAll<T = unknown>(endpoint: string, maxPages = 200): Promise<T[]> {
		const sep = endpoint.includes("?") ? "&" : "?";
		const all: T[] = [];
		for (let page = 1; page <= maxPages; page++) {
			const rows = await this.get<T[]>(`${endpoint}${sep}per_page=100&page=${page}`);
			if (!Array.isArray(rows)) throw new Error(`not a list: ${endpoint}`);
			all.push(...rows);
			if (rows.length < 100) return all;
		}
		throw new Error(`more than ${maxPages} pages: ${endpoint}`);
	}
}
