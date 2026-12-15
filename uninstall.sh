#!/usr/bin/env bash
# Remove omp-bots' application parts: the launcher, the Tern plugin, the
# extension links in omp profiles, the auth broker unit it installed and the
# installed copy. Keeps your config, state (session pointers, backups), the
# agents' libraries and their omp profiles (settings, conversations):
#
#   ./uninstall.sh            remove the application, keep all data
#   ./uninstall.sh --purge    also delete ~/.config/omp-bots and ~/.local/state/omp-bots
#                             (never the libraries or the omp profiles)
set -euo pipefail
SHARE=${XDG_DATA_HOME:-$HOME/.local/share}/omp-bots
CONF_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/omp-bots
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/omp-bots
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
BIN=$HOME/.local/bin/omp-bots
UNIT=omp-bots-auth-broker.service

purge=0
for a in "$@"; do
	case "$a" in
	--purge) purge=1 ;;
	*) echo "unknown option $a" >&2; exit 2 ;;
	esac
done
say() { printf '==> %s\n' "$*"; }

if [ -L "$BIN" ]; then rm -f "$BIN"; say "removed $BIN"; fi

if command -v tern >/dev/null 2>&1; then
	if tern plugin unlink omp-bots >/dev/null 2>&1 || tern plugin remove omp-bots >/dev/null 2>&1; then say "removed the Tern plugin"; fi
fi

# Only the link this installer made; every other extension stays.
manager_link=$HOME/.omp/agent/extensions/omp-bots-manager.ts
if [ "$(readlink "$manager_link" || true)" = "$SHARE/scripts/bots-extension.ts" ]; then rm -f "$manager_link"; fi
for link in "$HOME"/.omp/agent/extensions/omp-bots "$HOME"/.omp/profiles/*/agent/extensions/omp-bots; do
	if [ -L "$link" ]; then rm -f "$link"; say "removed extension link $link"; fi
done

# The broker unit exists only if install.sh installed it (it reuses an older broker otherwise).
if [ -f "$UNIT_DIR/$UNIT" ]; then
	if command -v systemctl >/dev/null 2>&1; then systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true; fi
	rm -f "$UNIT_DIR/$UNIT"
	if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload || true; fi
	say "stopped and removed $UNIT (profiles that use the broker need another one, or their own login)"
fi

if [ -d "$SHARE" ]; then rm -rf "$SHARE"; say "removed $SHARE"; fi

library=$HOME/Agents
if [ -f "$CONF_DIR/config.json" ]; then
	library=$(jq -r '.library // "~/Agents"' "$CONF_DIR/config.json" 2>/dev/null || echo "~/Agents")
	[[ $library == "~" || $library == "~/"* ]] && library="$HOME${library:1}"
fi

if [ $purge = 1 ]; then
	rm -rf "$CONF_DIR" "$STATE"
	say "purged $CONF_DIR and $STATE"
	say "kept: the library $library and the omp profiles under $HOME/.omp/profiles (delete them yourself if you want them gone)"
else
	say "kept: $CONF_DIR, $STATE, the library $library and the omp profiles under $HOME/.omp/profiles"
fi
