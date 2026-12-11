"""Live smoke test of the omp-bots extension against the real provider (local only).

Needs: OMP_BOTS_CONFIG pointing at a config with a dev agent (profile with working
credentials), and the agent's project. Prints what happened; inspect the library after.

    OMP_BOTS_CONFIG=... python3 tests/live/smoke.py <agent> <project> [--model M]
"""
import json, os, sys, uuid
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "harness"))
from omp_rpc import OmpRpc

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
agent, project = sys.argv[1], sys.argv[2]
model = sys.argv[sys.argv.index("--model") + 1] if "--model" in sys.argv else "anthropic/claude-opus-5-5"
cfg = json.load(open(os.environ["OMP_BOTS_CONFIG"]))
a = cfg["agents"][agent]
cwd = os.path.expanduser(a["projects"][project]["path"])
env = {"OMP_BOTS_AGENT": agent, "OMP_BOTS_PROJECT": project}
log = f"/tmp/omp-bots-smoke-{agent}.log"

def start(sid):
    return OmpRpc(["--profile", a.get("profile", agent), "-e", REPO, "--model", model, "--thinking", a.get("thinking", "medium"),
                   "--session-id", sid], cwd=cwd, log_path=log, env=env)

def turn(rpc, label, text):
    r = rpc.prompt(text, timeout=900)
    print(f"--- {label}: {r.status} {r.seconds:.0f}s tools={[t['tool'] for t in r.tools]}\n{r.reply[:700]}\n", flush=True)
    return r

steps = sys.argv[3:] if len(sys.argv) > 3 and not sys.argv[3].startswith("--") else []
sid = str(uuid.uuid4())
rpc = start(sid)
turn(rpc, "ready", "/bot-ready")
turn(rpc, "status", "/brain")
turn(rpc, "decision", "Quick decision for the record: we keep SQLite as the inventory store until we pass 10k SKUs. Reason: ops wants zero new services this quarter. Please remember it.")
turn(rpc, "work", "Read the repo (README, docs, the inventory package and tests) and give me a 5-line summary of the API and the one riskiest gap you see. Use tools; be thorough.")
turn(rpc, "follow-up", "Which test file covers the store, and roughly how many tests does it have? Answer from what you already read.")
turn(rpc, "notes", "/brain notes")
st = rpc.state(); sfile = st.get("sessionFile")
rpc.close()
print("session file:", sfile)
cuts = []
for line in open(sfile):
    e = json.loads(line)
    if e.get("type") == "custom" and e.get("customType") == "omp-bots/cut":
        cuts.append(e["data"])
    if e.get("type") == "message" and e["message"].get("role") == "assistant" and e["message"].get("usage"):
        u = e["message"]["usage"]
        print("usage", e["timestamp"][11:19], "read", u.get("cacheRead"), "write", u.get("cacheWrite"), "in", u.get("input"), "stop", e["message"].get("stopReason"))
print("cuts:", json.dumps(cuts))

# A fresh conversation: identity + long-term memory, nothing from the transcript in context.
rpc = start(str(uuid.uuid4()))
turn(rpc, "fresh-recall", "New conversation. What did we decide about the inventory store, and why? Don't guess.")
rpc.close()
