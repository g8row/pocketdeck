#!/bin/sh
# Antigravity (agy) PreToolUse permission gate -> PocketDeck deckd (opt-in).
# Wired with matcher "run_command" in ~/.gemini/config/hooks.json.
# Holds on /agent/permission for a tablet allow/deny tap; ALWAYS falls back to
# `{"decision":"ask"}` (agy's normal prompt, respecting Always Allow cache) on
# timeout or when deckd/tablet is offline, because agy treats `{}` as deny.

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
    ev["harness"] = "agy"
    ev["_gate"] = True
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

OUT=""
if [ -n "$PAYLOAD" ]; then
  if [ -n "$TOKEN" ]; then
    OUT=$(printf '%s' "$PAYLOAD" | curl -s -m 30 -X POST \
      -H 'content-type: application/json' \
      -H "authorization: Bearer ${TOKEN}" \
      --data-binary @- "${URL}/agent/permission" 2>/dev/null || true)
  else
    OUT=$(printf '%s' "$PAYLOAD" | curl -s -m 30 -X POST \
      -H 'content-type: application/json' \
      --data-binary @- "${URL}/agent/permission" 2>/dev/null || true)
  fi
fi

case "$OUT" in
  '{"decision":"allow"'*|'{"decision":"deny"'*|'{"decision":"ask"'*|'{"decision":"force_ask"'*)
    printf '%s\n' "$OUT"
    ;;
  *)
    printf '{"decision":"ask"}\n'
    ;;
esac
exit 0
