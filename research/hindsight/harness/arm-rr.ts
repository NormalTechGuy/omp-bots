/**
 * Arms `B.rr` and `B.rr-generic` (design v2 §3.1, §2 M1/M2): arm A (production
 * index and search, frozen paired caps, resolver on) with the reranker
 * experiment. Settings come from the run config, frozen on dev in
 * `P/prereg/params.json` (package 2d); the factory refuses a config without them.
 *
 *   config.rerank    { candidates: N, datePrefix?, timeoutMs?, auto?: { mode, threshold, candidates?, minCosine?, minShare? } }
 *   config.reranker  { modelDir?, threads? (4), batch? (4), arena? (true), maxTokens? }
 *
 *   B.rr          hs-rerank-1 int8 ONNX (P/models/hs-rerank-1), pair cap 8,192 unless set
 *   B.rr-generic  cross-encoder/ms-marco-MiniLM-L6-v2 ONNX (P/models/ms-marco-MiniLM-L6-v2), pair cap 512
 *
 * The reranker runs in the harness process (OnnxReranker); retrieval results
 * do not depend on the runtime (worker and GPU options are measured separately
 * by rerank-bench.ts). Every reranker call's RerankEvent goes to
 * `<runDir>/arm/rerank-events.jsonl`, so fallbacks are counted per run.
 */

import * as path from "node:path";
import { OnnxReranker } from "../../../src/brain/rerank";
import type { RerankExperiment } from "../../../src/core/types";
import { appendPrivate, ensurePrivateDir, privatePath } from "../tools/paths";
import { registerArm } from "./arm";
import { armEmbedder, frozenCaps, ProductionArm, type ProductionArmOptions } from "./arm-a";
import type { ArmContext } from "./types";

type RerankConfig = Omit<RerankExperiment, "reranker" | "text" | "onEvent">;
interface RerankerConfig {
	modelDir?: string;
	threads?: number;
	batch?: number;
	arena?: boolean;
	maxTokens?: number;
}

/** ProductionArm that also releases its reranker. */
class RerankArm extends ProductionArm {
	readonly #rr: OnnxReranker;
	constructor(o: ProductionArmOptions, rr: OnnxReranker) {
		super(o);
		this.#rr = rr;
	}
	override async close(): Promise<void> {
		await super.close();
		await this.#rr.close();
	}
}

function factory(id: "B.rr" | "B.rr-generic", defaults: { model: string; maxTokens: number }) {
	return async (ctx: ArmContext) => {
		const cfg = ctx.config.rerank as RerankConfig | undefined;
		if (!cfg || !((cfg.candidates ?? 0) > 0 || cfg.auto)) throw new Error(`arm ${id}: config.rerank sets neither candidates nor auto (${JSON.stringify(cfg)})`);
		const r = (ctx.config.reranker ?? {}) as RerankerConfig;
		const modelDir = r.modelDir ?? privatePath("models", defaults.model);
		const reranker = new OnnxReranker({ modelDir, threads: r.threads ?? 4, batch: r.batch ?? 4, arena: r.arena ?? true, maxTokens: r.maxTokens ?? defaults.maxTokens });
		const dir = ensurePrivateDir(path.join(ctx.runDir, "arm"));
		const events = path.join(dir, "rerank-events.jsonl");
		const rerank: RerankExperiment = { ...cfg, reranker, text: () => undefined, onEvent: e => appendPrivate(events, `${JSON.stringify(e)}\n`) };
		return new RerankArm({ id, dir, embedder: armEmbedder(ctx), caps: frozenCaps(ctx), overfetch: true, experiments: { rerank } }, reranker);
	};
}

registerArm({
	id: "B.rr",
	description: "A + M1 reranked manual search (+ M2 gate in auto mode) with hs-rerank-1 (config.rerank / config.reranker, frozen on dev)",
	resolver: true,
	llmIngest: false,
	factory: factory("B.rr", { model: "hs-rerank-1", maxTokens: 8192 }),
});

registerArm({
	id: "B.rr-generic",
	description: "B.rr with the generic cross-encoder ms-marco-MiniLM-L6-v2 on the identical pools (diagnostic)",
	resolver: true,
	llmIngest: false,
	factory: factory("B.rr-generic", { model: "ms-marco-MiniLM-L6-v2", maxTokens: 512 }),
});
