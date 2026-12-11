#!/usr/bin/env bash
# Prepare a throwaway environment for the PM behaviour tests (see README.md).
#
#   tests/behavior/setup.sh [--fresh] <inventory-api source checkout>
#
# Creates, and refuses to overwrite (--fresh deletes both first: the test directory, and the
# test profile with its settings and every conversation it holds):
#   $OMP_BOTS_BEHAVIOR_DIR (default /tmp/omp-bots-behavior)
#     config.json                omp-bots config: agent pm (profile below), projects sandbox and waypoint
#     projects/inventory-api     copy of the source checkout with its git remotes removed
#     projects/waypoint          new git repo with a one-file README (fictional hiking app)
#     glab-empty/                empty GLAB_CONFIG_DIR, so no GitLab login is reachable
#     Agents/                    the library (created by the extension on first start)
#   ~/.omp/profiles/$OMP_BOTS_BEHAVIOR_PROFILE (default pmbeh)
#     settings from agents/pm/config.yml with the agent on Opus 5.5 medium and the note-taker
#     (smol) on Haiku 5.5 high, credentials through the loopback auth broker (token symlink),
#     the PM's worker roles, playbooks and personality, and the rendered identity.
set -euo pipefail

fresh=0
if [ "${1:-}" = --fresh ]; then fresh=1; shift; fi
src=${1:?usage: setup.sh [--fresh] <inventory-api source checkout>}
repo=$(cd "$(dirname "$0")/../.." && pwd)
base=${OMP_BOTS_BEHAVIOR_DIR:-/tmp/omp-bots-behavior}
profile=${OMP_BOTS_BEHAVIOR_PROFILE:-pmbeh}
pdir="$HOME/.omp/profiles/$profile"

[ -d "$src/.git" ] || { echo "setup: $src is not a git checkout" >&2; exit 1; }
if [ $fresh = 1 ]; then
	# Only throwaway test profiles: never a profile a real agent may run from.
	[[ $profile == *beh* ]] || { echo "setup: --fresh only deletes test profiles (name containing 'beh')" >&2; exit 1; }
	rm -rf -- "$base" "$pdir"
fi
[ ! -e "$base" ] || { echo "setup: $base exists; remove it first (or pass --fresh)" >&2; exit 1; }
[ ! -e "$pdir" ] || { echo "setup: profile $pdir exists; remove it first (or pass --fresh)" >&2; exit 1; }

mkdir -p "$base/projects" "$base/glab-empty"
chmod 700 "$base/glab-empty"

cp -a "$src" "$base/projects/inventory-api"
(
	cd "$base/projects/inventory-api"
	for r in $(git remote); do git remote remove "$r"; done
	git config user.name Owner
	git config user.email owner@example.invalid
)

mkdir -p "$base/projects/waypoint"
(
	cd "$base/projects/waypoint"
	git init -q -b main
	git config user.name Owner
	git config user.email owner@example.invalid
	cat > README.md <<'EOF'
# Waypoint

Waypoint is an offline-first route planner for hikers. You plan a multi-day route at home, the app
downloads what it needs, and on the trail it works with no signal: the map, your route, elevation
profiles, water and shelter points, and turn-by-turn cues.

Status: early design. No code yet; this repository holds the project's notes.

## Goals

- Plan and follow hiking routes with no network connection.
- Run on Android and iOS phones from a single codebase.
- Keep the app small enough to install over a slow mobile connection.
EOF
	git add README.md
	git commit -qm "Waypoint: project README"
)

cat > "$base/config.json" <<EOF
{
  "version": 1,
  "library": "$base/Agents",
  "defaultAgent": "pm",
  "agents": {
    "pm": {
      "name": "PM",
      "profile": "$profile",
      "folder": "PM",
      "template": "pm",
      "model": "anthropic/claude-opus-5-5",
      "thinking": "medium",
      "defaultProject": "sandbox",
      "projects": {
        "sandbox": {
          "path": "$base/projects/inventory-api",
          "rules": ["docs/decisions.md"],
          "docs": ["docs/**/*.md", "README.md", "AGENTS.md"]
        },
        "waypoint": {
          "path": "$base/projects/waypoint"
        }
      }
    }
  }
}
EOF

mkdir -p "$pdir/agent/agents" "$pdir/agent/skills"
chmod 700 "$pdir" "$pdir/agent"
ln -s "$HOME/.omp/auth-broker.token" "$pdir/auth-broker.token"
sed -e 's#^  default: anthropic/claude-opus-5-5:high$#  default: anthropic/claude-opus-5-5:medium#' \
	-e 's#^  smol: .*#  smol: anthropic/claude-haiku-5-5:high#' \
	"$repo/agents/pm/config.yml" > "$pdir/agent/config.yml"
chmod 600 "$pdir/agent/config.yml"
cp "$repo"/agents/pm/agents/*.md "$pdir/agent/agents/"
cp -r "$repo"/agents/pm/skills/* "$pdir/agent/skills/"
cp "$repo/agents/pm/PERSONALITY.md" "$pdir/agent/"

OMP_BOTS_CONFIG="$base/config.json" OMP_BOTS_SHARE="$repo" OMP_BOTS_STATE_DIR="$base/state" \
	"$repo/bin/omp-bots" render --agent pm
echo "ready: $base (profile $profile)"
