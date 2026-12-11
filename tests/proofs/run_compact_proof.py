"""Day-1 proof: a session_before_compact result replaces omp's summary (pm-dev, real provider)."""
import json, os, sys, uuid
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "harness"))
from omp_rpc import OmpRpc
HERE = os.path.dirname(os.path.abspath(__file__))
with open("/tmp/proof/ctrl.json", "w") as f:
    json.dump({"compact": "custom"}, f)
rpc = OmpRpc(["--profile", "pm-dev", "-e", os.path.join(HERE, "context-proof.ts"), "--model", "anthropic/claude-opus-5-5",
              "--thinking", "low", "--session-id", str(uuid.uuid4())], cwd="/tmp/proof/proj", log_path="/tmp/proof/rpc2.log")
for text in ["Use bash to run `seq 1 3000`. Tell me the 1000th line.", "Use bash to `cat notes.txt`. What is line 3?", "Reply with just OK."]:
    r = rpc.prompt(text, timeout=600); print("turn:", r.status, r.reply[:120].replace("\n", " "))
print("compact ->", json.dumps(rpc.command("compact", timeout=300))[:400])
r = rpc.prompt("Without tools: in one sentence, what was this conversation about before now, according to your context?", timeout=600)
print("after compact:", r.reply[:400])
sfile = rpc.state().get("sessionFile"); rpc.close()
for line in open(sfile):
    e = json.loads(line)
    if e.get("type") == "compaction":
        print("COMPACTION ENTRY:", json.dumps({k: e.get(k) for k in ("summary", "firstKeptEntryId", "tokensBefore", "fromExtension", "details", "method")})[:500])
