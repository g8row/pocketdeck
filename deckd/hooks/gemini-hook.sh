#!/bin/sh
# Gemini CLI hook -> PocketDeck deckd (local or remote SSH/LAN).
# Strict Gemini CLI contract: stdout MUST be valid JSON only (`{}`), exit 0.
# Never prints logs to stdout; 1 s timeout, all errors swallowed.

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
    ev["harness"] = "gemini"
    ev["_host"] = os.environ.get("POCKETDECK_HOST", "")
    if os.environ.get("POCKETDECK_SSH_HOST"):
        ev["_ssh_host"] = os.environ["POCKETDECK_SSH_HOST"]
    sys.stdout.write(json.dumps(ev))
except Exception:
    sys.stdout.write(raw)
' 2>/dev/null)
else
  PAYLOAD=$(cat)
fi

if [ -n "$PAYLOAD" ]; then
  if [ -n "$TOKEN" ]; then
    printf '%s' "$PAYLOAD" | curl -s -m 1 -X POST \
      -H 'content-type: application/json' \
      -H "authorization: Bearer ${TOKEN}" \
      --data-binary @- "${URL}/agent" >/dev/null 2>&1 || true
  else
    printf '%s' "$PAYLOAD" | curl -s -m 1 -X POST \
      -H 'content-type: application/json' \
      --data-binary @- "${URL}/agent" >/dev/null 2>&1 || true
  fi
fi

printf '{}\n'
exit 0
