/**
 * Create an agent's library folder structure (never overwrites anything).
 *
 *   bun scripts/scaffold.ts --agent <id>
 *
 * Reads the omp-bots config (OMP_BOTS_CONFIG or ~/.config/omp-bots/config.json).
 */
import * as path from "node:path";
import { expandHome, loadConfig } from "../src/core/config";
import { Library } from "../src/library/notes";

function main(argv: string[]): number {
	const i = argv.indexOf("--agent");
	const agentId = i >= 0 ? argv[i + 1] : undefined;
	const config = loadConfig();
	if (!config) {
		console.error("omp-bots: no config (OMP_BOTS_CONFIG or ~/.config/omp-bots/config.json)");
		return 1;
	}
	const id = agentId ?? config.defaultAgent ?? Object.keys(config.agents)[0];
	const agent = id ? config.agents[id] : undefined;
	if (!id || !agent) {
		console.error(`omp-bots: agent ${agentId ?? "(none)"} is not in the config`);
		return 1;
	}
	const root = path.resolve(expandHome(config.library ?? "~/Agents"));
	const lib = new Library({ root, stateDir: path.join(root, ".omp-bots") });
	const folder = agent.folder ?? agent.name;
	lib.ensureScaffold({ agentFolder: folder, agentName: agent.name, projects: Object.keys(agent.projects) });
	console.log(`library ${path.join(root, folder)} ready`);
	return 0;
}

process.exit(main(process.argv.slice(2)));
