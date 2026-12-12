/**
 * Arm registry (design v2 §3.1). Packages register their arms here
 * (`registerArm`) from their own modules; the runner looks them up by id.
 * Each spec says whether the authority resolver applies (every arm except
 * `A.prod` and `C.native`) and the excerpt size (`A.x1600`: 1,600).
 *
 * Registered here: `F`, the floor arm (empty bundle).
 */

import type { ArmContext, ArmFactory, MemoryArm } from "./types";

export interface ArmSpec {
	id: string;
	description: string;
	/** Apply the authority resolver (§3.3). False only for A.prod and C.native. */
	resolver: boolean;
	/** Excerpt characters for the renderer (default 400, production). */
	excerptChars?: number;
	/** Arm uses model calls at ingest (for the manifest and the ledger purpose). */
	llmIngest: boolean;
	factory: ArmFactory;
}

const registry = new Map<string, ArmSpec>();

export function registerArm(spec: ArmSpec): void {
	if (registry.has(spec.id)) throw new Error(`arm already registered: ${spec.id}`);
	registry.set(spec.id, spec);
}

export function getArm(id: string): ArmSpec {
	const spec = registry.get(id);
	if (!spec) throw new Error(`unknown arm: ${id} (registered: ${[...registry.keys()].join(", ")})`);
	return spec;
}

export function listArms(): ArmSpec[] {
	return [...registry.values()];
}

/** Floor arm F: never returns candidates; state-free. */
export class FloorArm implements MemoryArm {
	readonly id = "F";
	readonly config: Record<string, unknown> = {};
	async ingest(): Promise<void> {}
	async settle() {
		return { ok: true, failed: 0, pending: 0 };
	}
	async candidates() {
		return [];
	}
	async snapshot(): Promise<void> {}
	async restore(): Promise<void> {}
	async close(): Promise<void> {}
}

registerArm({
	id: "F",
	description: "empty bundle (floor)",
	resolver: true,
	llmIngest: false,
	factory: async (_ctx: ArmContext) => new FloorArm(),
});
