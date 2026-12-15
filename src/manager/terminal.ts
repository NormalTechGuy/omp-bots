import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Menu, MenuAction } from "../sessions/types";
import type { Draft, Field, Message, Mode } from "./protocol";
import { request } from "./service";

export interface Panel {
	pick(title: string, labels: string[]): Promise<string | undefined>;
	edit(label: string, current: string, multiline: boolean): Promise<string | undefined>;
	confirm(title: string, detail: string): Promise<boolean>;
	note(text: string): void;
}

async function change(ui: Panel, field: Field, draft: Draft) {
	const title = [field.label, field.hint].filter(Boolean).join("\n");
	if (field.key === "model") {
		const source = draft.mode === "edit" ? draft.source : undefined;
		const linkModels = draft.fields.some(f => f.key === "linkModels" && f.value === "on");
		const hint = source ? "Bot profile" : linkModels ? "New profile with host models.yml" : "New profile without host models.yml. For custom providers, enable linking in Models before browsing.";
		const choice = await ui.pick(`Model · ${field.value || "Profile default"}\n${hint}`, ["Profile default", "Browse models", "Enter provider/model"]);
		if (!choice) return false;
		if (choice === "Profile default") { field.value = ""; return true; }
		if (choice === "Browse models") {
			try {
				const { models } = await request({ op: "models", source, linkModels });
				if (models?.length) {
					const selected = await ui.pick("Choose a model", models);
					if (!selected) return false;
					field.value = selected;
					return true;
				}
				ui.note("No models found. Leave the model blank to use Profile default and sign in after creation.");
			} catch (e) { ui.note((e as Error).message); }
		}
	}
	const value = field.options ? await ui.pick(title, field.options.map(x => x || "Profile default"))
		: await ui.edit(title, field.value, field.kind === "json" || field.kind === "multiline");
	if (value === undefined) return false;
	field.value = field.options && value === "Profile default" ? "" : value;
	return true;
}

async function create(ui: Panel): Promise<Draft | undefined> {
	const { templates, bots } = await request({ op: "list" });
	const active = bots!.filter(b => !b.archived);
	const options = ["AI interview", "Manual setup"];
	if (templates!.length) options.push("From template");
	if (active.length) options.push("Duplicate a bot");
	const mode = await ui.pick("Create a bot", options);
	if (!mode) return;
	if (mode === "AI interview") {
		const messages: Message[] = [];
		let question = "What should your bot do? The host's default OMP model receives this interview. Leave out secrets.";
		while (true) {
			const text = await ui.edit(question, "", true);
			if (!text?.trim()) return;
			messages.push({ role: "user", text });
			ui.note("Drafting with OMP…");
			const result = await request({ op: "ai", messages });
			if (result.draft) return result.draft;
			question = result.question!;
			messages.push({ role: "assistant", text: question });
		}
	}
	if (mode !== "Manual setup") {
		const template = mode === "From template";
		const items = template ? templates! : active;
		const labels = items.map(x => `${x.name} · ${x.id}`);
		const choice = await ui.pick(mode, labels);
		if (!choice) return;
		return (await request({ op: "draft", mode: template ? "fromTemplate" : "duplicate", source: items[labels.indexOf(choice)]!.id })).draft;
	}
	const { draft } = await request({ op: "draft", mode: "new" });
	for (const key of ["name", "id", "instructions", "model", "preset"]) {
		const f = draft!.fields.find(x => x.key === key)!;
		if (key === "id") f.value = draft!.fields[0]!.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$|^\d+/g, "");
		if (!await change(ui, f, draft!)) return;
	}
	return draft;
}

async function review(ui: Panel, draft: Draft) {
	const template = draft.mode === "template";
	const groups = [...new Set(draft.fields.map(f => f.group))];
	const save = template ? "Save template" : "Save bot";
	while (true) {
		const summary = draft.fields.slice(0, 3).map(f => `${f.label}: ${f.value || "—"}`).join("\n");
		const group = await ui.pick(`Review · ${draft.mode}\n${summary}`, [...groups, save, "Discard"]);
		if (!group || group === "Discard") return;
		if (group === save) {
			if (!await ui.confirm(save, `${summary}\n${template ? "Excludes private SOUL, environment, projects and history." : "Changes apply on next launch. Existing conversations stay intact."}`)) continue;
			try {
				const { saved } = await request({ op: "save", draft });
				ui.note(`Saved ${saved}.`);
				return;
			} catch (e) { ui.note((e as Error).message); continue; }
		}
		const entries = draft.fields.filter(f => f.group === group);
		while (true) {
			const labels = entries.map(f => `${f.label}: ${f.key === "env" && f.value ? "pending changes" : f.value.replace(/\s+/g, " ").slice(0, 72) || "—"}`);
			const choice = await ui.pick(group, [...labels, "Back to review"]);
			if (!choice || choice === "Back to review") break;
			const f = entries[labels.indexOf(choice)]!;
			if (f.readonly) ui.note(f.hint ?? "Read-only"); else await change(ui, f, draft);
		}
	}
}

