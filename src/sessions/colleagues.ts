import { expandHome, loadConfig, realOrResolved } from "../core/config";
import { contacts, session } from "./registry";
import { discovery, spaces } from "./spaces";
import type { Chat } from "./types";

// Project IDs are local to a bot. Two bots can give one checkout different
// names, or use the same name for completely unrelated checkouts.
export function projectRoot(path: string) {
	return realOrResolved(expandHome(path));
}

export interface Colleague {
	agent: string;
	name: string;
	id: string;
	project: string;
	pid: number;
}

export function colleagues(chat: Chat): Colleague[] {
	if (chat.scope === "private") return [];
	const config = loadConfig();
	const self = config?.agents[chat.agent];
	if (!config || !self || self.archived) return [];
	const exceptions = discovery(chat.agent);
	const space = chat.scope ? spaces().find(s => s.id === chat.scope && Object.hasOwn(s.members, chat.agent)) : undefined;
	if (!space && !exceptions.length) return [];
	const current = session(chat.agent, chat.id);
	if (!current || current.archived || current.scope !== chat.scope) return [];
	const projects = new Set(exceptions.filter(e => e.kind === "project").map(e => e.target));
	const bots = new Set(exceptions.filter(e => e.kind === "bot").map(e => e.target));
	const result: Colleague[] = [];
	for (const [agent, bot] of Object.entries(config.agents)) {
		if (agent === chat.agent || bot.archived) continue;
		const member = space && Object.hasOwn(space.members, agent);
		const allowed = bots.has(agent);
		if (!member && !allowed && !projects.size) continue;
		for (const peer of contacts(agent)) {
			if (!allowed && !(member && peer.scope === chat.scope)) {
				const project = bot.projects[peer.project];
				if (!projects.size || !project?.path || !projects.has(projectRoot(project.path))) continue;
			}
			result.push({ agent, name: bot.name, id: peer.id, project: peer.project, pid: peer.ownerPid });
		}
	}
	return result;
}
