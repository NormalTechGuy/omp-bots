export interface Chat {
	agent: string;
	id: string;
	project: string;
	scope: string;
	title: string;
	archived: boolean;
	activityAt: string;
	observedAt?: string;
	summary?: string;
	file?: string;
	topic?: string;
	current?: boolean;
	running?: boolean;
	ownerPid?: number;
	pane?: string;
	startedAt?: string;
	endedAt?: string;
}

export type Mode = "curated" | "automatic" | "approval";
export type Level = 0 | 1 | 2 | 3;
export interface Member { read: Level; contribute: Level; mode?: Mode }
export interface Space { id: string; name: string; mode: Mode; members: Record<string, Member> }
export interface Publication {
	id: string;
	space: string;
	agent: string;
	sessionId: string;
	level: Level;
	kind: "activity" | "finding" | "excerpt" | "summary";
	text: string;
	source: string;
	at: string;
	status: "pending" | "published" | "rejected" | "retracted";
	revision: string;
}

export type MenuAction = Record<string, string>;
export interface Menu {
	title: string;
	detail?: string;
	items: {
		label: string; detail?: string; action: MenuAction;
		choice?: { label: string; hint: string; selected: number; options: { label: string; action: MenuAction }[] };
	}[];
	back?: MenuAction;
	launch?: { agent: string; id: string; pane?: string; running?: boolean; ownerPid?: number };
	input?: { label: string; value: string; action: MenuAction; multiline?: boolean };
}
