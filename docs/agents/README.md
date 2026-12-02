# Agents: Multi-Harness & Remote Machine Setup

PocketDeck's **AGENTS** and **USAGE** panes track live coding agents across your local machine and remote SSH or LAN/Tailscale hosts. All harnesses speak to `deckd` through one HTTP API (`POST /agent`, `POST /agent/permission`, `POST /agent/usage`).

## Supported Harnesses

| Harness | Live status & tools | Replies & context | Tablet approval gate | Remote SSH / LAN | Usage pane |
|---|---|---|---|---|---|
| **Claude Code** | ✅ hooks | ✅ local tail + remote hook | ✅ `PermissionRequest` (opt-in) | ✅ | ✅ local + remote |
| **Antigravity (`agy`)** | ✅ `hooks.json` | ✅ `transcript.jsonl` tail | ✅ `PreToolUse` `run_command` (opt-in) + read-only `ask_question` alert | ✅ | ✅ pushed live |
| **Gemini CLI** | ✅ hooks | ✅ `AfterAgent` + `AfterModel` | ✅ `BeforeTool` (opt-in) | ✅ | ✅ local + remote |
| **OpenCode** | ✅ zero-dep plugin | ✅ `message.updated` | ✅ `permission.ask` (opt-in) | ✅ | ✅ pushed live |
| **Custom / Webhook** | ✅ `POST /agent` | ✅ optional `reply` field | ✅ optional `/agent/permission` | ✅ | ✅ `POST /agent/usage` |

---

## 1. Quick Local Install (Recommended)

### Option A — PocketDeck Desktop App (one-click, no repo checkout needed)

Open **PocketDeck → Open Customizer… → 05 · Agents**:
- Click **install** (or **+ gate** to enable tablet permission approvals) next to **Claude Code**, **Antigravity (`agy`)**, **Gemini CLI**, or **OpenCode**.
- In the packaged desktop app (`.deb`, `.rpm`, `.AppImage`, `.dmg`), the bundled `deckd` sidecar handles Claude, Antigravity, and Gemini hooks directly (`deckd hook`, `deckd gate`, `deckd agy-hook`, `deckd agy-gate`, `deckd gemini-hook`, `deckd gemini-gate`) and writes the zero-dependency OpenCode plugin automatically — no Bun, `curl`, or repo checkout required.
- Click **send test** to confirm a session appears on the tablet.

### Option B — CLI (from a repo checkout)

Use the built-in CLI to install hooks/plugins safely (idempotent; backs up existing config files as `*.pocketdeck.bak` before editing and preserves all other user hooks):

```sh
./pd agents status                       # check what is installed and whether deckd is reachable
./pd agents install claude               # Claude Code (~/.claude/settings.json)
./pd agents install gemini               # Gemini CLI (~/.gemini/settings.json)
./pd agents install opencode             # OpenCode (~/.config/opencode/plugins/pocketdeck.js)
./pd agents install all                  # all three at once
./pd agents install all --gate           # also enable tablet allow/deny permission prompts
./pd agents test                         # send a synthetic session to verify the tablet
```

To remove only PocketDeck's entries later:

```sh
./pd agents uninstall all
```

---

## 2. Manual Install by Harness

If you prefer managing dotfiles by hand instead of running `./pd agents install`, use the exact configurations below. Replace `/ABS/PATH/pocketdeck` with the absolute path to your checkout.

### Claude Code (`~/.claude/settings.json`)

```json
{
  "hooks": {
    "SessionStart":       [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "UserPromptSubmit":   [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "PreToolUse":         [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "PostToolUse":        [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "Notification":       [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "SubagentStop":       [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "PreCompact":         [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "Stop":               [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }],
    "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-hook.sh", "timeout": 3 }] }]
  }
}
```

**Optional permission gate** (approve Bash commands, plans, and multiple-choice questions on the tablet; falls back cleanly to the terminal on timeout or when offline):

```json
"PermissionRequest": [{ "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/claude-gate.sh", "timeout": 60 }] }]
```

### Antigravity (`~/.gemini/config/hooks.json`)

Antigravity (`agy` / Antigravity 2.0 / IDE) reads lifecycle hooks from `~/.gemini/config/hooks.json` (global) or `.agents/hooks.json` (per-project). Add a `"pocketdeck"` entry:

