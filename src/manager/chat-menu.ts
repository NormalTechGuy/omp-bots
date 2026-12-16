import { createHash, randomUUID } from "node:crypto";
import { loadConfig } from "../core/config";
import { projectRoot } from "../sessions/colleagues";
import { createChat, resumeChat, selectChat, selectedProject, session, sessions, updateChat } from "../sessions/registry";
import { createSpace, decide, discovery, excerpts, findingHistory, publications, publish, setDiscovery, setMember, setMode, spaces, validateTopic } from "../sessions/spaces";
import type { Chat, Level, Member, Menu, MenuAction, Mode, Space } from "../sessions/types";

const levels = ["Off", "Awareness", "Knowledge", "Deep recall"];
const access = ["No visibility, even metadata.", "Public topics and activity.", "Also summaries, findings and decisions.", "Also original excerpts you explicitly select."];
const modes = {
	curated: "Curated: the note-taker publishes structured extracts within each limit.",
	automatic: "Automatic: immediate public topic and activity, plus marked findings. No transcript feed.",
	approval: "Approval: review each item and each revision before publication.",
};
const warning = "Filters can miss secrets in prose. Use Approval for sensitive work. Revoking access stops future retrieval, not what recipients have already seen.";
const spaceList = { page: "spaces" };
const item = (label: string, action: MenuAction, detail?: string) => ({ label, action, detail });
const input = (title: string, label: string, action: MenuAction, back: MenuAction, value = "", multiline = false): Menu =>
	({ title, input: { label, action, value, multiline }, items: [], back });
const stamp = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clean = (s: string) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");
const brief = (s: string) => clean(s).replace(/\s+/g, " ").slice(0, 60);
const when = (s: string) => s ? s.replace("T", " ").replace(/:\d\d(?:\.\d+)?Z$/, " UTC") : "No activity yet";
function field(s = "", max = 160) {
	if (!s.trim() || s.length > max || clean(s) !== s || /[\t\n]/.test(s)) throw new Error(`Enter a single line of 1–${max} characters.`);
	return s.trim();
}
function mode(s = ""): Mode {
	if (!Object.hasOwn(modes, s)) throw new Error("Choose a publishing mode.");
	return s as Mode;
}
function level(s = ""): Level {
	if (!/^[0-3]$/.test(s)) throw new Error("Choose an access level.");
	return Number(s) as Level;
}
function describe(m: Member, space: Space) {
	return `Read: ${levels[m.read]} · Contribute: ${levels[m.contribute]} · ${m.mode ?? `default (${space.mode})`}`;
}
function activeSpace(id: string) {
	const found = spaces().find(s => s.id === id);
	if (!found) throw new Error("Space unavailable. Reopen Shared spaces.");
	return found;
}
function agentConfig(id: string) {
	const agents = loadConfig()?.agents;
	if (!agents || !Object.hasOwn(agents, id) || agents[id]!.archived) throw new Error("Bot unavailable. Refresh Bot Manager.");
	return agents[id]!;
}
function launch({ agent, id, pane, running, ownerPid }: Chat): Menu {
	return { title: "Open session", items: [], launch: { agent, id, pane, running, ownerPid } };
}
function status(c: Chat) {
	return [c.project || "No project", c.scope || "Unassigned", c.running ? "Running" : "Closed", c.current && "Selected", when(c.activityAt)].filter(Boolean).join(" · ");
}

