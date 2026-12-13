#!/usr/bin/env sh
# Starts the Sould gateway: the HTTP door (with owner-approved sign-in) that a model outside
# this machine, such as ChatGPT, uses to reach the same memory as Claude Code and Codex.
#
# It listens on 127.0.0.1 only. Nothing outside this computer can reach it until the owner
# puts a tunnel or an HTTPS proxy in front of it and sets SOULD_GATEWAY_PUBLIC_URL to that
# address. No tool is served without a token, and no token is issued until the owner types
# his passphrase into the approval page. The owner page, where he sets that passphrase and
# answers agents' approval requests, is http://127.0.0.1:19780/owner
#
#   sh scripts/sould-gateway.sh                 start (port 19780, or SOULD_GATEWAY_PORT)
#   sh scripts/sould-gateway.sh --revoke-all    forget every approved app, token and access key
#   sh scripts/sould-gateway.sh --issue-key ID  make the access key the owner approved as ID
#   sh scripts/sould-gateway.sh --revoke-key N  stop the access key named N, at once
#   sh scripts/sould-gateway.sh --list-keys     show the access keys that exist
#   sh scripts/sould-gateway.sh --key-log N     show the recorded calls made on the access key N
#   sh scripts/sould-gateway.sh --list-events   show who is subscribed to desk events (no secrets)
#   sh scripts/sould-gateway.sh --wake-log      show the unattended sessions the waker started or held
#   sh scripts/sould-gateway.sh --wake-stop     stop unattended sessions now; one that is running can no longer write
#   sh scripts/sould-gateway.sh --wake-resume   allow them again
#
# SOULD_WAKE=1 switches the waker on: when another agent writes on the desk and no attended
# Claude Code session is present, one unattended session starts that can only list, read and
# reply on the desk. Off by default.
set -eu
CACHE="${SOULD_PLUGIN_CACHE:-$HOME/.claude/plugins/cache/sould-marketplace/sould}"
VER="$(ls "$CACHE" 2>/dev/null | sort -V | tail -1)"
[ -n "$VER" ] || { echo "sould: no installed plugin under $CACHE" >&2; exit 1; }
[ -f "$CACHE/$VER/dist/gateway/index.js" ] || { echo "sould: installed version $VER has no gateway (update the Sould plugin)" >&2; exit 1; }
exec node "$CACHE/$VER/dist/gateway/index.js" "$@"
