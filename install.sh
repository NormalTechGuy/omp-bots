#!/usr/bin/env bash
# Install or update omp-bots. Safe to rerun: it replaces only the files it owns,
# backs up anything else it has to touch, and never overwrites your config,
# your agents' settings, libraries, conversations or credentials.
#
#   ./install.sh                 launcher, profiles, identity, extension, auth broker, Tern plugin
#   ./install.sh --agent pm      set up only this agent's profile (repeatable; default: every agent in the config)
#   ./install.sh --no-tern       skip the Tern plugin
#   ./install.sh --no-setup      don't open Bot Manager after a fresh interactive install
#   ./install.sh --no-broker     skip the loopback auth broker (then log in under each profile yourself)
#   ./install.sh --reranker      also install the reranker for brain_search (ONNX runtime ~300 MB, model ~195 MB);
#                                implied when an agent in the config sets "brain": {"rerank": ...}
#   ./install.sh --dry-run       print what would be done and change nothing
set -euo pipefail

REPO=$(cd "$(dirname "$0")" && pwd)
SHARE=${XDG_DATA_HOME:-$HOME/.local/share}/omp-bots
CONF_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/omp-bots
STATE=${OMP_BOTS_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/omp-bots}
BIN_DIR=$HOME/.local/bin
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
CONFIG=${OMP_BOTS_CONFIG:-$CONF_DIR/config.json}
BROKER_ADDR=127.0.0.1:18765
BROKER_UNIT=omp-bots-auth-broker.service
LEGACY_BROKER_UNIT=omp-pm-auth-broker.service
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=$STATE/backups/$STAMP

with_tern=1 with_broker=1 with_reranker=0 dry=0 setup=1
only=()
while [ $# -gt 0 ]; do
	case "$1" in
	--no-tern) with_tern=0; shift ;;
	--no-setup) setup=0; shift ;;
	--no-broker) with_broker=0; shift ;;
	--reranker) with_reranker=1; shift ;;
	--dry-run) dry=1; shift ;;
	--agent) [ $# -ge 2 ] || { echo "--agent needs an agent id" >&2; exit 2; }; only+=("$2"); shift 2 ;;
	*) echo "unknown option $1" >&2; exit 2 ;;
	esac
done

say() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    warning: %s\n' "$*" >&2; }
need() { command -v "$1" >/dev/null 2>&1 || { echo "omp-bots needs $1 on PATH" >&2; exit 1; }; }
need omp; need jq; need flock; need uuidgen; need rsync
expand() { local p=$1; [[ $p == "~" || $p == "~/"* ]] && p="$HOME${p:1}"; [[ $p == /* ]] || p="$PWD/$p"; printf '%s' "$p"; }

# Run a command, or print it under --dry-run.
act() {
	if [ $dry = 1 ]; then
		printf '    would run:'; printf ' %q' "$@"; printf '\n'
	else
		"$@"
	fi
}

# Copy $1 to $2 unless identical; back up a differing existing $2 first.
place() {
	local src=$1 dst=$2
	if cmp -s "$src" "$dst" 2>/dev/null; then return 0; fi
	if [ $dry = 1 ]; then
		if [ -e "$dst" ]; then note "would replace $dst (old copy backed up)"; else note "would create $dst"; fi
		return 0
	fi
	mkdir -p "$(dirname "$dst")"
	if [ -e "$dst" ]; then
		mkdir -p "$BACKUP$(dirname "$dst")"
		cp -a "$dst" "$BACKUP$dst"
	fi
	cp "$src" "$dst"
}

# The settings template, without the broker URL when the broker is skipped.
settings_template() {
	if [ $with_broker = 1 ]; then cat "$1"
	else awk '/^auth:/ { skip = 1; next } skip && /^[^ \t#]/ { skip = 0 } !skip' "$1"; fi
}

# Add the template's settings the profile lacks. Never changes a key the
# profile already sets: the agent may have tuned it, and changing settings
# mid-conversation rewrites its whole prompt cache.
add_missing_settings() {
	local profile=$1 tpl=$2 adir=$3 present probe wanted missing key value
	if [ $dry = 1 ]; then
		note "would add only the settings from $tpl that profile '$profile' does not set yet (keys it sets stay as they are)"
		return 0
	fi
	if ! present=$(omp --profile "$profile" config list --scope global --json 2>/dev/null) ||
		! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$present"; then
		warn "could not read profile '$profile' settings (omp config list failed); left them unchanged"
		return 0
	fi
	# omp's own reading of the template, in a scratch home, gives its keys in omp's key names.
	probe=$(mktemp -d)
	mkdir -p "$probe/.omp/profiles/template/agent"
	settings_template "$tpl" > "$probe/.omp/profiles/template/agent/config.yml"
	if ! wanted=$(env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME \
		-u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u OMP_PROFILE -u PI_PROFILE \
		HOME="$probe" omp --profile template config list --scope global --json 2>/dev/null) ||
		! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$wanted"; then
		rm -rf "$probe"
		warn "could not read the settings template $tpl with omp; left profile '$profile' settings unchanged"
		return 0
	fi
	rm -rf "$probe"
	missing=$(jq -r --argjson have "$present" 'to_entries[] | select($have[.key] == null) | [.key, (.value.value | if type == "string" then . else tojson end)] | @tsv' <<<"$wanted")
	if [ -z "$missing" ]; then note "profile settings: nothing missing"; return 0; fi
	mkdir -p "$BACKUP$adir" && cp -a "$adir/config.yml" "$BACKUP$adir/config.yml"
	while IFS=$'\t' read -r key value; do
		if omp --profile "$profile" config set "$key" "$value" >/dev/null 2>&1; then note "added setting $key"
		else warn "could not set $key on profile '$profile'"; fi
	done <<<"$missing"
}

[ $dry = 1 ] && say "dry run: nothing below is changed"

# ---- plan: everything below up to "application files" only reads -------------------------------
# A fresh install has no bots until the owner saves one.
plan_config=$CONFIG
if [ -f "$CONFIG" ]; then setup=0; else plan_config=$REPO/config.default.json; fi
jq -e '.agents | type == "object"' "$plan_config" >/dev/null 2>&1 || { echo "$plan_config is not valid JSON with an \"agents\" object" >&2; exit 1; }
mapfile -t configured < <(jq -r '.agents | keys[]' "$plan_config")

# The agents' search options, checked with the extension's own rules (scripts/check-config.ts): an agent
# with an invalid value is not set up (omp-bots stays off for it) and counts for nothing below.
# Bun's own, or omp's (a Bun binary) when bun is not on PATH; no transpiler cache, so nothing is written.
if command -v bun >/dev/null 2>&1; then bun_cmd=(bun); else bun_cmd=(env BUN_BE_BUN=1 omp); fi
problems=$(BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "${bun_cmd[@]}" "$REPO/scripts/check-config.ts" "$plan_config") || { echo "$plan_config is not a valid omp-bots config (see above)" >&2; exit 1; }
declare -A bad_agent=()
if [ -n "$problems" ]; then
	while IFS=$'\t' read -r a msg; do warn "agent '$a': $msg"; bad_agent[$a]=1; done <<<"$problems"
fi
valid=()
for a in "${configured[@]}"; do [ -n "${bad_agent[$a]:-}" ] || valid+=("$a"); done

# The agents to set up: those named with --agent (each must exist and be valid), else every valid one.
if [ ${#only[@]} -gt 0 ]; then
	for a in "${only[@]}"; do
		[ "$(jq -r --arg a "$a" '.agents[$a] != null' "$plan_config")" = true ] || { echo "agent '$a' is not in $plan_config" >&2; exit 1; }
		[ -z "${bad_agent[$a]:-}" ] || { echo "agent '$a' has invalid search options (above); fix them in $plan_config and run install.sh again" >&2; exit 1; }
	done
else
	for a in "${configured[@]}"; do [ -z "${bad_agent[$a]:-}" ] || warn "agent '$a' skipped until its search options are fixed"; done
	only=("${valid[@]}")
fi
if [ ${#configured[@]} -gt 0 ] && [ ${#only[@]} -eq 0 ]; then
	echo "no agent in $plan_config can be set up (see above); nothing was changed" >&2
	exit 1
fi

# Shared dependencies serve every valid agent of this installation, selected or not (never a skipped
# one): the reranker's runtime when one turns it on, the managed model when one of those has no
# modelDir of its own; --reranker asks for both.
valid_json=$(jq -cn '$ARGS.positional' --args "${valid[@]}")
needs=$(jq -r --argjson v "$valid_json" '[.agents | to_entries[] | select(.key as $k | $v | index($k)) | (.value.brain // {}) | (.rerank // false)]
	| "\(map(. == true or type == "object") | any) \(map(. == true or (type == "object" and (has("modelDir") | not))) | any)"' "$plan_config") ||
	{ echo "could not read the search options in $plan_config" >&2; exit 1; }
with_model=$with_reranker
[ "${needs#* }" = true ] && with_model=1
if [ "${needs% *}" = true ] || [ $with_model = 1 ]; then with_reranker=1; fi

say "application files -> $SHARE"
act mkdir -p "$SHARE"
act rsync -a --delete --exclude .git --exclude /tests --exclude /docs --exclude /examples --exclude node_modules --exclude /models "$REPO/" "$SHARE/"
act mkdir -p "$BIN_DIR"
act ln -sfn "$SHARE/bin/omp-bots" "$BIN_DIR/omp-bots"
manager_link=$HOME/.omp/agent/extensions/omp-bots-manager.ts
act mkdir -p "$(dirname "$manager_link")"
if [ ! -e "$manager_link" ] && [ ! -L "$manager_link" ]; then
	act ln -s "$SHARE/scripts/bots-extension.ts" "$manager_link"
elif [ "$(readlink "$manager_link" || true)" != "$SHARE/scripts/bots-extension.ts" ]; then
	warn "$manager_link already exists; leaving it unchanged"
fi

say "configuration -> $CONFIG (kept if present)"
act mkdir -p "$(dirname "$CONFIG")"
act chmod 700 "$(dirname "$CONFIG")"
if [ ! -f "$CONFIG" ]; then
	act install -m 600 "$plan_config" "$CONFIG"
	note "empty bot list; no bot profiles or projects will be created"
fi

# Dependencies of the installed copy: chrono-node (time-aware search) always; the ONNX runtime and
# tokenizer only with the reranker.
deps=(install --cwd "$SHARE" --production --frozen-lockfile --silent)
if [ $with_reranker = 1 ]; then say "dependencies (with the reranker's ONNX runtime)"; else say "dependencies"; deps+=(--omit optional); fi
act "${bun_cmd[@]}" "${deps[@]}" || warn "could not install the dependencies in $SHARE; time-aware search and the reranker stay off until they are"
if [ $with_model = 1 ]; then
	say "reranker model -> $SHARE/models/hs-rerank-1"
	act bash "$SHARE/scripts/fetch-reranker.sh" "$SHARE/models/hs-rerank-1" || warn "could not fetch and verify the reranker model; brain_search runs without it"
fi

acfg() { jq -r --arg a "$agent" "$1" "$plan_config"; }
for agent in "${only[@]}"; do
	profile=$(acfg '.agents[$a].profile // $a')
	template=$(acfg '.agents[$a].template // $a')
	tdir=$REPO/agents/$template
	proot=$HOME/.omp/profiles/$profile
	adir=$proot/agent
	say "agent '$agent': omp profile '$profile' -> $proot"
	act mkdir -p "$adir/agents" "$adir/skills" "$adir/extensions"
	act chmod 700 "$proot" "$adir"
	[ -d "$tdir" ] || warn "no template agents/$template in $REPO; identity, settings and playbooks skipped"

	# Credentials: the default profile's token for the loopback broker, linked, never copied.
	if [ $with_broker = 1 ] && [ ! -e "$proot/auth-broker.token" ] && [ ! -L "$proot/auth-broker.token" ]; then
		act ln -s "$HOME/.omp/auth-broker.token" "$proot/auth-broker.token"
	fi

	# Settings: the template becomes the profile's settings only when it has none.
	if [ -f "$tdir/config.yml" ]; then
		if [ ! -f "$adir/config.yml" ]; then
			if [ $dry = 1 ]; then note "would write $adir/config.yml from agents/$template/config.yml"
			else settings_template "$tdir/config.yml" > "$adir/config.yml"; fi
		else
			add_missing_settings "$profile" "$tdir/config.yml" "$adir"
		fi
	fi

	# Managed files: personality, worker roles, playbooks.
	[ -f "$tdir/PERSONALITY.md" ] && place "$tdir/PERSONALITY.md" "$adir/PERSONALITY.md"
	for f in "$tdir"/agents/*.md; do [ -f "$f" ] && place "$f" "$adir/agents/$(basename "$f")"; done
	for d in "$tdir"/skills/*/; do [ -f "$d/SKILL.md" ] && place "$d/SKILL.md" "$adir/skills/$(basename "$d")/SKILL.md"; done

	# Extension: the installed application directory, linked (omp reads its package.json).
	link=$adir/extensions/omp-bots
	if [ -L "$link" ] && [ "$(readlink "$link")" = "$SHARE" ]; then
		:
	else
		if [ -e "$link" ] && [ ! -L "$link" ]; then act mkdir -p "$BACKUP$adir/extensions"; act mv "$link" "$BACKUP$link"; fi
		act ln -sfn "$SHARE" "$link"
	fi

	# Identity, rendered by the launcher from agents/<template>/APPEND_SYSTEM.md.tpl.
	if [ -f "$tdir/APPEND_SYSTEM.md.tpl" ]; then
		if [ $dry = 1 ]; then note "would render the identity in $adir (omp-bots render --agent $agent)"
		else OMP_BOTS_CONFIG="$CONFIG" OMP_BOTS_SHARE="$SHARE" "$SHARE/bin/omp-bots" render --agent "$agent" >/dev/null ||
			warn "could not render the identity for '$agent'"; fi
	fi

	# Library: the agent's folder in the Markdown library.
	library_dir=$(expand "$(jq -r '.library // "~/Agents"' "$plan_config")")/$(acfg '.agents[$a].folder // .agents[$a].name // $a')
	if [ -f "$REPO/scripts/scaffold.ts" ] && command -v bun >/dev/null 2>&1; then
		act env OMP_BOTS_CONFIG="$CONFIG" bun "$SHARE/scripts/scaffold.ts" --agent "$agent"
	else
		[ -f "$REPO/scripts/scaffold.ts" ] && warn "bun is not on PATH; created the library folder only"
		[ -d "$library_dir" ] || act mkdir -p "$library_dir"
	fi
	note "library: $library_dir"
done

if [ $with_broker = 1 ]; then
	say "auth broker (loopback $BROKER_ADDR)"
	if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
		warn "no systemd user session; start the broker with 'omp auth-broker serve --bind $BROKER_ADDR' or log in separately with 'omp --profile ID'"
	elif systemctl --user is-active --quiet "$LEGACY_BROKER_UNIT" 2>/dev/null; then
		note "$LEGACY_BROKER_UNIT is already serving $BROKER_ADDR; reusing it instead of installing a second broker on the same port"
	else
		# Restart only an existing unit whose file changed: running agents keep their broker connection otherwise.
		unit_changed=0
		if [ -e "$UNIT_DIR/$BROKER_UNIT" ] && ! cmp -s "$REPO/systemd/$BROKER_UNIT" "$UNIT_DIR/$BROKER_UNIT" 2>/dev/null; then unit_changed=1; fi
		place "$REPO/systemd/$BROKER_UNIT" "$UNIT_DIR/$BROKER_UNIT"
		act systemctl --user daemon-reload
		act systemctl --user enable --now "$BROKER_UNIT"
		if [ $unit_changed = 1 ]; then act systemctl --user restart "$BROKER_UNIT"; fi
		if [ $dry = 0 ]; then
			for _ in $(seq 20); do curl -fsS -m 1 "http://$BROKER_ADDR/v1/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
		fi
	fi
fi

# A token may outlive the broker. Remember the install choice for future profiles.
if [ $dry = 0 ]; then
	mkdir -p "$STATE"
	pref=$(mktemp "$STATE/.broker.XXXXXX")
	printf '%s\n' "$with_broker" > "$pref"
	mv "$pref" "$STATE/.broker-enabled"
fi

if [ $with_tern = 1 ] && command -v tern >/dev/null 2>&1; then
	say "Tern plugin"
	# Linked, not copied: the plugin runs from the installed application copy,
	# so an update (this script) reloads it in every window.
	if [ $dry = 1 ]; then act tern plugin link "$SHARE/tern-plugin"
	else tern plugin link "$SHARE/tern-plugin" | sed 's/^/    /'; fi
	note "open Bot Manager from the Tern palette or add Bots in Edit widgets..."
fi

[ -d "$BACKUP" ] && say "backups of replaced files: $BACKUP"
if [ ${#configured[@]} -eq 0 ]; then
	if [ $dry = 1 ]; then
		[ $setup = 0 ] || note "would open Bot Manager in an interactive terminal"
	else
		say "Bot Manager is ready"
		note "Choose New bot, then AI interview or Manual setup. No project required."
		note "Open later: $BIN_DIR/omp-bots bots or /bots in a new OMP session."
		if [ $setup = 1 ] && [ -t 0 ] && [ -t 1 ]; then
			exec "$BIN_DIR/omp-bots" bots
		fi
		exit 0
	fi
fi
if [ $dry = 1 ]; then say "dry run finished; nothing was changed"; exit 0; fi
say "check"
for agent in "${only[@]}"; do OMP_BOTS_CONFIG="$CONFIG" "$BIN_DIR/omp-bots" doctor --agent "$agent" || true; done