```json
{
  "pocketdeck": {
    "enabled": true,
    "SessionStart":   [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }],
    "PreInvocation":  [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }],
    "PreToolUse": [
      { "matcher": "ask_question", "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }] },
      { "matcher": "run_command",  "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-gate.sh", "timeout": 35 }] }
    ],
    "PostToolUse":    [{ "matcher": "*", "hooks": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }] }],
    "PostInvocation": [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }],
    "Stop":           [{ "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/agy-hook.sh", "timeout": 3 }]
  }
}
```

Or click **install** / **+ gate** next to **antigravity (agy)** in **PocketDeck Customizer → 05 · Agents** (or run `./pd agents install agy` / `./pd agents install agy --gate`):
- **`ask_question` (always enabled):** posts the question and choices to the tablet as a read-only alert (`AGY ASKS`) and immediately returns `{"decision":"allow"}` so Antigravity opens its prompt without blocking.
- **`run_command` gate (opt-in via `--gate` / `+ gate`):** holds on `/agent/permission` for a tablet allow/deny tap, and always falls back to `{"decision":"ask"}` on timeout or when `deckd`/tablet is offline (respecting Antigravity's Always Allow cache). Note that `PreToolUse` fires on every `run_command` invocation, not only uncached ones, so it is scoped strictly to `run_command` and left opt-in.

### Gemini CLI (`~/.gemini/settings.json`)

Gemini CLI requires hook scripts to print **strictly valid JSON** on stdout (`{}`) and exit `0`; `gemini-hook.sh` and `gemini-gate.sh` enforce this even when `deckd` is offline.

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "BeforeAgent":  [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "BeforeTool":   [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "AfterTool":    [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "AfterModel":   [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "AfterAgent":   [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "Notification": [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }],
    "SessionEnd":   [{ "matcher": "*", "hooks": [{ "name": "pocketdeck", "type": "command", "command": "/ABS/PATH/pocketdeck/deckd/hooks/gemini-hook.sh", "timeout": 3000 }] }]
  }
}
```

**Optional permission gate:** swap the `BeforeTool` command to `gemini-gate.sh` with `"timeout": 35000`.

### OpenCode (`~/.config/opencode/plugins/pocketdeck.js`)

OpenCode loads ESM plugins automatically from `~/.config/opencode/plugins/`. Copy the zero-dependency plugin:

```sh
mkdir -p ~/.config/opencode/plugins
cp /ABS/PATH/pocketdeck/deckd/hooks/opencode-plugin.js ~/.config/opencode/plugins/pocketdeck.js
```

**Optional permission gate:** export `POCKETDECK_GATE=1` in your shell (or `~/.local/share/pocketdeck/env.sh`) so `permission.ask` pauses for a tablet allow/deny tap.

---

## 3. Remote SSH Machines (Recommended Default)

No ports need to be exposed on your network. `deckd` stays bound strictly to `127.0.0.1:7778`, and your SSH client tunnels port `7778` back from each remote machine.

### Step 1: Install hooks on the remote machine

```sh
./pd agents install-remote buildbox claude,gemini,opencode
# or with tablet permission approvals enabled:
./pd agents install-remote buildbox all --gate
```

This copies only the self-contained hook scripts/plugin to `~/.local/share/pocketdeck/` on `buildbox`, writes `~/.local/share/pocketdeck/env.sh` (`POCKETDECK_SSH_HOST="buildbox"`), and merges the remote harness configs safely.

### Step 2: Add `RemoteForward` to your local `~/.ssh/config`

```sshconfig
Host buildbox
    RemoteForward 7778 127.0.0.1:7778
```

Reconnect to `buildbox` and verify the tunnel:

```sh
curl -s http://127.0.0.1:7778/health
# {"clients":1,"bundle":"...","lan":false}
```

Remote sessions appear on the tablet as `project@buildbox`, keep their replies/context/tokens synced (no shared filesystem needed), and gain an **`ssh`** button on the bottom bar that opens a local terminal directly inside the remote project directory.

> **Tip:** If a machine's `hostname -s` differs from your SSH config alias, `install-remote` sets `POCKETDECK_SSH_HOST` automatically. You can also map names in `deck.config.json` under `agents.sshHosts`.

---

## 4. Always-On LAN / Tailscale Hosts (Opt-In)

For headless servers or machines where you don't hold an interactive SSH session open, enable `deckd`'s dedicated bearer-authenticated agent listener:

```sh
# On the host running deckd (e.g. Tailscale IP; token must be >= 16 characters)
export DECKD_AGENT_BIND="100.64.0.10:7779"
export DECKD_AGENT_TOKEN="$(openssl rand -hex 24)"
```

Security guarantee:
- `deckd` **refuses** to bind any non-loopback address unless `DECKD_AGENT_TOKEN` is at least 16 characters.
- The LAN listener serves **only** `POST /agent`, `POST /agent/permission`, `POST /agent/usage`, and `GET /health` behind constant-time `Authorization: Bearer` validation.
- **Deck Studio (`/`, `/api/*`) stays strictly on `127.0.0.1:7778`** and is never reachable on the LAN listener.

Deploy to a remote host using `--url` and `--token`:

```sh
./pd agents install-remote gpu01 all \
  --url "http://100.64.0.10:7779" \
  --token "$DECKD_AGENT_TOKEN"
```

---

## 5. Custom Harnesses & Generic HTTP Webhook

Any script, CI runner, or other coding agent (Codex, Aider, custom loops) can report to the **AGENTS** and **USAGE** panes with a single `curl`.

### Shorthand (3 fields)

```sh
curl -s -X POST http://127.0.0.1:7778/agent \
  -H 'content-type: application/json' \
  -d '{"session":"nightly-build","harness":"custom","host":"buildbox","state":"working","detail":"running integration tests"}'
```

Valid shorthand `state` values: `idle`, `working`, `waiting`, `done`, `end`.

### Full Canonical Schema (`POST /agent`)

```json
{
  "harness": "custom",
  "host": "buildbox",
  "sshHost": "buildbox",
  "sessionId": "job-42",
  "cwd": "/srv/api",
  "name": "api",
  "event": "turn_end",
  "model": "gpt-5",
  "prompt": "run the benchmark suite",
  "reply": "All 18 benchmarks passed; p95 improved by 14%.",
  "usage": {
    "id": "msg-42",
    "input": 4200,
    "output": 380,
    "cacheRead": 2100,
    "cacheWrite": 0,
    "context": 6300,
    "contextLimit": 200000
  }
}
```

Supported `event` values:
`session_start` · `prompt` · `tool_start` · `tool_end` · `permission` · `notification` · `compact` · `subagent_stop` · `turn_end` · `session_end` · `heartbeat`.

### Standalone Usage Reporting (`POST /agent/usage`)

```sh
curl -s -X POST http://127.0.0.1:7778/agent/usage \
  -H 'content-type: application/json' \
  -d '{"harness":"custom","host":"buildbox","project":"api","sessionId":"job-42","model":"gpt-5","input":4200,"output":380}'
```

Remote and non-Claude usage entries are persisted in `deckd/usage-remote.jsonl` (git-ignored, auto-pruned to 7 days on startup) so restarting `deckd` keeps today's and 7-day charts intact.

---

## 6. Troubleshooting

- **`RemoteForward` warning (`remote port forwarding failed for listen port 7778`):** another SSH session from your computer already forwarded port `7778` to that host — that's harmless (the existing tunnel works for all shells on that host). Using `ControlMaster auto` in `~/.ssh/config` avoids opening duplicate tunnels.
- **Gemini CLI complains about hook output:** Gemini CLI rejects any non-JSON text on stdout. Verify with:
  `echo '{"hookEventName":"AfterAgent","session_id":"t"}' | ./deckd/hooks/gemini-hook.sh` → must print `{}` only.
- **Remote sessions appear without replies:** ensure `python3` is available on the remote machine (for Claude Code's `claude-hook.sh` transcript tail extraction). Gemini CLI and OpenCode include replies natively without Python.
- **Verify end-to-end quickly:** run `./pd agents test --harness gemini --host buildbox` (or with `--url` / `--token` for LAN mode) and watch the session appear on the tablet.
