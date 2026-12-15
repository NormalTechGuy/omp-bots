import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Draft, Field, Message, Mode } from "./protocol";
import { request } from "./service";

export interface Panel {
	pick(title: string, labels: string[]): Promise<string | undefined>;
	edit(label: string, current: string, multiline: boolean): Promise<string | undefined>;
	confirm(title: string, detail: string): Promise<boolean>;
	note(text: string): void;
}

async function change(ui: Panel, field: Field, profile?: string) {
	const title = [field.label, field.hint].filter(Boolean).join("\n");
	if (field.key === "model") {
		const choice = await ui.pick(`Model · ${field.value || "Profile default"}`, ["Profile default", "Browse models", "Enter provider/model"]);
		if (!choice) return false;
		if (choice === "Profile default") { field.value = ""; return true; }
		if (choice === "Browse models") {
			try {
				const { models } = await request({ op: "models", source: profile });
				if (models?.length) {
					const selected = await ui.pick("Choose a model", models);
					if (!selected) return false;
					field.value = selected;
					return true;
				}
				ui.note("No models found. Enter an ID or leave blank.");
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
	const mode = await ui.pick("Create a bot", ["AI interview", "Manual setup", "From template", "Duplicate a bot"]);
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
		const { templates, bots } = await request({ op: "list" });
		const template = mode === "From template";
		const items = template ? templates! : bots!.filter(b => !b.archived);
		if (!items.length) { ui.note(template ? "Use Save as template on a bot first." : "Create a bot first."); return; }
		const labels = items.map(x => `${x.name} · ${x.id}`);
		const choice = await ui.pick(mode, labels);
		if (!choice) return;
		return (await request({ op: "draft", mode: template ? "fromTemplate" : "duplicate", source: items[labels.indexOf(choice)]!.id })).draft;
	}
	const { draft } = await request({ op: "draft", mode: "new" });
	for (const key of ["name", "id", "instructions", "model", "preset"]) {
		const f = draft!.fields.find(x => x.key === key)!;
		if (key === "id") f.value = draft!.fields[0]!.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$|^\d+/g, "");
		if (!await change(ui, f)) return;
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
			if (f.readonly) ui.note(f.hint ?? "Read-only"); else await change(ui, f, draft.mode === "edit" ? draft.source : undefined);
		}
	}
}

/** Return an ID to launch after the caller releases the current terminal. */
export async function manage(ui: Panel, args: string[]): Promise<string | undefined> {
	let [action, source] = args;
	if (action && !["new", "edit", "duplicate", "template", "fromTemplate"].includes(action)) throw new Error("Usage: bots [new | edit ID | duplicate ID | template ID | fromTemplate ID]");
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
		const selection = await ui.pick("Bot Manager", ["New bot", ...labels, ...(archived.length ? ["Archived bots"] : []), "Close"]);
		if (!selection || selection === "Close") return;
		if (selection === "New bot") { action = "new"; continue; }
		if (selection === "Archived bots") {
			const names = archived.map(b => `${b.name} · ${b.id}`);
			const choice = await ui.pick("Restore a bot", names);
			if (choice && await ui.confirm("Restore bot", choice)) await request({ op: "restore", id: archived[names.indexOf(choice)]!.id, revision: revision! });
			continue;
		}
		source = active[labels.indexOf(selection)]!.id;
		const choice = await ui.pick(selection, ["Launch / resume", "Edit settings", "Duplicate", "Save as template", "Archive", "Back"]);
		if (choice === "Launch / resume") return source;
		if (choice === "Archive" && await ui.confirm(`Archive ${selection}`, "Hides this bot without stopping it or deleting history.")) await request({ op: "archive", id: source, revision: revision! });
		if (choice === "Edit settings") action = "edit";
		if (choice === "Duplicate") action = "duplicate";
		if (choice === "Save as template") action = "template";
	}
}

export function registerBots(pi: ExtensionAPI) {
	pi.registerCommand("bots", {
		description: "Manage bots and settings · /bots new · /bots edit ID",
		handler: async (args, ctx) => {
			const ui = ctx.ui;
			try {
				const id = await manage({
					pick: (title, options) => ui.select(title, options),
					edit: (label, value, long) => long || value ? ui.editor(label, value) : ui.input(label),
					confirm: (title, message) => ui.confirm(title, message),
					note: text => ui.notify(text, "info"),
				}, args.trim().split(/\s+/).filter(Boolean));
				if (!id) return;
				const command = ["omp-bots", "run", "--agent", id];
				if (ui.openTerminal && (process.env.TMUX || process.env.ZELLIJ)) {
					const pane = { placement: "pane" as const, cwd: ctx.cwd, command };
					await ui.openTerminal(process.env.TMUX ? { ...pane, multiplexer: "tmux" } : { ...pane, multiplexer: "zellij" });
				} else {
					const terminal = Bun.which("xdg-terminal-exec") ? ["xdg-terminal-exec", "--"] : Bun.which("konsole") ? ["konsole", "-e"] : undefined;
					if (!terminal) return ui.notify(`Open a terminal and run: ${command.join(" ")}`, "info");
					const env = { ...process.env };
					for (const key of ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR", "OMP_BOTS_PROJECT", "OMP_BOTS_POINTER", "OMP_BOTS_AGENT"]) delete env[key];
					Bun.spawn([...terminal, ...command], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
				}
			} catch (e) { ui.notify((e as Error).message, "error"); }
		},
	});
}
