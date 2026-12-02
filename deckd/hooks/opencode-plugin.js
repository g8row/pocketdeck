// PocketDeck plugin for OpenCode (~/.config/opencode/plugins/pocketdeck.js).
// Zero external dependencies; forwards session, tool, reply, token usage, and
// optional permission prompts to deckd (local, SSH RemoteForward, or LAN).
//
// Environment overrides (also read from ~/.local/share/pocketdeck/env.sh if set):
//   POCKETDECK_URL       default http://127.0.0.1:7778
//   POCKETDECK_TOKEN     optional Bearer token (for LAN/Tailscale mode)
//   POCKETDECK_HOST      override short hostname
//   POCKETDECK_SSH_HOST  SSH config alias for this remote machine
//   POCKETDECK_GATE      set to "1" to hold permission.ask for tablet approval

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

function loadEnvFile() {
  const out = {};
  try {
    const p = join(os.homedir(), ".local", "share", "pocketdeck", "env.sh");
    if (!existsSync(p)) return out;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?(POCKETDECK_[A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
    }
  } catch {}
  return out;
}

const fileEnv = loadEnvFile();
const env = (k, fallback = "") => process.env[k] || fileEnv[k] || fallback;

const URL_BASE = env("POCKETDECK_URL", "http://127.0.0.1:7778").replace(/\/+$/, "");
const TOKEN = env("POCKETDECK_TOKEN");
const HOST = env("POCKETDECK_HOST", (os.hostname() || "localhost").split(".")[0]);
const SSH_HOST = env("POCKETDECK_SSH_HOST");
const GATE_ON = env("POCKETDECK_GATE") === "1";

function headers() {
  const h = { "content-type": "application/json" };
  if (TOKEN) h.authorization = `Bearer ${TOKEN}`;
  return h;
}

async function post(path, payload, timeoutMs = 1000) {
  try {
    const res = await fetch(`${URL_BASE}${path}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

export const PocketDeckPlugin = async ({ directory, worktree }) => {
  const cwd = directory || worktree || process.cwd();
  const base = (sessionId) => ({
    harness: "opencode",
    host: HOST,
    ...(SSH_HOST ? { sshHost: SSH_HOST } : {}),
    sessionId: String(sessionId || "opencode"),
    cwd,
  });

  return {
    event: async ({ event }) => {
      if (!event || typeof event !== "object") return;
      const props = event.properties || {};
      const sid = props.sessionID || props.sessionId || props.info?.sessionID || props.info?.id || "opencode";
      switch (event.type) {
        case "session.created":
          await post("/agent", { ...base(sid), event: "session_start", name: props.info?.title || undefined });
          break;
        case "session.idle":
          await post("/agent", { ...base(sid), event: "turn_end" });
          break;
        case "session.deleted":
          await post("/agent", { ...base(sid), event: "session_end" });
          break;
        case "message.updated": {
          const info = props.info || props.message || {};
          const role = info.role;
          if (role === "user") {
            const text = typeof info.text === "string" ? info.text : "";
            if (text) await post("/agent", { ...base(sid), event: "prompt", prompt: text });
          } else if (role === "assistant") {
            const model = info.modelID || info.model || "";
            const tk = info.tokens || info.usage;
            const usage = tk
              ? {
                  id: String(info.id || ""),
                  model,
                  input: Number(tk.input || 0),
                  output: Number(tk.output || 0),
                  cacheRead: Number(tk.cache?.read || tk.cacheRead || 0),
                  cacheWrite: Number(tk.cache?.write || tk.cacheWrite || 0),
                }
              : undefined;
            const parts = Array.isArray(props.parts) ? props.parts : Array.isArray(info.parts) ? info.parts : [];
            const reply =
              parts
                .filter((p) => p?.type === "text" && typeof p.text === "string")
                .map((p) => p.text)
                .join("\n") ||
              (typeof info.text === "string" ? info.text : "");
            if (reply || usage || model) {
              await post("/agent", {
                ...base(sid),
                event: "heartbeat",
                ...(model ? { model } : {}),
                ...(reply ? { reply } : {}),
                ...(usage ? { usage } : {}),
              });
            }
          }
          break;
        }
      }
    },

    "tool.execute.before": async (input, output) => {
      const sid = input?.sessionID || input?.sessionId || "opencode";
      await post("/agent", {
        ...base(sid),
        event: "tool_start",
        tool: {
          id: input?.callID || input?.id,
          name: String(input?.tool || "tool"),
          input: output?.args && typeof output.args === "object" ? output.args : {},
        },
      });
    },

    "tool.execute.after": async (input, output) => {
      const sid = input?.sessionID || input?.sessionId || "opencode";
      await post("/agent", {
        ...base(sid),
        event: "tool_end",
        tool: {
          id: input?.callID || input?.id,
          name: String(input?.tool || "tool"),
          ok: !output?.error,
          ...(output?.error ? { error: String(output.error) } : {}),
        },
      });
    },

    "permission.ask": async (perm, output) => {
      const sid = perm?.sessionID || perm?.sessionId || "opencode";
      const payload = {
        ...base(sid),
        event: "permission",
        tool: {
          name: String(perm?.type || perm?.tool || "permission"),
          input: perm?.metadata && typeof perm.metadata === "object" ? perm.metadata : { command: perm?.title || "" },
        },
      };
      if (!GATE_ON) {
        await post("/agent", payload, 1000);
        return;
      }
      const txt = await post("/agent/permission", payload, 28_000);
      if (!txt) return;
      try {
        const res = JSON.parse(txt);
        if (res.decision === "allow") output.status = "allow";
        else if (res.decision === "deny") output.status = "deny";
      } catch {}
    },
  };
};

export default PocketDeckPlugin;
