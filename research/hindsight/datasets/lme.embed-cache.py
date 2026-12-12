"""Build the D1 vector cache (design v2 §4.1 "Embeddings").

    P/venv/bin/python research/hindsight/datasets/lme.embed-cache.py <encoder>

<encoder> is one of lme.parity.py's encoders and must have passed the D1
parity rule in P/d1-lme/parity/parity.json (refused otherwise). Reads
P/d1-lme/vectors/inputs.jsonl (exact model inputs, written by
`lme.embed-cache.ts inputs`; the prefix and cut are already applied, so the
encoder here gets the inputs verbatim) and writes
P/d1-lme/vectors/cache.sqlite: vectors(key = sha256(input), role, vec float32
768, normalized). Resumable: keys already present are skipped.
"""

import importlib.util
import json
import os
import pathlib
import sqlite3
import sys
import time

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("lme_parity", HERE / "lme.parity.py")
parity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(parity)

CHUNK = 2048


def raw_encoder(name: str):
    """The parity encoder, fed exact model inputs (no second prefix or cut)."""
    if name.startswith("gpu-st-"):
        import torch
        from sentence_transformers import SentenceTransformer

        model = SentenceTransformer(parity.ST_MODEL, device="cuda")
        model.max_seq_length = 512
        if name.endswith("fp16"):
            model.half()

        def enc(inputs: list[str]) -> np.ndarray:
            with torch.inference_mode():
                return model.encode(inputs, batch_size=64, convert_to_numpy=True, normalize_embeddings=True, show_progress_bar=False)

        return enc
    if name == "hs-onnx-q":
        import asyncio

        from hindsight_api.engine.embeddings import OnnxEmbeddings

        e = OnnxEmbeddings(
            model_id=parity.ST_MODEL,
            model_path=str(parity.OMP_ONNX_DIR / "model_optimized.onnx"),
            tokenizer_name_or_path=str(parity.OMP_ONNX_DIR),
            max_tokens=512,
            pooling="cls",
            normalize=True,
            query_prefix="",
            passage_prefix="",
            device="cpu",
        )
        asyncio.run(e.initialize())
        return lambda inputs: np.asarray(asyncio.run(e.encode(inputs)), dtype=np.float32)
    raise SystemExit(f"no cache encoder {name}")


def main() -> None:
    name = sys.argv[1]
    D = parity.P / "d1-lme"
    report = json.loads(parity.private(D / "parity" / "parity.json").read_text())
    if not report["encoders"].get(name, {}).get("passesD1Rule"):
        raise SystemExit(f"{name} did not pass the D1 parity rule")
    db = sqlite3.connect(parity.private(D / "vectors" / "cache.sqlite"))
    db.execute("CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, role TEXT NOT NULL, vec BLOB NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    have = {r[0] for r in db.execute("SELECT key FROM vectors")}
    prev = dict(db.execute("SELECT key, value FROM meta"))
    if prev.get("encoder", name) != name:
        raise SystemExit(f"cache holds {prev['encoder']} vectors, refusing to mix in {name}")
    todo = []
    with open(parity.private(D / "vectors" / "inputs.jsonl")) as f:
        for line in f:
            r = json.loads(line)
            if r["key"] not in have:
                todo.append(r)
    todo.sort(key=lambda r: len(r["input"]))
    enc = raw_encoder(name)
    meta = {
        "encoder": name,
        "model": parity.ST_MODEL,
        "stRevision": report.get("stRevision"),
        "encoderMeta": json.dumps(report["encoders"][name]["meta"]),
        "parity": json.dumps({k: report["encoders"][name][k] for k in ("cosineToOmp", "top10Overlap")}),
        "inputs": str(len(have) + len(todo)),
    }
    db.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", meta.items())
    db.commit()
    t0 = time.perf_counter()
    done = 0
    for i in range(0, len(todo), CHUNK):
        chunk = todo[i : i + CHUNK]
        vecs = np.asarray(enc([r["input"] for r in chunk]), dtype=np.float32)
        vecs /= np.linalg.norm(vecs, axis=1, keepdims=True)
        db.executemany("INSERT OR REPLACE INTO vectors (key, role, vec) VALUES (?, ?, ?)", [(r["key"], r["role"], v.tobytes()) for r, v in zip(chunk, vecs)])
        db.commit()
        done += len(chunk)
        el = time.perf_counter() - t0
        print(json.dumps({"done": done, "of": len(todo), "seconds": round(el, 1), "perSecond": round(done / el, 1)}), flush=True)
    n = db.execute("SELECT count(*) FROM vectors").fetchone()[0]
    db.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('completedAt', ?), ('vectors', ?)", (time.strftime("%Y-%m-%dT%H:%M:%S%z"), str(n)))
    db.commit()
    print(json.dumps({"vectors": n, "seconds": round(time.perf_counter() - t0, 1)}))


if __name__ == "__main__":
    os.umask(0o077)
    import torch

    torch.set_num_threads(parity.THREADS)
    main()
