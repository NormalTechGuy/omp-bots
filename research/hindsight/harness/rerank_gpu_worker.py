"""GPU reranker worker (design v2 §9.5; Delta 1 option b): hs-rerank-1 in FP16 with
sentence-transformers on CUDA, speaking the JSON-lines protocol of src/brain/rerank.ts
WorkerReranker: `{"ready": true}` once loaded, then `{id, query, docs}` -> `{id, scores}`.

hs-rerank-1's sentence-transformers config sets activation_fn Identity, so predict()
returns logits; the sigmoid is applied once, here (as Hindsight's reranking.py does).
Exits with code 3 before `ready` when no CUDA device is usable (the caller then falls
back to the CPU path), after --idle-ms without a request, or when stdin closes.

  python rerank_gpu_worker.py --model-dir DIR [--batch 32] [--max-tokens 8192] [--idle-ms 600000]
"""
import argparse, json, math, os, sys, threading, time

ap = argparse.ArgumentParser()
ap.add_argument("--model-dir", required=True)
ap.add_argument("--batch", type=int, default=32)
ap.add_argument("--max-tokens", type=int, default=8192)
ap.add_argument("--idle-ms", type=float, default=600_000)
a = ap.parse_args()

import torch  # noqa: E402

if not torch.cuda.is_available():
    print("rerank_gpu_worker: no CUDA device", file=sys.stderr, flush=True)
    sys.exit(3)

from sentence_transformers import CrossEncoder  # noqa: E402

model = CrossEncoder(
    a.model_dir,
    device="cuda",
    max_length=a.max_tokens,
    activation_fn=torch.nn.Identity(),
    model_kwargs={"torch_dtype": torch.float16},
)
model.predict([("warm", "up")], batch_size=1)

last = time.monotonic()
lock = threading.Lock()


def idle_watch():
    while True:
        time.sleep(1.0)
        with lock:
            if (time.monotonic() - last) * 1000 >= a.idle_ms:
                os._exit(0)


threading.Thread(target=idle_watch, daemon=True).start()
sys.stdout.write(json.dumps({"ready": True}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    with lock:
        last = time.monotonic()
    try:
        logits = model.predict([(req["query"], d) for d in req["docs"]], batch_size=a.batch, convert_to_numpy=True, show_progress_bar=False)
        out = {"id": req["id"], "scores": [1 / (1 + math.exp(-float(x))) for x in logits.reshape(-1)]}
    except Exception as e:  # reported to the caller, which falls back
        out = {"id": req["id"], "error": str(e)}
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
    with lock:
        last = time.monotonic()
