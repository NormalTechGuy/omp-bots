import type { AgentConfig } from "../core/types";

const readOnly = ["read", "grep", "glob", "brain_search", "brain_recall"];
/** Undefined leaves the native tool set alone. The call hook also checks late registrations. */
export function allowedTools(agent?: Pick<AgentConfig, "preset" | "tools">): readonly string[] | undefined {
	switch (agent?.preset) {
		case "conversation": return [];
		case "read-only": return readOnly;
		case "custom": return agent.tools ?? [];
		case undefined: case "assisted": case "autonomous": return undefined;
		default: return [];
	}
}
