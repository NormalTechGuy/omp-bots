/**
 * Parameter schemas of the brain tools, built with omp's zod-compatible
 * builder (`pi.zod`), and their inferred types. omp validates a call's
 * arguments against `parameters` before `execute` runs; `registerTool`'s
 * `Static<>` cannot see zod's inferred type, so `execute` receives `unknown`
 * and narrows it to the interface written next to each schema (keep the two
 * in step).
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { MEMORY_KINDS, type MemoryBasis, type MemoryKind } from "../core/types";

type Z = ExtensionAPI["zod"];

export const searchParams = (z: Z) =>
	z.object({
		query: z.string().describe("What to look for, in plain words or exact identifiers"),
		sources: z
			.array(z.enum(["memory", "notes", "sessions", "docs", "directory", "shared"]))
			.optional()
			.describe("Limit to these sources (default all)"),
		sessionId: z.string().optional().describe("Limit to this conversation ID from the directory"),
		project: z.string().optional().describe("Limit to this project ID, or an empty string for projectless chats"),
		space: z.string().optional().describe("Search publications in the current named space only"),
		peersOnly: z.boolean().optional().describe("Exclude this bot's own publications from shared results (default: include all authorized publications)"),
		offset: z.number().int().min(0).optional().describe("Skip this many directory or shared results when listing"),
		includeHistory: z.boolean().optional().describe("Also return superseded, withdrawn and candidate memories"),
		limit: z.number().int().min(1).max(30).optional(),
	});
export interface SearchParams {
	query: string;
	sources?: ("memory" | "notes" | "sessions" | "docs" | "directory" | "shared")[];
	sessionId?: string;
	project?: string;
	space?: string;
	peersOnly?: boolean;
	offset?: number;
	includeHistory?: boolean;
	limit?: number;
}

export const recallParams = (z: Z) =>
	z.object({
		ref: z.string().describe("A ref from brain_search or a pointer such as t:3f9a2c1b"),
		offset: z.number().int().min(0).optional(),
	});
export interface RecallParams {
	ref: string;
	offset?: number;
}

export const rememberParams = (z: Z) =>
	z.object({
		statement: z.string().min(3).describe("The memory itself, self-contained"),
		kind: z.enum(MEMORY_KINDS),
		scope: z.enum(["project", "all"]).describe("project: only this project; all: holds across projects (e.g. owner preferences)"),
		basis: z.enum(["owner-explicit", "owner-confirmed", "observed"]),
		why: z.string().optional().describe("The reason, in the owner's terms when they gave one"),
		quote: z.string().optional().describe("The owner's exact words, when they said it"),
		supersedes: z.array(z.string()).optional().describe("Refs or titles of memories this one replaces"),
		about: z.array(z.string()).optional().describe("Names of things it is about (components, people, agents); become links"),
	});
export interface RememberParams {
	statement: string;
	kind: MemoryKind;
	scope: "project" | "all";
	basis: MemoryBasis;
	why?: string;
	quote?: string;
	supersedes?: string[];
	about?: string[];
}

export const updateParams = (z: Z) =>
	z.object({
		ref: z.string().describe("Memory ref, id or title"),
		action: z.enum(["correct", "withdraw", "activate", "conflict", "reject"]),
		statement: z.string().optional().describe("New statement (correct only)"),
		why: z.string().optional(),
		reason: z.string().optional().describe("Why the state changes"),
	});
export interface UpdateParams {
	ref: string;
	action: "correct" | "withdraw" | "activate" | "conflict" | "reject";
	statement?: string;
	why?: string;
	reason?: string;
}
