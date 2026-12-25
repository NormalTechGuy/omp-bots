/**
 * A minimal external application using an omp-bots bot as its agent backend.
 * It speaks omp's RPC protocol through omp's own client; omp-bots adds the bot.
 *
 *   bun examples/external-app.ts BOT USER            # start a conversation for USER
 *   bun examples/external-app.ts BOT USER SESSION    # continue it (prints the ID to use)
 *
 * The bot needs `take_photo` in its custom tool list, or Autonomous access.
 */
import { defineRpcClientTool, RpcClient, type RpcClientOptions } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { Menu, MenuAction } from "../src/sessions/types";

const launcher = process.env.OMP_BOTS_BIN ?? "omp-bots";

/** Run one Bot Manager action, the same ones the shell and Tern managers use. */
async function manager(action: MenuAction): Promise<Menu> {
	const child = Bun.spawn([launcher, "manager-api"], { env: process.env, stdin: Buffer.from(JSON.stringify({ op: "menu", action })), stdout: "pipe" });
	const result = JSON.parse(await new Response(child.stdout).text()) as { menu?: Menu; error?: string };
	if (!result.menu) throw new Error(result.error ?? "Bot Manager did not answer");
	return result.menu;
}

/**
 * Create a conversation only this user's other conversations can recall. Each
 * application user gets a space (`user` must be lowercase letters, digits and
 * hyphens); plain `omp-bots run --new` would share one memory between users.
 */
export async function createUserSession(bot: string, user: string, title: string): Promise<string> {
	const space = `user-${user}`;
	if (!(await manager({ page: "spaces" })).items.some(i => i.action.space === space)) {
		await manager({ page: "createSpace", space, value: user });
	}
	const find = async (action: MenuAction, match: (a: MenuAction) => boolean) => (await manager(action)).items.find(i => match(i.action))?.action;
	const scope = () => find({ page: "scope", agent: bot }, a => a.scope === space);
	let chosen = await scope();
	if (!chosen) {
		const member = await find({ page: "member", agent: bot, space }, a => a.page === "saveMember");
		await manager(member!);
		chosen = await scope();
	}
	const { launch } = await manager({ ...chosen!, page: "create", value: title });
	return launch!.id;
}

/** One headless process per open conversation. */
export function connect(bot: string, session: string, options: RpcClientOptions = {}): RpcClient {
	return new RpcClient({ ...options, command: [launcher, "run", "--agent", bot, "--session", session, "--"] });
}

/** A tool this application owns and executes. The photo is a file here; a real app would ask its device. */
export const camera = defineRpcClientTool<{ camera: string }>({
	name: "take_photo",
	label: "Take a photo",
	description: "Take a photo with one of the user's cameras and return the image.",
	loadMode: "essential",
	parameters: {
		type: "object",
		properties: { camera: { type: "string", description: "Camera name, for example kitchen" } },
		required: ["camera"],
		additionalProperties: false,
	},
	async execute(args) {
		const photo = await Bun.file(new URL("kitchen.png", import.meta.url)).bytes();
		return {
			content: [
				{ type: "text", text: `Photo from the ${args.camera} camera` },
				{ type: "image", mimeType: "image/png", data: photo.toBase64() },
			],
		};
	},
});

if (import.meta.main) {
	const [bot, user, saved] = process.argv.slice(2);
	if (!bot || !user) throw new Error("Usage: bun examples/external-app.ts BOT USER [SESSION]");
	const session = saved ?? (await createUserSession(bot, user, "External app"));
	const client = connect(bot, session, { customTools: [camera] });
	client.onSessionEvent(e => {
		if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") process.stdout.write(e.assistantMessageEvent.delta);
	});
	// A failed model turn is reported here, not thrown by promptAndWait.
	client.onPromptResult(r => { if (r.status !== "completed") console.error(`\n${r.status}: ${r.error?.message ?? ""}`); });
	await client.start();
	try {
		await client.promptAndWait("Use the kitchen camera and tell me what you see in one short sentence.", undefined, 120_000);
		console.log(`\n\nContinue with: bun examples/external-app.ts ${bot} ${user} ${session}`);
	} finally {
		await client.stop();
	}
}
