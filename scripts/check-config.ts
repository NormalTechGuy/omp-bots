/**
 * Check the search options of every agent in an omp-bots config, with the
 * same rules the extension applies when an agent starts (brainProblems).
 * Prints one line per problem, `<agent id>\t<problem>`; exit 0 when the file
 * parses (problems or not), 2 when it does not. Used by install.sh (before it
 * changes anything) and `omp-bots doctor`.
 *
 *   bun scripts/check-config.ts <config.json> [--agent <id>]
 */
import * as fs from "node:fs";
import { brainProblems, ConfigError, parseConfig } from "../src/core/config";

const [file, flag, only] = process.argv.slice(2);
if (!file) {
	console.error("usage: check-config.ts <config.json> [--agent <id>]");
	process.exit(2);
}
try {
	const config = parseConfig(fs.readFileSync(file, "utf8"), file);
	for (const [id, agent] of Object.entries(config.agents)) {
		if (flag === "--agent" && id !== only) continue;
		for (const problem of brainProblems(agent.brain)) console.log(`${id}\t${problem}`);
	}
} catch (err) {
	console.error(err instanceof ConfigError ? err.message : String(err));
	process.exit(2);
}