function membership(a: MenuAction, space: Space): Menu {
	const { agent = "", page } = a;
	const back = { page: "members", space: space.id };
	const current = Object.hasOwn(space.members, agent) ? space.members[agent] : undefined;
	const revision = stamp(space);
	if (a.revision && a.revision !== revision) throw new Error("Permissions changed. Reopen Members and review the new limits.");
	if (page === "removeMember") {
		setMember(space.id, agent, null);
		return spaceMenu(back);
	}
	const m: Member = { read: level(a.read ?? String(current?.read ?? 0)), contribute: level(a.contribute ?? String(current?.contribute ?? 0)) };
	const override = a.mode ?? current?.mode;
	if (override) m.mode = mode(override);
	const draft = { page: "member", agent, space: space.id, revision, read: String(m.read), contribute: String(m.contribute), mode: m.mode ?? "" };
	const title = `${agent} in ${space.name}`;
	const limits = (key: "read" | "contribute") => levels.map((label, i) => item(label, { ...draft, [key]: String(i) }, access[i]));
	const publishing = () => [item(`Space default (${space.mode})`, { ...draft, mode: "" }, modes[space.mode]), ...Object.entries(modes).map(([key, text]) => item(key, { ...draft, mode: key }, text))];
	if (page === "limit") {
		const key = a.key === "read" ? "read" : "contribute";
		return { title: `${title} · ${key}`, back: draft, items: limits(key) };
	}
	if (page === "override") return { title, back: draft, items: publishing() };
	if (page === "saveMember") {
		agentConfig(agent);
		setMember(space.id, agent, m);
		return spaceMenu(back);
	}
	if (page === "removeCheck") return { title: `Remove ${agent} from ${space.name}?`, detail: warning, back: draft, items: [item("Remove member", { ...draft, page: "removeMember" })] };
	const pairs = Object.entries(space.members).filter(([id]) => id !== agent).map(([id, other]) => `${id}: read up to ${levels[Math.min(other.contribute, m.read)]}, share up to ${levels[Math.min(other.read, m.contribute)]}`);
	const levelChoice = (key: "read" | "contribute", label: string) => ({
		...item(`${label}: ${levels[m[key]]}`, { ...draft, page: "limit", key }),
		choice: { label, hint: access[m[key]]!, selected: m[key], options: limits(key) },
	});
	const options = publishing();
	return { title, back, detail: [current ? `Now: ${describe(current, space)}` : "Not a member yet.", `After save: ${describe(m, space)}`, ...pairs, "The item's level also limits access. Only chats created in this space participate.", warning].join("\n"), items: [
		levelChoice("read", "Read"),
		levelChoice("contribute", "Contribute"),
		{ ...item(`Publishing: ${m.mode ?? "default"}`, { ...draft, page: "override" }, modes[m.mode ?? space.mode]),
			choice: { label: "Publishing", hint: modes[m.mode ?? space.mode], selected: options.findIndex(o => o.action.mode === draft.mode), options } },
		item(current ? "Save permissions" : "Add member", { ...draft, page: "saveMember" }),
		...(current ? [item("Remove member…", { ...draft, page: "removeCheck" })] : []),
	] };
}

function spaceMenu(a: MenuAction): Menu {
	const { page, space = "", value = "" } = a;
	if (page === "spaces") return { title: "Shared spaces", detail: "Only new chats you assign participate. The legacy _shared library is separate and available to all bots. Disabling spaces does not unshare those files.", items: [
		item("New space", { page: "spaceId" }), ...spaces().map(s => item(s.name, { page: "space", space: s.id }, `${s.id} · ${s.mode} · ${Object.keys(s.members).length} members`)),
	] };
	if (page === "spaceId") return input("New space", "Space ID: start with a lowercase letter, then letters, numbers or hyphens", { page: "spaceName" }, spaceList);
	if (page === "spaceName") {
		if (!/^[a-z][a-z0-9-]{0,63}$/.test(value) || ["private", "constructor"].includes(value)) throw new Error("Choose a non-reserved lowercase space ID (up to 64 characters).");
		return input("New space", "Display name", { page: "createSpace", space: value }, { page: "spaceId" }, value);
	}
	if (page === "createSpace") createSpace(space, field(value, 120), "curated");
	const s = activeSpace(space);
	const home = { page: "space", space };
	const members = { page: "members", space };
	const feed = { page: "publications", space };
	switch (page) {
		case "createSpace": case "space": return { title: s.name, back: spaceList, detail: `${modes[s.mode]}\n${warning}`, items: [
			item("Members", members, "Read and contribution limits start off."), item("Publishing mode", { page: "mode", space }), item("Review shared items", feed, "Approve, reject or retract."),
		] };
		case "mode": return { title: `Default for ${s.name}`, back: home, detail: `Applies to members without overrides. Original excerpts always need selection.\n${warning}`, items: Object.entries(modes).map(([key, text]) => item(key, { page: "setMode", space, mode: key }, text)) };
		case "setMode": setMode(space, mode(a.mode)); return spaceMenu(home);
		case "members": {
			const agents = loadConfig()?.agents ?? {};
			const ids = new Set([...Object.keys(s.members), ...Object.keys(agents).filter(id => !agents[id]!.archived)]);
			return { title: `Members · ${s.name}`, back: home, detail: ids.size ? "Select a bot to configure access." : "Create a bot first.", items: [...ids].map(agent => item(agent, { page: "member", agent, space }, Object.hasOwn(s.members, agent) ? describe(s.members[agent]!, s) : "Not a member")) };
		}
		case "member": case "limit": case "override": case "saveMember": case "removeMember": case "removeCheck": return membership(a, s);
		case "publications": {
			const rows = publications(space).sort((x, y) => Number(y.status === "pending") - Number(x.status === "pending") || y.at.localeCompare(x.at));
			return { title: `Shared items · ${s.name}`, back: home, detail: rows.length ? "Pending items come first. Select an item for its source and full text." : "No items yet. Start a session in this space to contribute.", items: rows.map(p => item(`${p.status} · ${p.kind}`, { page: "publication", space, id: p.id }, `${p.agent} · ${when(p.at)} · ${brief(p.text)}`)) };
		}
		case "publication": case "decision": {
			const p = publications(space).find(p => p.id === a.id);
			if (!p) throw new Error("Item unavailable. Refresh shared items.");
			if (page === "decision") {
				const decision = a.decision;
				if (decision !== "approve" && decision !== "reject" && decision !== "retract") throw new Error("Choose a review action.");
				decide(p.id, decision, a.revision ?? "");
				return spaceMenu(feed);
			}
			const action = { page: "decision", space, id: p.id, revision: p.revision };
			const items = p.status === "pending" ? [item("Approve", { ...action, decision: "approve" }), item("Reject", { ...action, decision: "reject" })] : p.status === "published" ? [item("Retract", { ...action, decision: "retract" })] : [];
			if (p.kind === "finding" && (p.status === "pending" || p.status === "published")) {
				items.push(item("Edit finding", { page: "share", kind: "finding", agent: p.agent, id: p.sessionId, edit: p.id, previous: p.revision }));
			}
			const history = p.kind === "finding" ? findingHistory(p).map(old =>
				`\n\nSuperseded · ${old.status} · ${when(old.at)}\n${clean(old.text)}`).join("") : "";
			return { title: `${p.status} · ${p.kind} · ${levels[p.level]}`, back: feed, detail: `${p.agent} · ${when(p.at)}\nSession: ${p.sessionId}\nSource: ${clean(p.source)}\n\n${clean(p.text)}${history}`, items };
		}
		default: throw new Error("Unknown space action.");
	}
}

