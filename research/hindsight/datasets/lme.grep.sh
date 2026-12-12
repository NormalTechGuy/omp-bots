#!/usr/bin/env bash
# D1 leak grep (package 1c acceptance): substring search of every original
# question id, session id, `_abs`, `has_answer` and `answer_session` over the
# arm-readable files P/d1-lme/arm. Each hit is classified by the JSON field it
# falls in; a hit is a leak unless it lies inside an item's `text` / a query's
# `text` (source text, which lme.verify.ts proved byte-identical to the
# dataset) or by chance inside a 64-hex `version` hash.
# Writes P/d1-lme/grep-check.json; exits 1 on a leak.
set -euo pipefail
umask 077
P="${HSR_PRIVATE_ROOT:-$HOME/.local/state/omp-bots-research}"
PY="$P/venv/bin/python"
D="$P/d1-lme"
mkdir -p "$D/tmp"
"$PY" - "$P" <<'EOF'
import json, sys
P = sys.argv[1]
S = json.load(open(f"{P}/data/longmemeval/longmemeval_s_cleaned.json"))
ids = set()
for q in S:
    ids.add(q["question_id"]); ids.update(q["haystack_session_ids"])
open(f"{P}/d1-lme/tmp/needles.txt", "w").write("\n".join(sorted(ids) + ["_abs", "has_answer", "answer_session"]) + "\n")
EOF
{ rg -F -f "$D/tmp/needles.txt" "$D/arm" --no-filename -N || true; } | "$PY" -c '
import json, re, sys
P = sys.argv[1]
needles = open(f"{P}/d1-lme/tmp/needles.txt").read().split()
hits, leaks = [], []
for line in sys.stdin:
    o = json.loads(line) if line.lstrip().startswith("{") else {"raw": line}
    for k, v in o.items():
        if not isinstance(v, str): continue
        for n in needles:
            if n in v:
                ok = k == "text" or (k == "version" and re.fullmatch(r"[0-9a-f]{64}", v) is not None)
                (hits if ok else leaks).append({"field": k, "needle": n})
out = {"needles": len(needles), "hitsInSourceTextOrHash": hits, "leaks": leaks, "ok": not leaks}
open(f"{P}/d1-lme/grep-check.json", "w").write(json.dumps(out, indent=1) + "\n")
print(json.dumps(out, indent=1))
sys.exit(0 if not leaks else 1)
' "$P"
