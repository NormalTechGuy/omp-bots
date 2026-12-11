/** Day-1 proof (not shipped): omp's own local embedding runtime is reachable from an extension. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import * as fs from "node:fs";

export default function embedProof(pi: ExtensionAPI) {
	pi.registerCommand("embed-proof", {
		description: "embedding proof",
		handler: async (_args, ctx) => {
			const t0 = performance.now();
			const docs = [
				"Code review always goes to a different model family than the author.",
				"The Harvester migration item waits until the owner moves everything to the cluster.",
				"Use progressive disclosure: a short root AGENTS.md plus one per subsystem.",
			];
			const model = await mnemopiEmbedClient.initialize("fast-bge-small-en-v1.5", undefined);
			const run = async (texts: string[]) => { const rows: number[][] = []; for await (const b of model!.embed(texts)) rows.push(...b); return rows.map(r => new Float32Array(r)); };
			const tInit = performance.now();
			const d = model ? await run(docs) : null;
			const t1 = performance.now();
			const q = model ? (await run(["Represent this sentence for searching relevant passages: why did we stop letting Claude review Claude's code?"]))[0] : null;
			const t2 = performance.now();
			const cos = (a: Float32Array, b: Float32Array) => { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; } return s / Math.sqrt(na*nb); };
			const out = { model: "fast-bge-small-en-v1.5", initMs: Math.round(tInit - t0), rows: d?.length ?? null, dim: d?.[0]?.length ?? null,
				docMs: Math.round(t1 - t0), queryMs: Math.round(t2 - t1),
				scores: d && q ? d.map(v => v ? +cos(v as Float32Array, q as Float32Array).toFixed(3) : null) : null };
			fs.writeFileSync("/tmp/proof/embed.json", JSON.stringify(out, null, 2));
			ctx.ui.notify(JSON.stringify(out), "info");
		},
	});
}
