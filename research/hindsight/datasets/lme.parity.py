"""Embedding parity, step 2 (design v2 §3.4, §4.1 "Embeddings").

    P/venv/bin/python research/hindsight/datasets/lme.parity.py

Reads P/d1-lme/parity/texts.json and omp.f32 (production's omp worker, written
by lme.parity-omp.ts) and embeds the same texts with:

  gpu-st-fp32  research GPU encoder: sentence-transformers BAAI/bge-base-en-v1.5,
               CUDA, float32, production's query prefix and 2,000-char cut
  gpu-st-fp16  the same in float16
  hs-local     Hindsight 1.3.2 `LocalSTEmbeddings` (provider "local") with
               BAAI/bge-base-en-v1.5: encode_query / encode_documents as Hindsight
               calls them (prefix only if the model config declares one)
  hs-local-prompt  the same with HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL pointing at
               P/models/bge-base-en-v1.5-query-prompt: the same weights (symlinks)
               with config_sentence_transformers.json declaring production's
               query prompt, which encode_query applies
  hs-onnx-q    Hindsight 1.3.2 `OnnxEmbeddings` (provider "onnx") on the very ONNX
               file omp's worker loads (Qdrant bge-base-en-v1.5-onnx-Q), CLS
               pooling, query prefix = production's, CPU

Per encoder and role: cosine to the omp vector per text (mean, min, p05), and
per query the top-10 overlap with omp's top-10 over the ranking haystack.
Pass rule for the D1 cache (§4.1): mean cosine >= 0.995 per role and top-10
overlap >= 9/10 on >= 90 % of queries. Hindsight rule (§3.4): query mean
cosine < 0.99 -> configure Hindsight's query prompt if its config allows.
Writes P/d1-lme/parity/parity.json.
"""

import asyncio
import json
import os
import pathlib
import sys
import time

import numpy as np

P = pathlib.Path(os.environ.get("HSR_PRIVATE_ROOT", pathlib.Path.home() / ".local/state/omp-bots-research")).resolve()
R = pathlib.Path(__file__).resolve().parents[3]
D = P / "d1-lme" / "parity"
OMP_ONNX_DIR = pathlib.Path.home() / ".omp/cache/fastembed/Qdrant_bge-base-en-v1.5-onnx-Q"
ST_MODEL = "BAAI/bge-base-en-v1.5"
QUERY_PREFIX = "Represent this sentence for searching relevant passages: "  # src/embed/omp-worker.ts
MAX_TEXT_CHARS = 2000  # src/embed/omp-worker.ts
THREADS = int(os.environ.get("HSR_THREADS", "8"))


def private(p: pathlib.Path) -> pathlib.Path:
    real = p.resolve()
    if not real.is_relative_to(P) or real == P or real.is_relative_to(R):
        raise SystemExit(f"refused: {p} is not a private path")
    return real


def unit(v: np.ndarray) -> np.ndarray:
    return v / np.linalg.norm(v, axis=1, keepdims=True)


def model_inputs(texts: list[str], role: str) -> list[str]:
    return [(QUERY_PREFIX if role == "query" else "") + t[:MAX_TEXT_CHARS] for t in texts]


def st_encoder(dtype: str):
    import torch
    from sentence_transformers import SentenceTransformer

    model = SentenceTransformer(ST_MODEL, device="cuda")
    model.max_seq_length = 512
    if dtype == "fp16":
        model.half()

    def enc(texts: list[str], role: str) -> np.ndarray:
        with torch.inference_mode():
            return model.encode(model_inputs(texts, role), batch_size=64, convert_to_numpy=True, normalize_embeddings=True, show_progress_bar=False)

    meta = {"device": "cuda", "dtype": dtype, "max_seq_length": model.max_seq_length, "prefix": "production query prefix", "cut": MAX_TEXT_CHARS}
    return enc, meta


def hs_local(model_name: str = ST_MODEL):
    from hindsight_api.engine.embeddings import LocalSTEmbeddings

    e = LocalSTEmbeddings(model_name=model_name, max_concurrent=1)
    asyncio.run(e.initialize())

    def enc(texts: list[str], role: str) -> np.ndarray:
        cut = [t[:MAX_TEXT_CHARS] for t in texts]
        f = e.encode_query if role == "query" else e.encode_documents
        return np.asarray(asyncio.run(f(cut)), dtype=np.float32)

    m = e._model
    meta = {
        "device": e._device_type,
        "max_seq_length": m.max_seq_length,
        "prompts": getattr(m, "prompts", None),
        "default_prompt_name": getattr(m, "default_prompt_name", None),
        "normalize_module": any(type(x).__name__ == "Normalize" for x in m),
        "cut": MAX_TEXT_CHARS,
        "model": model_name if model_name == ST_MODEL else str(pathlib.Path(model_name).relative_to(P)),
    }
    return enc, meta


