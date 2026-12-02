#!/bin/sh
# Claude Code hook -> PocketDeck deckd (local or remote SSH/LAN).
# Reads hook JSON on stdin, tags it with host info (and on Stop/Notification
# extracts the latest reply + token usage from transcript_path for remote boxes),
# and POSTs to deckd. Never blocks or fails the session: 1 s timeout, exits 0.

# Optional env file created by `pd agents install-remote`
[ -f "${HOME}/.local/share/pocketdeck/env.sh" ] && . "${HOME}/.local/share/pocketdeck/env.sh"

URL="${POCKETDECK_URL:-http://127.0.0.1:7778}"
HOST_NAME="${POCKETDECK_HOST:-$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)}"
SSH_HOST="${POCKETDECK_SSH_HOST:-}"
TOKEN="${POCKETDECK_TOKEN:-}"

if command -v python3 >/dev/null 2>&1; then
  PAYLOAD=$(POCKETDECK_HOST="$HOST_NAME" POCKETDECK_SSH_HOST="$SSH_HOST" python3 -c '
import json, os, sys
raw = sys.stdin.read()
if not raw.strip():
    sys.exit(0)
try:
    ev = json.loads(raw)
except Exception:
    sys.stdout.write(raw)
    sys.exit(0)
ev["_host"] = os.environ.get("POCKETDECK_HOST", "")
if os.environ.get("POCKETDECK_SSH_HOST"):
    ev["_ssh_host"] = os.environ["POCKETDECK_SSH_HOST"]
ev["_harness"] = "claude"
tp = ev.get("transcript_path")
hn = ev.get("hook_event_name", "")
# Extract latest assistant reply + usage from the tail of transcript_path so
# remote SSH/LAN sessions show replies, context bars, and usage on the tablet.
if tp and hn in ("Stop", "Notification", "PreToolUse", "PostToolUse") and os.path.isfile(tp):
    try:
        sz = os.path.getsize(tp)
        with open(tp, "rb") as f:
            if sz > 131072:
                f.seek(sz - 131072)
                f.readline()
            tail = f.read().decode("utf-8", "ignore")
        for line in reversed(tail.splitlines()):
            if "\"assistant\"" not in line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if rec.get("type") != "assistant" or not isinstance(rec.get("message"), dict):
                continue
            msg = rec["message"]
            model = msg.get("model") or ""
            if model and not model.startswith("<"):
                ev["_model"] = model
            content = msg.get("content")
            if isinstance(content, list):
                txt = "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
            elif isinstance(content, str):
                txt = content
            else:
                txt = ""
            if txt.strip():
                ev["_reply"] = txt.strip()[:3000]
            u = msg.get("usage")
            if isinstance(u, dict):
                ev["_usage"] = {
                    "id": str(msg.get("id") or rec.get("uuid") or ""),
                    "model": model,
                    "input_tokens": int(u.get("input_tokens") or 0),
                    "output_tokens": int(u.get("output_tokens") or 0),
                    "cache_read_input_tokens": int(u.get("cache_read_input_tokens") or 0),
                    "cache_creation_input_tokens": int(u.get("cache_creation_input_tokens") or 0),
                }
            break
    except Exception:
        pass
sys.stdout.write(json.dumps(ev))
' 2>/dev/null)
else
  PAYLOAD=$(cat)
fi

[ -z "$PAYLOAD" ] && exit 0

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
exit 0