function sharing(a: MenuAction, chat: Chat, back: MenuAction): Menu {
	const { page, value = "" } = a;
	const { agent, id, scope } = chat;
	const s = activeSpace(scope);
	const m = s.members[agent];
	const required = a.kind === "topic" ? 1 : a.kind === "finding" ? 2 : a.kind === "excerpt" ? 3 : 4;
	if (chat.archived || !m || m.contribute < required) throw new Error("Contribution unavailable. Review membership and session status.");
	const action: MenuAction = { page: "preview", agent, id, kind: a.kind!, revision: stamp(s) };
	let prior = "";
	if (a.edit) {
		const previous = publications(scope).find(p => p.id === a.edit && p.agent === agent && p.sessionId === id);
		if (required !== 2 || !previous || previous.kind !== "finding" || previous.revision !== a.previous || !["pending", "published"].includes(previous.status)) {
			throw new Error("Finding changed. Reopen shared items.");
		}
		action.edit = previous.id;
		action.previous = previous.revision;
		action.source = previous.source;
		prior = previous.text;
		back = { page: "publication", space: scope, id: previous.id };
	}
	if (a.revision && a.revision !== action.revision) throw new Error("Sharing policy changed. Review the session again.");
	if (page === "share") {
		if (required === 1) return input("Public topic", "Public label, not the private session title (160 characters)", action, back, chat.topic);
		if (required === 2) return input(prior ? "Edit finding" : "Share a finding", "Finding or decision (up to 4096 characters)", { ...action, source: action.source ?? randomUUID() }, back, prior, true);
		return { title: "Select an original message", detail: "Only eligible messages appear. Review the full text before sharing.", back, items: excerpts(chat).map(e => item(brief(e.text), { ...action, source: e.id, digest: stamp(e.text) })) };
	}
	const source = required === 1 ? "topic" : action.source ?? a.source ?? "";
	const text = required === 3 ? excerpts(chat).find(e => e.id === source)?.text : required === 1 ? field(value) : value.trim();
	if (!text || (required === 3 && stamp(text) !== a.digest) || text.length > 4096 || clean(text) !== text) throw new Error("Text missing, changed or unsafe. Choose another item.");
	if (required === 1) validateTopic(agent, text);
	if (page === "publish") {
		if (required === 1) updateChat(agent, id, { topic: text });
		publish(required === 1 ? { ...chat, topic: text } : chat, required === 1 ? "activity" : required === 2 ? "finding" : "excerpt", text, source,
			action.edit ? { id: action.edit, revision: action.previous! } : undefined);
		return prior ? spaceMenu({ page: "publications", space: scope }) : chatPage(back);
	}
	const held = (m.mode ?? s.mode) === "approval";
	return { title: `Share with ${s.name}?`, detail: `${describe(m, s)}\n${warning}\n\n${text}`, back, items: [item(held ? "Submit for approval" : "Publish", { ...action, page: "publish", source, ...(required === 3 ? { digest: stamp(text) } : { value: text }) })] };
}