def hs_onnx():
    from hindsight_api.engine.embeddings import OnnxEmbeddings

    e = OnnxEmbeddings(
        model_id=ST_MODEL,
        model_path=str(OMP_ONNX_DIR / "model_optimized.onnx"),
        tokenizer_name_or_path=str(OMP_ONNX_DIR),
        max_tokens=512,
        pooling="cls",
        normalize=True,
        query_prefix=QUERY_PREFIX,
        passage_prefix="",
        device="cpu",
    )
    asyncio.run(e.initialize())

    def enc(texts: list[str], role: str) -> np.ndarray:
        cut = [t[:MAX_TEXT_CHARS] for t in texts]
        f = e.encode_query if role == "query" else e.encode_documents
        return np.asarray(asyncio.run(f(cut)), dtype=np.float32)

    meta = {"device": "cpu", "file": "Qdrant_bge-base-en-v1.5-onnx-Q/model_optimized.onnx", "pooling": "cls", "max_tokens": 512, "cut": MAX_TEXT_CHARS}
    return enc, meta


def stats(x: np.ndarray) -> dict:
    return {"mean": round(float(x.mean()), 6), "min": round(float(x.min()), 6), "p05": round(float(np.percentile(x, 5)), 6), "n": int(x.size)}


def main() -> None:
    texts = json.loads(private(D / "texts.json").read_text())
    docs = [d["text"] for d in texts["docs"]]
    queries = [q["text"] for q in texts["queries"]]
    hay = [d["text"] for d in texts["haystack"]]
    omp = np.fromfile(private(D / "omp.f32"), dtype=np.float32).reshape(-1, 768)
    nd, nq = len(docs), len(queries)
    ref = {"document": unit(omp[:nd]), "query": unit(omp[nd : nd + nq]), "haystack": unit(omp[nd + nq :])}
    assert ref["haystack"].shape[0] == len(hay)
    ref_top = np.argsort(-(ref["query"] @ ref["haystack"].T), axis=1, kind="stable")[:, :10]

    snap = sorted((P / "models/hf/hub/models--BAAI--bge-base-en-v1.5/snapshots").iterdir())
    out = {
        "omp": {"model": texts["model"], "file": "Qdrant_bge-base-en-v1.5-onnx-Q/model_optimized.onnx (fastembed, quantized)", "rankingHaystackTurns": len(hay)},
        "stRevision": snap[-1].name if snap else None,
        "lengths": {
            "docsOver2000": sum(len(t) > MAX_TEXT_CHARS for t in docs),
            "queriesOver2000": sum(len(t) > MAX_TEXT_CHARS for t in queries),
            "hayOver2000": sum(len(t) > MAX_TEXT_CHARS for t in hay),
        },
        "encoders": {},
    }
    which = sys.argv[1:] or ["gpu-st-fp32", "gpu-st-fp16", "hs-local", "hs-local-prompt", "hs-onnx-q"]
    builders = {"gpu-st-fp32": lambda: st_encoder("fp32"), "gpu-st-fp16": lambda: st_encoder("fp16"), "hs-local": hs_local, "hs-local-prompt": lambda: hs_local(str(P / "models/bge-base-en-v1.5-query-prompt")), "hs-onnx-q": hs_onnx}
    for name in which:
        t0 = time.perf_counter()
        enc, meta = builders[name]()
        load = time.perf_counter() - t0
        t1 = time.perf_counter()
        dv = unit(enc(docs, "document"))
        doc_s = time.perf_counter() - t1
        qv = unit(enc(queries, "query"))
        hv = unit(enc(hay, "document"))
        top = np.argsort(-(qv @ hv.T), axis=1, kind="stable")[:, :10]
        overlap = np.array([len(set(a) & set(b)) for a, b in zip(top, ref_top)])
        cos = {"document": (dv * ref["document"]).sum(1), "query": (qv * ref["query"]).sum(1), "haystack": (hv * ref["haystack"]).sum(1)}
        res = {
            "meta": meta,
            "loadSeconds": round(load, 2),
            "docsPerSecond": round(nd / doc_s, 1),
            "cosineToOmp": {k: stats(v) for k, v in cos.items()},
            "top10Overlap": {"mean": round(float(overlap.mean()), 3), "share>=9": round(float((overlap >= 9).mean()), 3), "hist": np.bincount(overlap, minlength=11).tolist()},
        }
        res["passesD1Rule"] = bool(
            cos["document"].mean() >= 0.995 and cos["query"].mean() >= 0.995 and cos["haystack"].mean() >= 0.995 and (overlap >= 9).mean() >= 0.9
        )
        out["encoders"][name] = res
        print(name, json.dumps(res), flush=True)
        del enc
        try:
            import torch

            torch.cuda.empty_cache()
        except Exception:
            pass
    prev = private(D / "parity.json")
    merged = json.loads(prev.read_text()) if prev.exists() else {}
    merged.update({k: v for k, v in out.items() if k != "encoders"})
    merged.setdefault("encoders", {}).update(out["encoders"])
    merged["at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    prev.write_text(json.dumps(merged, indent=1) + "\n")


if __name__ == "__main__":
    os.umask(0o077)
    import torch

    torch.set_num_threads(THREADS)
    main()
