/**
 * Live check of omp-bots as the backend of an external application, against a
 * real provider and the installed omp. Runs in a throwaway HOME with its own
 * omp daemon, so the bots, chats and peers of this machine are never touched.
 *
 * Needs the loopback auth broker (install.sh) or a model whose key is in the environment.
 *
 *   bun tests/live/external-app.ts [--model anthropic/claude-haiku-5-5] [--keep]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defineRpcClientTool, type RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { Draft, Request, Result } from "../../src/manager/protocol";

const repo = path.resolve(import.meta.dir, "../..");
const modelAt = process.argv.indexOf("--model");
const model = modelAt > 0 ? process.argv[modelAt + 1]! : "anthropic/claude-haiku-5-5";
const omp = process.env.OMP_BOTS_OMP ?? Bun.which("omp") ?? "omp";
const owner = os.homedir();

// ---- a separate installation -------------------------------------------------
const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-app-"));
for (const key of Object.keys(process.env)) if (/^(OMP|PI|XDG|TERN)_/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: root, XDG_RUNTIME_DIR: path.join(root, "run"), OMP_BOTS_OMP: omp, OMP_BOTS_SHARE: repo, OMP_BOTS_BIN: path.join(repo, "bin/omp-bots") });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR!, { mode: 0o700 });
fs.mkdirSync(path.join(root, ".omp"));
const token = path.join(owner, ".omp/auth-broker.token");
if (fs.existsSync(token)) fs.symlinkSync(token, path.join(root, ".omp/auth-broker.token"));
const { camera, connect, createUserSession } = await import("../../examples/external-app");

let failed = 0;
function check(name: string, ok: unknown, seen?: unknown) {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(seen)?.slice(0, 600)}`}`);
}
function launcher(args: string[], stdin?: unknown) {
	const r = Bun.spawnSync([process.env.OMP_BOTS_BIN!, ...args], { env: process.env, stdin: Buffer.from(stdin ? JSON.stringify(stdin) : "") });
	return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
function api(request: Request): Result {
	const result = JSON.parse(launcher(["manager-api"], request).out);
	if (result.error) throw new Error(result.error);
	return result;
}
function assistant(id: string, name: string, tools: string[] = []) {
	const draft = api({ op: "draft", mode: "fromTemplate", source: "builtin:assistant" }).draft as Draft;
	const field = (key: string) => draft.fields.find(f => f.key === key)!;
	field("id").value = id;
	field("name").value = name;
	field("model").value = model;
	field("thinking").value = "low";
	field("tools").value += `, ${tools.join(", ")}`;
	api({ op: "save", draft });
}
const open = new Set<RpcClient>();
async function start(bot: string, session: string, tools = [camera]) {
	const client = connect(bot, session, { customTools: tools });
	open.add(client);
	await client.start();
	return client;
}
async function stop(client: RpcClient) {
	open.delete(client);
	await client.stop();
}
async function ask(client: RpcClient, text: string, images?: Parameters<RpcClient["promptAndWait"]>[1]) {
	await client.promptAndWait(text, images, 120_000);
	return (await client.getLastAssistantText()) ?? "";
}
const pidOf = (bot: string, session: string) => JSON.parse(launcher(["status", "--agent", bot, "--session", session, "--json"]).out).ownerPid as number;
const newChat = (bot: string) => api({ op: "menu", action: { page: "newNow", agent: bot } }).menu!.launch!.id;

try {
	assistant("ada", "Ada", ["take_photo"]);
	assistant("theo", "Theo", ["read", "write", "wait"]);
	assistant("iris", "Iris", ["read", "write", "wait"]);

	// ---- system prompt, host tools, images, cancellation -----------------------
	const kitchen = await createUserSession("ada", "alice", "Kitchen");
	let ada = await start("ada", kitchen);
	let deltas = 0;
	ada.onSessionEvent(e => { if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") deltas++; });
	const seen = await ask(ada, "Use the kitchen camera. Which shape and colour do you see? Under 8 words.");
	check("the application's camera returns an image the model sees", /green/i.test(seen) && /circle|disc|dot|round/i.test(seen), seen);
	check("replies stream", deltas > 0, deltas);
	const prompt = (await ada.getState()).systemPrompt ?? [];
	check("the bot's identity is the whole system prompt", prompt.length === 1 && prompt[0]!.startsWith("You are Ada") && !/coding|code change|<project-context>/i.test(prompt[0]!), prompt.map(b => b.slice(0, 200)));
	const photo = (await Bun.file(path.join(repo, "examples/kitchen.png")).bytes()).toBase64();
	const sent = await ask(ada, "Which colour is the shape in this picture? One word.", [{ type: "image", mimeType: "image/png", data: photo }]);
	check("a picture sent by the application reaches the model", /green/i.test(sent), sent);

	let cancelled = false;
	const called = Promise.withResolvers<void>();
	await ada.setCustomTools([defineRpcClientTool<{ camera: string }>({ ...camera, execute: (_args, { signal }) => new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => { cancelled = true; reject(new Error("cancelled")); });
		called.resolve();
	}) })]);
	const results: string[] = [];
	const off = ada.onPromptResult(r => { results.push(r.status); });
	const pending = ada.promptAndWait("Take a photo in the hallway.", undefined, 60_000).catch(() => []);
	await called.promise;
	await ada.abort();
	await pending;
	off();
	check("abort cancels the running application tool", cancelled && results[0] === "aborted", { cancelled, results });

	// ---- persistence, recovery, one writer --------------------------------------
	await ask(ada, "Please remember that my favourite tea is rooibos.");
	const twice = launcher(["run", "--agent", "ada", "--session", kitchen, "--", "--mode", "rpc"]);
	check("a second process cannot open the same conversation", twice.code === 3 && twice.out === "", twice);
	process.kill(pidOf("ada", kitchen), "SIGKILL");
	open.delete(ada);
	await ada.stop().catch(() => {});
	ada = await start("ada", kitchen);
	const resumed = await ada.getState();
	check("the conversation survives a killed process", resumed.sessionId === kitchen && resumed.messageCount > 6, [resumed.sessionId, resumed.messageCount]);
	await stop(ada);

	// ---- application users --------------------------------------------------------
	const [aliceNew, bob] = [await createUserSession("ada", "alice", "Later"), await createUserSession("ada", "bob", "First")];
	const [a, b] = await Promise.all([start("ada", aliceNew), start("ada", bob)]);
	const question = "What is my favourite tea? Search your memory. Reply with only the tea, or 'unknown'.";
	const [known, unknown] = await Promise.all([ask(a, question), ask(b, question)]);
	check("a user's new conversation recalls that user's memory", /rooibos/i.test(known), known);
	check("another user of the same bot, at the same time, does not", !/rooibos/i.test(unknown), unknown);
	await a.newSession();
	const moved = (await a.getState()).sessionId;
	await ask(a, "Say hi.");
	const chats = JSON.parse(launcher(["sessions", "--agent", "ada", "--json"]).out) as { id: string; scope: string }[];
	check("a conversation started over RPC stays with its user", chats.find(c => c.id === moved)?.scope === "user-alice", chats);
	await Promise.all([stop(a), stop(b)]);

	// ---- two bots, native messaging ----------------------------------------------
	for (const [agent, target] of [["iris", "theo"], ["theo", "iris"]] as const) {
		api({ op: "menu", action: { page: "colleagues", agent, kind: "bot", target, enable: "yes" } });
	}
	const [irisChat, theoChat] = [newChat("iris"), newChat("theo")];
	const [iris, theo] = await Promise.all([start("iris", irisChat, []), start("theo", theoChat, [])]);
	const inbox: string[] = [];
	theo.onSessionEvent(e => { if (e.type === "irc_message") inbox.push(JSON.stringify(e)); });
	await Promise.all([iris.getState(), theo.getState()]);
	const answer = await ask(iris, "Ask your colleague Theo for the capital of Mongolia: message Theo at the address in your directory, wait for the reply, then tell me what Theo said.");
	check("two headless bots exchange native messages", /ula+n ?ba+t[ao]+r/i.test(answer) && inbox.some(m => m.includes(String(pidOf("iris", irisChat)))), { answer, inbox });
	await stop(theo);
	const offline = await ask(iris, "Send Theo the word hello at the same address, once. Did the tool report delivery? Start your answer with DELIVERED or FAILED.");
	check("a message to a stopped bot fails visibly", /^\W*FAILED/i.test(offline), offline);
	await stop(iris);
} finally {
	for (const client of open) await client.stop().catch(() => {});
	// omp started a daemon for this HOME; nothing else uses it.
	for (const pid of fs.readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
		try {
			if (Number(pid) !== process.pid && fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${root}`)) process.kill(Number(pid));
		} catch { /* another user's process, or already gone */ }
	}
	if (process.argv.includes("--keep")) console.log(`kept ${root}`);
	else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