function colleagueMenu(a: MenuAction): Menu {
	const agent = a.agent ?? "";
	const bot = agentConfig(agent);
	const back = { page: "colleagues", agent };
	const saved = discovery(agent);
	if (!a.kind) {
		const count = (kind: string) => `${saved.filter(row => row.kind === kind).length} selected`;
		return { title: `${bot.name} · Colleagues`, detail: "Sessions in the same shared space discover each other automatically. Add exceptions for this bot only. Private and archived sessions stay hidden. Discovery shares addresses, not notes or history.", items: [
			item("Additional projects", { ...back, kind: "project" }, count("project")),
			item("Individual bots", { ...back, kind: "bot" }, count("bot")),
		] };
	}
	const kind = a.kind;
	if (kind !== "bot" && kind !== "project") throw new Error("Unknown discovery option");
	const choices = new Map<string, string>();
	for (const [id, other] of Object.entries(loadConfig()!.agents)) {
		if (id === agent || other.archived) continue;
		if (kind === "bot") choices.set(id, `${other.name} · ${id}`);
		else for (const [key, project] of Object.entries(other.projects)) {
			const root = projectRoot(project.path);
			if (!choices.has(root)) choices.set(root, key);
		}
	}
	const selected = new Set(saved.filter(row => row.kind === kind).map(row => row.target));
	for (const key of selected) if (!choices.has(key)) choices.set(key, `Unavailable · ${key}`);
	if (a.target) {
		if (!choices.has(a.target) || (a.enable === "yes") === selected.has(a.target)) throw new Error("Choices changed. Reopen Colleagues.");
		setDiscovery(agent, kind, a.target, a.enable === "yes");
		if (a.enable === "yes") selected.add(a.target);
		else selected.delete(a.target);
	}
	const project = kind === "project";
	return { title: `${bot.name} · ${project ? "Additional projects" : "Individual bots"}`, back,
		detail: choices.size ? `${project ? "Include bots working in the selected checkout." : "Include the selected bot across projects."} Changes save immediately. Removing an exception leaves other matches in place.` : `No other ${project ? "projects" : "bots"} available.`,
		items: Array.from(choices, ([target, label]) => {
			const active = selected.has(target);
			return item(`${active ? "Remove" : "Add"} ${label}`, { ...back, kind, target, enable: active ? "no" : "yes" }, project ? target : undefined);
		}) };
}

