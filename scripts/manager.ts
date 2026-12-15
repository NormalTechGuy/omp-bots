import { createInterface } from "node:readline/promises";
import { manage } from "../src/manager/terminal";
import type { Menu } from "../src/sessions/types";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const cancel = new AbortController();
rl.on("SIGINT", () => cancel.abort());
const ask = (prompt: string) => rl.question(prompt, { signal: cancel.signal });
let launch: Menu["launch"];
try {
	launch = await manage({
		async pick(title, labels) {
			console.log(`\n${title}\n${labels.map((label, i) => `  ${i + 1}. ${label}`).join("\n")}`);
			while (true) {
				const line = (await ask("Choose a number · Enter to go back > ")).trim();
				if (!line) return;
				const choice = labels[Number(line) - 1];
				if (choice) return choice;
			}
		},
		async edit(label, current, multiline) {
			console.log(`\n${label}${current ? `\nCurrent: ${current}` : ""}`);
			const first = await ask("Enter to keep · /clear to unset · /back to cancel" + (multiline ? " · /lines for multiple lines" : "") + "\n> ");
			if (first === "/back") return;
			if (first === "/clear") return "";
			if (first !== "/lines" || !multiline) return first || current;
			const lines = [];
			console.log("Finish with a single dot on its own line.");
			while (true) {
				const line = await ask("| ");
				if (line === ".") return lines.join("\n");
				lines.push(line);
			}
		},
		async confirm(title, detail) { return /^y(es)?$/i.test(await ask(`\n${detail}\n${title}? [y/N] `)); },
		note: text => console.log(text),
	}, process.argv.slice(2));
} catch (error) {
	if (!cancel.signal.aborted) { console.error((error as Error).message); process.exitCode = 1; }
} finally { rl.close(); }
if (launch) {
	const env = { ...process.env };
	delete env.BUN_BE_BUN;
	delete env.OMP_BOTS_PANE;
	process.exitCode = await Bun.spawn([`${import.meta.dir}/../bin/omp-bots`, "run", "--agent", launch.agent, "--session", launch.id], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
}
