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
}
export interface Draft {
	mode: Mode;
	source?: string;
	revision: string;
	fields: Field[];
}
export interface Message { role: "user" | "assistant"; text: string }
export type Request =
	| { op: "list" }
	| { op: "models"; source?: string }
	| { op: "draft"; mode: Mode; source?: string }
	| { op: "save"; draft: Draft }
	| { op: "archive" | "restore"; id: string; revision: string }
	| { op: "ai"; messages: Message[] };
export interface Result {
	models?: string[];
	bots?: { id: string; name: string; archived: boolean }[];
	templates?: { id: string; name: string }[];
	revision?: string;
	draft?: Draft;
	question?: string;
	saved?: string;
}
