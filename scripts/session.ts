import { AlreadyOpen, idFromFile, legacyLocked, reserveChat, selectedChat, selectedProject, session, sessions } from "../src/sessions/registry";

// `pid` is the shell that will exec omp, not this short-lived helper.
const [op, agent = "", project = "", id = "", file = "", fresh, pid, label] = process.argv.slice(2);
try {
	if (op === "list") {
		console.log(JSON.stringify(sessions(agent).filter(chat => chat.project === project).map(chat => ({ ...chat, sessionId: chat.id }))));
	} else {
		// Tern appends --restore after a restart. Its file, not the command's
		// original --session or --new, names the conversation after a switch.
		const journalId = file ? idFromFile(file) : undefined;
		const target = file ? journalId ?? file : id;
		const row = target ? session(agent, target) : undefined;
		if (id && !file && !row) throw new Error(`Unknown session ${id}`);
		if (op === "project") {
			if (!file && project && row && row.project !== project) throw new Error(`Session ${row.id} belongs to project ${row.project}`);
			console.log(row?.project ?? (project || (id && session(agent, id)?.project) || selectedProject(agent)));
		} else if (op === "status") {
			const chat = row ?? selectedChat(agent, project);
			console.log(JSON.stringify({ sessionId: chat?.id ?? null, sessionFile: chat?.file ?? null,
				running: !!chat?.running || legacyLocked(agent, project), pane: chat?.pane, ownerPid: chat?.ownerPid }));
		} else if (op === "reserve") {
			if (file && !row && !journalId) {
				// Native OMP resolves external paths and abbreviated resume targets;
				// its lease and session_start hook bind the resolved identity.
				if (legacyLocked(agent, project)) throw new AlreadyOpen("Legacy project lock held");
			} else {
				console.log(reserveChat(agent, project, target, fresh === "1", Number(pid), file));
			}
		} else throw new Error("Invalid session operation");
	}
} catch (e) {
	if (e instanceof AlreadyOpen) {
		console.error(`${label} is already running for project ${project || "(none)"}. ${e.message}. Open its existing pane instead.`);
		process.exit(3);
	}
	console.error(`omp-bots: ${(e as Error).message}`);
	process.exit(1);
}