async function menuLoop(ui: Panel, action: MenuAction): Promise<Menu["launch"]> {
	let current: Menu | undefined;
	while (true) {
		try {
			current = (await request({ op: "menu", action })).menu!;
		} catch (e) {
			ui.note((e as Error).message);
			if (!current) return;
		}
		const { title, detail, items, back, input, launch } = current;
		if (launch) {
			if (!launch.running) return launch;
			ui.note(`${launch.agent} session ${launch.id} is already open${launch.pane ? " in Tern" : ""}${launch.ownerPid ? ` (PID ${launch.ownerPid})` : ""}.`);
			return;
		}
		let next: MenuAction | undefined;
		if (input) {
			const value = await ui.edit(`${title}\n${input.label}`, input.value, !!input.multiline);
			if (value !== undefined) next = { ...input.action, value };
		} else {
			// OMP's select returns the label, not an index. Identical titles must still target distinct IDs.
			const seen = new Set(["Back"]);
			const labels = items.map(entry => {
				const label = [entry.label, entry.detail].filter(Boolean).join(" · ");
				let unique = label;
				for (let i = 2; seen.has(unique); i++) unique = `${label} (${i})`;
				seen.add(unique);
				return unique;
			});
			// A full excerpt may be taller than OMP's picker. Show the actions only
			// on the last page so review cannot silently skip the end of the text.
			const pages = detail?.match(/(?:[^\n]{1,60}\n?|\n){1,8}/gu) ?? [""];
			let index = 0;
			while (true) {
				const more = index + 1 < pages.length;
				const heading = pages.length > 1 ? `${title} · ${index + 1}/${pages.length}` : title;
				const selected = await ui.pick([heading, pages[index]].filter(Boolean).join("\n"), more ? ["Continue reading", "Back"] : [...labels, "Back"]);
				if (!selected || selected === "Back") {
					if (index > 0) { index--; continue; }
				} else if (more) { index++; continue; }
				else next = items[labels.indexOf(selected)]?.action;
				break;
			}
		}
		if (!next && !back) return;
		action = next ?? back!;
	}
}

/** Release the current terminal before launching the selected session. */
export async function manage(ui: Panel, args: string[]): Promise<Menu["launch"]> {
	let [action, source] = args;
	if (action === "spaces") return menuLoop(ui, { page: "spaces" });
	if ((action === "sessions" || action === "colleagues") && source) return menuLoop(ui, { page: action, agent: source });
	if (action && !["new", "edit", "duplicate", "template", "fromTemplate"].includes(action)) throw new Error("Usage: bots [sessions ID | colleagues ID | spaces | new | edit ID | duplicate ID | template ID | fromTemplate ID]");
	while (true) {
		if (action) {
			const draft = action === "new" ? await create(ui) : (await request({ op: "draft", mode: action as Mode, source })).draft;
			if (draft) await review(ui, draft);
			action = undefined;
			if (args.length) return;
		}
		const { bots, revision } = await request({ op: "list" });
		const active = bots!.filter(b => !b.archived);
		const archived = bots!.filter(b => b.archived);
		const labels = active.map(b => `${b.name} · ${b.id}`);
		const selection = await ui.pick("Bot Manager", ["New bot", "Shared spaces", ...labels, ...(archived.length ? ["Archived bots"] : []), "Close"]);
		if (selection === "Shared spaces") { await menuLoop(ui, { page: "spaces" }); continue; }
		if (!selection || selection === "Close") return;
		if (selection === "New bot") { action = "new"; continue; }
		if (selection === "Archived bots") {
			const names = archived.map(b => `${b.name} · ${b.id}`);
			const choice = await ui.pick("Restore a bot", names);
			if (choice && await ui.confirm("Restore bot", choice)) await request({ op: "restore", id: archived[names.indexOf(choice)]!.id, revision: revision! });
			continue;
		}
		source = active[labels.indexOf(selection)]!.id;
		const choice = await ui.pick(selection, ["Launch / resume", "Sessions", "Colleagues", "Edit settings", "Duplicate", "Save as template", "Archive bot", "Back"]);
		if (choice === "Colleagues") { await menuLoop(ui, { page: "colleagues", agent: source }); continue; }
		if (choice === "Launch / resume" || choice === "Sessions") {
			const launch = await menuLoop(ui, { page: choice === "Sessions" ? "sessions" : "resume", agent: source });
			if (launch) return launch;
			continue;
		}
		if (choice === "Archive bot" && await ui.confirm(`Archive ${selection}`, "Hides this bot without stopping it or deleting history.")) await request({ op: "archive", id: source, revision: revision! });
		if (choice === "Edit settings") action = "edit";
		if (choice === "Duplicate") action = "duplicate";
		if (choice === "Save as template") action = "template";
	}
}

export function registerBots(pi: ExtensionAPI) {
	pi.registerCommand("bots", {
		description: "Manage bots · /bots sessions ID · /bots colleagues ID · /bots spaces · /bots new · /bots edit ID",
		handler: async (args, ctx) => {
			const ui = ctx.ui;
			try {
				const launch = await manage({
					pick: (title, options) => ui.select(title, options),
					edit: (label, value, long) => long || value ? ui.editor(label, value) : ui.input(label),
					confirm: (title, message) => ui.confirm(title, message),
					note: text => ui.notify(text, "info"),
				}, args.trim().split(/\s+/).filter(Boolean));
				if (!launch) return;
				const command = ["omp-bots", "run", "--agent", launch.agent, "--session", launch.id];
				if (ui.openTerminal && (process.env.TMUX || process.env.ZELLIJ)) {
					const pane = { placement: "pane" as const, cwd: ctx.cwd, command };
					await ui.openTerminal(process.env.TMUX ? { ...pane, multiplexer: "tmux" } : { ...pane, multiplexer: "zellij" });
				} else {
					const terminal = Bun.which("xdg-terminal-exec") ? ["xdg-terminal-exec", "--"] : Bun.which("konsole") ? ["konsole", "-e"] : undefined;
					if (!terminal) return ui.notify(`Open a terminal and run: ${command.join(" ")}`, "info");
					const env = { ...process.env };
					for (const key of ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR", "OMP_BOTS_PROJECT", "OMP_BOTS_POINTER", "OMP_BOTS_AGENT", "OMP_BOTS_PANE", "OMP_BOTS_SESSION"]) delete env[key];
					Bun.spawn([...terminal, ...command], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
				}
			} catch (e) { ui.notify((e as Error).message, "error"); }
		},
	});
}
