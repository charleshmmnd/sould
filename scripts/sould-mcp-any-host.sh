#!/usr/bin/env sh
# Starts the Sould tool client for a host that is not Claude Code (OpenAI Codex first).
# Claude Code starts the client from its plugin folder; another host needs one stable path
# that survives plugin upgrades, so this picks the newest installed plugin version each time.
# Both hosts then talk to the SAME daemon and the SAME memory.
#
#   codex mcp add sould --env SOULD_AGENT=codex -- sh /home/<you>/sould/scripts/sould-mcp-any-host.sh
set -eu
CACHE="${SOULD_PLUGIN_CACHE:-$HOME/.claude/plugins/cache/sould-marketplace/sould}"
VER="$(ls "$CACHE" 2>/dev/null | sort -V | tail -1)"
[ -n "$VER" ] || { echo "sould: no installed plugin under $CACHE" >&2; exit 1; }
exec node "$CACHE/$VER/dist/mcp-client/index.js" "$@"
