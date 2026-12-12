#!/bin/bash
# Hindsight 1.3.2 for the research harness (design v2 §9.4, Delta 1 item 2, Delta 5).
#
#   hindsight-unit.sh exec -- CMD...   Inside `llm-proxy/job.py run` (which starts the shim): start hindsight-api as a
#                                      child of this job (same cgroup, sampled with it), wait until healthy, run CMD
#                                      with HSR_HINDSIGHT_URL set, then stop hindsight-api. Model calls go to the job's
#                                      shim listeners: 18911 (=hindsight+redact), 18912 (=retain+redact),
#                                      18913 (=consolidation+redact), so retain and consolidation are booked apart.
#   hindsight-unit.sh serve            Recall only (no model calls): hindsight-api as its own unit `hsr-hindsight` in
#                                      hsr.slice, LLM pointed at a closed port; stop with `systemctl --user stop hsr-hindsight`.
#
# Environment: HSR_PG_INSTANCE (default hsr-d2; data dir P/hindsight/pg0-<instance>, linked from ~/.pg0/instances),
# HSR_HINDSIGHT_PORT (default 18888). GPU is used for the local embedder and reranker (owner, 2026-12-12).
# Embeddings: bge-base-en-v1.5 with production's query prompt (package 1c parity: P/models/bge-base-en-v1.5-query-prompt);
# reranker hs-rerank-1. pg0's bundled libreadline must stay disabled (feasibility report, item 4).
set -euo pipefail
umask 077
P=${HSR_PRIVATE_ROOT:-$HOME/.local/state/omp-bots-research}
V=$P/venv
INSTANCE=${HSR_PG_INSTANCE:-hsr-d2}
PORT=${HSR_HINDSIGHT_PORT:-18888}
DATA=$P/hindsight/pg0-$INSTANCE
LOGS=$P/hindsight/logs
mkdir -p "$DATA" "$LOGS" "$HOME/.pg0/instances"
chmod 700 "$P/hindsight" "$DATA" "$LOGS"
[ -e "$HOME/.pg0/instances/$INSTANCE" ] || ln -s "$DATA" "$HOME/.pg0/instances/$INSTANCE"
[ "$(readlink -f "$HOME/.pg0/instances/$INSTANCE")" = "$(readlink -f "$DATA")" ] || { echo "pg0 instance $INSTANCE does not point to $DATA" >&2; exit 2; }

common_env() {
	cat <<EOF
HINDSIGHT_API_HOST=127.0.0.1
HINDSIGHT_API_PORT=$PORT
HINDSIGHT_API_DATABASE_URL=pg0://$INSTANCE
HINDSIGHT_API_LLM_PROVIDER=openai
HINDSIGHT_API_LLM_MODEL=openai-codex/gpt-6-luna
HINDSIGHT_API_LLM_REASONING_EFFORT=low
HINDSIGHT_API_LLM_OPENAI_COMPATIBLE_JSON_MODE=false
HINDSIGHT_API_LLM_OUTPUT_LANGUAGE=English
HINDSIGHT_API_LLM_MAX_CONCURRENT=3
HINDSIGHT_API_LLM_TIMEOUT=1200
HINDSIGHT_API_EMBEDDINGS_PROVIDER=local
HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL=$P/models/bge-base-en-v1.5-query-prompt
HINDSIGHT_API_RERANKER_PROVIDER=local
HINDSIGHT_API_RERANKER_LOCAL_MODEL=$P/models/hs-rerank-1
HINDSIGHT_API_DEFAULT_OBSERVATION_SCOPES=combined
HF_HOME=$P/feasibility/hindsight/hf-cache
HF_HUB_OFFLINE=1
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8
TOKENIZERS_PARALLELISM=false
PYTHONPYCACHEPREFIX=$P/cache/pycache
HINDSIGHT_API_LOG_LEVEL=info
EOF
}

wait_healthy() {
	for _ in $(seq 1 240); do
		curl -sf "http://127.0.0.1:$PORT/health" >/dev/null && return 0
		sleep 1
	done
	echo "hindsight-api did not become healthy on :$PORT" >&2
	return 1
}

case "${1:-}" in
exec)
	shift
	[ "${1:-}" = "--" ] && shift
	[ -n "${HSR_SHIM_TOKEN_FILE:-}" ] || { echo "exec mode runs under llm-proxy/job.py (HSR_SHIM_TOKEN_FILE unset)" >&2; exit 2; }
	KEY=$(cat "$HSR_SHIM_TOKEN_FILE")
	set -a
	eval "$(common_env)"
	HINDSIGHT_API_LLM_API_KEY=$KEY
	HINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:18911/v1
	HINDSIGHT_API_RETAIN_LLM_BASE_URL=http://127.0.0.1:18912/v1
	HINDSIGHT_API_CONSOLIDATION_LLM_BASE_URL=http://127.0.0.1:18913/v1
	set +a
	"$V/bin/hindsight-api" --access-log >>"$LOGS/server-$INSTANCE.log" 2>&1 &
	HS=$!
	trap 'kill -TERM $HS 2>/dev/null; wait $HS 2>/dev/null || true' EXIT
	wait_healthy
	HSR_HINDSIGHT_URL=http://127.0.0.1:$PORT "$@"
	;;
serve)
	systemctl --user is-active -q hsr-hindsight && { echo "hsr-hindsight already running"; exit 0; }
	args=()
	while IFS= read -r kv; do args+=("--setenv=$kv"); done < <(common_env)
	exec systemd-run --user --unit=hsr-hindsight --collect --slice=hsr.slice -p Nice=10 -p UMask=0077 -p MemoryAccounting=yes \
		"${args[@]}" --setenv=HINDSIGHT_API_LLM_API_KEY=recall-only --setenv=HINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:9/v1 \
		--setenv=HINDSIGHT_API_SKIP_LLM_VERIFICATION=true --setenv=HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false \
		-p StandardOutput=append:"$LOGS/server-$INSTANCE.log" -p StandardError=append:"$LOGS/server-$INSTANCE.log" \
		"$V/bin/hindsight-api" --access-log
	;;
*)
	echo "usage: hindsight-unit.sh exec -- CMD... | serve" >&2
	exit 2
	;;
esac
