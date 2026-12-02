#!/bin/sh
# Antigravity (agy) lifecycle hook -> PocketDeck deckd (local or remote SSH/LAN).
# Configured in ~/.gemini/config/hooks.json (or .agents/hooks.json).
# Reads camelCase hook JSON on stdin, extracts the latest PLANNER_RESPONSE reply
# + token usage from transcriptPath on PostInvocation/Stop, posts to deckd, and
# prints strictly valid JSON on stdout (exits 0):
#   - `{}` for passive lifecycle events
#   - `{"decision":"allow"}` for PreToolUse on ask_question (read-only tablet alert)
#   - `{"decision":"ask"}` for any other PreToolUse (never accidentally denies)

[ -f "${HOME}/.local/share/pocketdeck/env.sh" ] && . "${HOME}/.local/share/pocketdeck/env.sh"

URL="${POCKETDECK_URL:-http://127.0.0.1:7778}"
HOST_NAME="${POCKETDECK_HOST:-$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)}"
SSH_HOST="${POCKETDECK_SSH_HOST:-}"
TOKEN="${POCKETDECK_TOKEN:-}"

RAW=$(cat)
REPLY='{}'
case "$RAW" in
  *'"hookEventName":"PreToolUse"'*|*'"hookEventName": "PreToolUse"'*)
    case "$RAW" in
      *'"name":"ask_question"'*|*'"name": "ask_question"'*) REPLY='{"decision":"allow"}' ;;
      *) REPLY='{"decision":"ask"}' ;;
    esac
    ;;
esac

if [ -n "$RAW" ] && command -v python3 >/dev/null 2>&1; then
  PAYLOAD=$(printf '%s' "$RAW" | POCKETDECK_HOST="$HOST_NAME" POCKETDECK_SSH_HOST="$SSH_HOST" python3 -c '
import json, os, sys
raw = sys.stdin.read()
if not raw.strip():
    sys.exit(0)
try:
    ev = json.loads(raw)
except Exception:
    sys.exit(0)
ev["harness"] = "agy"
ev["_host"] = os.environ.get("POCKETDECK_HOST", "")
if os.environ.get("POCKETDECK_SSH_HOST"):
    ev["_ssh_host"] = os.environ["POCKETDECK_SSH_HOST"]
tp = ev.get("transcriptPath") or ""
hn = ev.get("hookEventName") or ""
if tp and hn in ("Stop", "PostInvocation", "PostToolUse") and os.path.isfile(tp):
    try:
        sz = os.path.getsize(tp)
        with open(tp, "rb") as f:
            if sz > 524288:
                f.seek(sz - 524288)
                f.readline()
            tail = f.read().decode("utf-8", "ignore")
        latest_usage = None
        latest_reply = ""
        latest_model = ""
        for line in reversed(tail.splitlines()):
            if "\"PLANNER_RESPONSE\"" not in line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if rec.get("type") != "PLANNER_RESPONSE":
                continue
            if not latest_model and rec.get("model"):
                latest_model = str(rec["model"])
            if latest_usage is None and (rec.get("input_tokens") or rec.get("output_tokens") or rec.get("cache_read_tokens")):
                latest_usage = {
                    "id": "step-" + str(rec.get("step_index", 0)),
                    "model": str(rec.get("model") or latest_model),
                    "input_tokens": int(rec.get("input_tokens") or 0),
                    "output_tokens": int(rec.get("output_tokens") or 0),
                    "cache_read_input_tokens": int(rec.get("cache_read_tokens") or 0),
                }
            if not latest_reply and isinstance(rec.get("content"), str) and rec["content"].strip():
                latest_reply = rec["content"].strip()[:3000]
            if latest_usage and latest_reply:
                break
        if latest_model:
            ev["_model"] = latest_model
        if latest_reply:
            ev["_reply"] = latest_reply
        if latest_usage:
            ev["_usage"] = latest_usage
    except Exception:
        pass
sys.stdout.write(json.dumps(ev))
' 2>/dev/null)
else
  PAYLOAD="$RAW"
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

printf '%s\n' "$REPLY"
exit 0