function chatPage(a: MenuAction): Menu {
	const { agent = "", id = "", page, value = "" } = a;
	const config = agentConfig(agent);
	const list = { page: "sessions", agent };
	const back = { page: "chat", agent, id };
	const archived = { page: "archived", agent };
	if (page === "sessions" || page === "archived") {
		const hidden = page === "archived";
		const chats = sessions(agent).filter(c => c.archived === hidden).sort((x, y) => y.activityAt.localeCompare(x.activityAt));
		// Native time-ordered UUIDs can share their entire first group for minutes.
		const items = chats.map(c => item(c.title || c.id, { ...back, id: c.id }, `${status(c)} · ${c.id.slice(-8)}`));
		if (!hidden) { items.unshift(item("New session", { page: "project", agent })); items.push(item("Archived sessions", archived)); }
		items.push(item("Refresh", hidden ? archived : list));
		return { title: `${config.name} · ${hidden ? "Archived sessions" : "Sessions"}`, detail: chats.length ? undefined : hidden ? "No archived sessions." : "Start a session to choose its project and privacy.", back: hidden ? list : undefined, items };
	}
	if (page === "resume" || page === "newNow") {
		const project = selectedProject(agent);
		return launch(page === "resume" ? resumeChat(agent, project) : createChat(agent, project, "New session", ""));
	}
	if (page === "project" || page === "scope" || page === "title" || page === "create") {
		const projects = Object.keys(config.projects).sort();
		if (page === "project" && projects.length > 1) return { title: "Choose a project", back: list, items: projects.map(project => item(project, { page: "scope", agent, project })) };
		const project = a.project ?? projects[0] ?? "";
		if (projects.length ? !projects.includes(project) : project) throw new Error("Choose a configured project.");
		const scopeMenu = { page: "scope", agent, project };
		const choose = { page: "title", agent, project };
		if (page === "scope" || page === "project") {
			let available: Space[] = [];
			let detail = "Choose once. Start another session to change sharing.";
			try { available = spaces().filter(s => Object.hasOwn(s.members, agent)); }
			catch (error) { detail += `\nShared spaces unavailable: ${(error as Error).message}`; }
			return { title: `New session · ${project || "No project"}`, detail, back: projects.length > 1 ? { page: "project", agent } : list, items: [
				item("Unassigned", { ...choose, scope: "" }, "Ordinary memory across this bot’s unassigned chats."),
				item("Private", { ...choose, scope: "private" }, "Keep history and notes out of other chats."),
				...available.map(s => item(s.name, { ...choose, scope: s.id, revision: stamp(s) }, `${s.id} · ${describe(s.members[agent]!, s)}`)),
			] };
		}
		const scope = a.scope ?? "";
		const space = scope && scope !== "private" ? activeSpace(scope) : undefined;
		if (space && (!Object.hasOwn(space.members, agent) || stamp(space) !== a.revision)) throw new Error("Membership changed. Choose sharing again.");
		if (page === "title") {
			const m = space?.members[agent];
			const detail = space && m ? `${describe(m, space)}\n${modes[m.mode ?? space.mode]}\n${warning}\n` : "";
			return input(`New session · ${space?.name || scope || "Unassigned"}`, `${detail}Session title (not a public topic)`, { ...a, page: "create" }, scopeMenu);
		}
		return launch(createChat(agent, project, field(value), scope));
	}
	const c = session(agent, id);
	if (!c) throw new Error("Session unavailable. Refresh Sessions.");
	switch (page) {
		case "chat": {
			const items = c.archived ? [item("Restore session", { ...back, page: "restore" })] : [item(c.running ? "Focus session" : "Open session", { ...back, page: "open" }), item("Rename", { ...back, page: "rename" }), item("Archive session", { ...back, page: "archiveCheck" })];
			const s = c.scope && c.scope !== "private" ? spaces().find(s => s.id === c.scope) : undefined;
			const m = s?.members[agent];
			if (s && !c.archived) {
				const share = { page: "share", agent, id };
				if (m?.contribute) items.push(item("Set public topic", { ...share, kind: "topic" }));
				if (m && m.contribute >= 2) items.push(item("Share a finding", { ...share, kind: "finding" }));
				if (m && m.contribute >= 3) items.push(item("Select an excerpt", { ...share, kind: "excerpt" }));
			}
			return { title: c.title || c.id, detail: [status(c), c.id, s && (m ? describe(m, s) : "Not a member"), c.topic && `Public topic: ${c.topic}`].filter(Boolean).join("\n"), items, back: c.archived ? archived : list };
		}
		case "open": selectChat(agent, id); return launch(c);
		case "rename": return input("Rename session", "Session title", { ...back, page: "saveTitle" }, back, c.title);
		case "saveTitle": updateChat(agent, id, { title: field(value) }); return chatPage(back);
		case "archiveCheck": return { title: `Archive ${c.title}?`, detail: "Hide this session from automatic awareness. History stays intact and running work continues. The bot remains active.", back, items: [item("Confirm archive", { ...back, page: "archive" })] };
		case "archive": case "restore": updateChat(agent, id, { archived: page === "archive" }); return chatPage(list);
		case "share": case "preview": case "publish": return sharing(a, c, back);
		default: throw new Error("Unknown session action.");
	}
}

/** The clients render the same host-issued actions. No policy, transcripts or drafts in launch URLs. */
export async function chatMenu(action: MenuAction): Promise<Menu> {
	if (!action?.page || Object.values(action).some(v => typeof v !== "string")) throw new Error("Invalid menu action.");
	if (action.page === "colleagues") return colleagueMenu(action);
	return ["spaces", "spaceId", "spaceName", "createSpace", "space", "mode", "setMode", "members", "member", "limit", "override", "saveMember", "removeMember", "removeCheck", "publications", "publication", "decision"].includes(action.page) ? spaceMenu(action) : chatPage(action);
}
