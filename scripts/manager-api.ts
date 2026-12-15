import { request } from "../src/manager/service";

try {
	console.log(JSON.stringify(await request(JSON.parse(await Bun.stdin.text()))));
} catch (error) {
	console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
	process.exitCode = 1;
}
