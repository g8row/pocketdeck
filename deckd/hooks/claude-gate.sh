#!/bin/sh
# Claude Code PermissionRequest hook -> PocketDeck deckd permission gate.
# Works locally or over SSH RemoteForward / LAN (via POCKETDECK_URL + POCKETDECK_TOKEN).
# Prints the decision JSON when answered on the tablet, or empty on timeout/offline
# so Claude Code falls back to its normal prompt. Never fails the session.

[ -f "${HOME}/.local/share/pocketdeck/env.sh" ] && . "${HOME}/.local/share/pocketdeck/env.sh"

URL="${POCKETDECK_URL:-http://127.0.0.1:7778}"
HOST_NAME="${POCKETDECK_HOST:-$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)}"
SSH_HOST="${POCKETDECK_SSH_HOST:-}"
TOKEN="${POCKETDECK_TOKEN:-}"

if command -v python3 >/dev/null 2>&1; then
  PAYLOAD=$(POCKETDECK_HOST="$HOST_NAME" POCKETDECK_SSH_HOST="$SSH_HOST" python3 -c '
import json, os, sys
raw = sys.stdin.read()
try:
    ev = json.loads(raw)
    ev["_host"] = os.environ.get("POCKETDECK_HOST", "")
    if os.environ.get("POCKETDECK_SSH_HOST"):
        ev["_ssh_host"] = os.environ["POCKETDECK_SSH_HOST"]
    ev["_harness"] = "claude"
    ev["hook_event_name"] = "PermissionRequest"
    sys.stdout.write(json.dumps(ev))
except Exception:
    sys.stdout.write(raw)
' 2>/dev/null)
else
  PAYLOAD=$(cat)
fi

[ -z "$PAYLOAD" ] && exit 0

if [ -n "$TOKEN" ]; then
  printf '%s' "$PAYLOAD" | curl -s -m 58 -X POST \
    -H 'content-type: application/json' \
    -H "authorization: Bearer ${TOKEN}" \
    --data-binary @- "${URL}/claude/permission" 2>/dev/null || true
else
  printf '%s' "$PAYLOAD" | curl -s -m 58 -X POST \
    -H 'content-type: application/json' \
    --data-binary @- "${URL}/claude/permission" 2>/dev/null || true
fi
exit 0
