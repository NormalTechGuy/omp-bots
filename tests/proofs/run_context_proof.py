"""Drive the day-1 context proof against the real provider on the pm-dev profile.

Prints per-request cache usage so the effect of a cut can be checked.
"""
import json, os, sys, time, uuid
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "harness"))
from omp_rpc import OmpRpc

HERE = os.path.dirname(os.path.abspath(__file__))
CTRL = "/tmp/proof/ctrl.json"
model = sys.argv[1] if len(sys.argv) > 1 else "anthropic/claude-opus-5-5"

def set_ctrl(**kw):
    with open(CTRL, "w") as f:
        json.dump(kw, f)

def usage(path):
    rows = []
    for line in open(path):
        e = json.loads(line)
        if e.get("type") == "message" and e["message"].get("role") == "assistant" and e["message"].get("usage"):
            u = e["message"]["usage"]
            rows.append((u.get("input", 0), u.get("cacheRead", 0), u.get("cacheWrite", 0), e["message"].get("stopReason")))
        if e.get("type") == "compaction":
            rows.append(("COMPACTION", e.get("summary", "")[:80], e.get("firstKeptEntryId"), None))
    return rows

set_ctrl()
open("/tmp/proof/context.log", "w").close()
sid = str(uuid.uuid4())
rpc = OmpRpc(["--profile", "pm-dev", "-e", os.path.join(HERE, "context-proof.ts"), "--model", model,
              "--thinking", "low", "--session-id", sid], cwd="/tmp/proof/proj", log_path="/tmp/proof/rpc.log")
st = rpc.state()
sfile = st.get("sessionFile")
marks = []
def turn(label, text):
    r = rpc.prompt(text, timeout=600)
    marks.append((label, len(usage(sfile)) if sfile and os.path.exists(sfile) else 0))
    print(f"--- {label}: status={r.status} tools={[t['tool'] for t in r.tools]}\n    reply: {r.reply[:300]!r}", flush=True)

turn("A", "Use bash to run `seq 1 3000` and `cat notes.txt` (two separate calls). Then tell me the sum of the numbers 1..10.")
turn("B", "Use bash to run `seq 5000 8000`. What is the last line?")
turn("C", "Reply with just OK.")
set_ctrl(mask=True, dropThinking=True)
turn("D-masked", "Without running any tool: which file did you read earlier, and what was its second line?")
turn("E-masked-stable", "Reply with just OK again.")
set_ctrl(mask=True, dropThinking=True, compact="custom")
data = rpc.command("compact", timeout=300)
print("compact ->", json.dumps(data)[:300])
turn("F-after-compact", "Without tools: in one sentence, what was this conversation about before now?")
st = rpc.state()
sfile = st.get("sessionFile") or sfile
rpc.close()
print("session file:", sfile)
for i, row in enumerate(usage(sfile)):
    print(i, row)
print("marks (label, usage rows so far):", marks)
