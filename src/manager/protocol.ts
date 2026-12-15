import type { Menu, MenuAction } from "../sessions/types";

export type Mode = "new" | "edit" | "duplicate" | "template" | "fromTemplate";
export interface Field {
	key: string;
	label: string;
	group: string;
	value: string;
	kind: "text" | "multiline" | "choice" | "json";
	options?: string[];
	hint?: string;
	readonly?: boolean;
	defaults?: Record<string, unknown>;
	rerankDefaults?: Record<string, string | number>;
	existingKeys?: string[];
}
export interface Draft {
	mode: Mode;
	source?: string;
	revision: string;
	fields: Field[];
}
export interface Message { role: "user" | "assistant"; text: string }
export type Request =
	| { op: "menu"; action: MenuAction }
	| { op: "list" }
	| { op: "models"; source?: string; linkModels?: boolean }
	| { op: "draft"; mode: Mode; source?: string }
	| { op: "save"; draft: Draft }
	| { op: "archive" | "restore"; id: string; revision: string }
	| { op: "ai"; messages: Message[] };
export interface Result {
	menu?: Menu;
	models?: string[];
	bots?: { id: string; name: string; archived: boolean; preset: string }[];
	defaultAgent?: string;
	templates?: { id: string; name: string }[];
	revision?: string;
	draft?: Draft;
	question?: string;
	saved?: string;
}
