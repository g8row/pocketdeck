#!/usr/bin/env bun
// PocketDeck agent harness installer & test CLI (`./pd agents <cmd>`).
//
// Commands:
//   status                                         show local harness & deckd status
//   install <claude|gemini|opencode|all> [--gate]  install local hooks/plugins (idempotent, backs up JSON)
//   uninstall <claude|gemini|opencode|all>         remove only PocketDeck entries
//   install-remote <ssh-host> <harnesses> [--gate] [--url <url>] [--token <tok>]
//                                                  deploy hooks/plugin to a remote SSH machine
//   test [--harness <h>] [--host <name>] [--url <url>] [--token <tok>]
//                                                  send a synthetic test session to deckd

import { $ } from "bun";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

export type TargetHarness = "claude" | "agy" | "gemini" | "opencode";
export const ALL_HARNESSES: readonly TargetHarness[] = ["claude", "agy", "gemini", "opencode"];

export const CLAUDE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStop",
  "PreCompact",
  "Stop",
  "SessionEnd",
] as const;

export const GEMINI_EVENTS = [
  "SessionStart",
  "BeforeAgent",
  "BeforeTool",
  "AfterTool",
  "AfterModel",
  "AfterAgent",
  "Notification",
  "SessionEnd",
] as const;

type HookEntry = { name?: string; type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
type SettingsObj = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

const isPdClaudeCmd = (cmd: unknown): boolean =>
  typeof cmd === "string" &&
  (/(?:^|[\s/"'])claude-(?:hook|gate)\.sh(?:$|[\s"'])/.test(cmd) ||
    /\bdeckd(?:-[a-z0-9_-]+)?["']?\s+(?:hook|gate)\b/.test(cmd));

const isPdGeminiCmd = (cmd: unknown): boolean =>
  typeof cmd === "string" && /(?:^|[\s/"'])gemini-(?:hook|gate)\.sh(?:$|[\s"'])/.test(cmd);

function stripMatching(groups: HookGroup[] | undefined, pred: (cmd: unknown) => boolean): HookGroup[] {
  if (!Array.isArray(groups)) return [];
  const kept: HookGroup[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const inner = Array.isArray(g.hooks) ? g.hooks.filter((h) => !pred(h?.command)) : [];
    if (inner.length > 0) kept.push({ ...g, hooks: inner });
  }
  return kept;
}

/** Pure merge for ~/.claude/settings.json (includes PostToolUse/Failure for exact durations). */
export function mergeClaudeSettings(raw: SettingsObj, opts: { hookCmd: string; gateCmd: string; gate: boolean }): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const hooks: Record<string, HookGroup[]> = { ...((next.hooks as Record<string, HookGroup[]>) ?? {}) };
  for (const ev of CLAUDE_EVENTS) {
    const cleaned = stripMatching(hooks[ev], isPdClaudeCmd);
    cleaned.push({ hooks: [{ type: "command", command: opts.hookCmd, timeout: 3 }] });
    hooks[ev] = cleaned;
  }
  const cleanedGate = stripMatching(hooks.PermissionRequest, isPdClaudeCmd);
  if (opts.gate) cleanedGate.push({ hooks: [{ type: "command", command: opts.gateCmd, timeout: 60 }] });
  if (cleanedGate.length) hooks.PermissionRequest = cleanedGate;
  else delete hooks.PermissionRequest;
  next.hooks = hooks;
  return next;
}

export function removeClaudeSettings(raw: SettingsObj): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  if (!next.hooks || typeof next.hooks !== "object") return next;
  const hooks: Record<string, HookGroup[]> = { ...(next.hooks as Record<string, HookGroup[]>) };
  for (const ev of [...CLAUDE_EVENTS, "PermissionRequest"]) {
    if (!(ev in hooks)) continue;
    const cleaned = stripMatching(hooks[ev], isPdClaudeCmd);
    if (cleaned.length) hooks[ev] = cleaned;
    else delete hooks[ev];
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Pure merge for ~/.gemini/settings.json (uses matcher "*" + ms timeout per Gemini CLI spec). */
export function mergeGeminiSettings(raw: SettingsObj, opts: { hookCmd: string; gateCmd: string; gate: boolean }): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const hooks: Record<string, HookGroup[]> = { ...((next.hooks as Record<string, HookGroup[]>) ?? {}) };
  for (const ev of GEMINI_EVENTS) {
    const cleaned = stripMatching(hooks[ev], isPdGeminiCmd);
    const entry: HookEntry = {
      name: ev === "BeforeTool" && opts.gate ? "pocketdeck-gate" : "pocketdeck",
      type: "command",
      command: ev === "BeforeTool" && opts.gate ? opts.gateCmd : opts.hookCmd,
      timeout: ev === "BeforeTool" && opts.gate ? 35000 : 3000,
    };
    cleaned.push({ matcher: "*", hooks: [entry] });
    hooks[ev] = cleaned;
  }
  next.hooks = hooks;
  return next;
}

export function removeGeminiSettings(raw: SettingsObj): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  if (!next.hooks || typeof next.hooks !== "object") return next;
  const hooks: Record<string, HookGroup[]> = { ...(next.hooks as Record<string, HookGroup[]>) };
  for (const ev of GEMINI_EVENTS) {
    if (!(ev in hooks)) continue;
    const cleaned = stripMatching(hooks[ev], isPdGeminiCmd);
    if (cleaned.length) hooks[ev] = cleaned;
    else delete hooks[ev];
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

function readJson(path: string): SettingsObj {
  if (!existsSync(path)) return {};
  const txt = readFileSync(path, "utf8").trim();
  return txt ? (JSON.parse(txt) as SettingsObj) : {};
}

function writeJsonAtomic(path: string, obj: SettingsObj): void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && !existsSync(`${path}.pocketdeck.bak`)) {
    copyFileSync(path, `${path}.pocketdeck.bak`);
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  renameSync(tmp, path);
}

export function installLocalHarness(
  harness: TargetHarness,
  opts: { home?: string; hooksDir?: string; gate?: boolean } = {},
): string {
  const home = opts.home ?? os.homedir();
  const hooksDir = opts.hooksDir ?? join(import.meta.dir, "hooks");
  const gate = !!opts.gate;
  if (harness === "claude") {
    const p = join(home, ".claude", "settings.json");
    const next = mergeClaudeSettings(readJson(p), {
      hookCmd: join(hooksDir, "claude-hook.sh"),
      gateCmd: join(hooksDir, "claude-gate.sh"),
      gate,
    });
    writeJsonAtomic(p, next);
    return `${p} (${CLAUDE_EVENTS.length} hooks${gate ? " + permission gate" : ""})`;
  }
  if (harness === "agy") {
    const p = join(home, ".gemini", "config", "hooks.json");
    const cmd = join(hooksDir, "agy-hook.sh");
    const gateCmd = join(hooksDir, "agy-gate.sh");
    const cur = readJson(p) as Record<string, any>;
    const h = { type: "command", command: cmd, timeout: 3 };
    const preToolUse: HookGroup[] = [{ matcher: "ask_question", hooks: [h] }];
    if (gate) {
      preToolUse.push({
        matcher: "run_command",
        hooks: [{ type: "command", command: gateCmd, timeout: 35 }],
      });
    }
    cur.pocketdeck = {
      enabled: true,
      SessionStart: [h],
      PreInvocation: [h],
      PreToolUse: preToolUse,
      PostToolUse: [{ matcher: "*", hooks: [h] }],
      PostInvocation: [h],
      Stop: [h],
    };
    writeJsonAtomic(p, cur);
    return `${p} (Antigravity lifecycle + ask_question alert${gate ? " + run_command gate" : ""})`;
  }
  if (harness === "gemini") {
    const p = join(home, ".gemini", "settings.json");
    const next = mergeGeminiSettings(readJson(p), {
      hookCmd: join(hooksDir, "gemini-hook.sh"),
      gateCmd: join(hooksDir, "gemini-gate.sh"),
      gate,
    });
    writeJsonAtomic(p, next);
    return `${p} (${GEMINI_EVENTS.length} hooks${gate ? " + BeforeTool gate" : ""})`;
  }
  const dest = join(home, ".config", "opencode", "plugins", "pocketdeck.js");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(hooksDir, "opencode-plugin.js"), dest);
  return `${dest}${gate ? " (set POCKETDECK_GATE=1 to enable tablet permission gate)" : ""}`;
}

export function uninstallLocalHarness(harness: TargetHarness, opts: { home?: string } = {}): string {
  const home = opts.home ?? os.homedir();
  if (harness === "claude") {
    const p = join(home, ".claude", "settings.json");
    if (!existsSync(p)) return `${p} (not present)`;
    writeJsonAtomic(p, removeClaudeSettings(readJson(p)));
    return `removed PocketDeck hooks from ${p}`;
  }
  if (harness === "agy") {
    const p = join(home, ".gemini", "config", "hooks.json");
    if (!existsSync(p)) return `${p} (not present)`;
    const cur = readJson(p) as Record<string, any>;
    delete cur.pocketdeck;
    writeJsonAtomic(p, cur);
    return `removed PocketDeck hooks from ${p}`;
  }
  if (harness === "gemini") {
    const p = join(home, ".gemini", "settings.json");
    if (!existsSync(p)) return `${p} (not present)`;
    writeJsonAtomic(p, removeGeminiSettings(readJson(p)));
    return `removed PocketDeck hooks from ${p}`;
  }
  const dest = join(home, ".config", "opencode", "plugins", "pocketdeck.js");
  if (!existsSync(dest)) return `${dest} (not present)`;
  rmSync(dest, { force: true });
  return `removed ${dest}`;
}

export function parseHarnesses(arg: string | undefined): TargetHarness[] {
  if (!arg || arg === "all") return [...ALL_HARNESSES];
  const parts = arg
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: TargetHarness[] = [];
  for (const p of parts) {
    if (p === "all") return [...ALL_HARNESSES];
    if (p === "claude" || p === "agy" || p === "gemini" || p === "opencode") {
      if (!out.includes(p)) out.push(p);
    } else {
      throw new Error(`unknown harness "${p}" (choose: claude, agy, gemini, opencode, or all)`);
    }
  }
  return out.length ? out : [...ALL_HARNESSES];
}

async function cmdStatus() {
  const home = os.homedir();
  const checkJson = (p: string, pred: (cmd: unknown) => boolean) => {
    if (!existsSync(p)) return { exists: false, count: 0 };
    try {
      const s = readJson(p);
      let count = 0;
      for (const groups of Object.values((s.hooks as Record<string, HookGroup[]>) ?? {})) {
        if (!Array.isArray(groups)) continue;
        if (groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => pred(h?.command)))) count++;
      }
      return { exists: true, count };
    } catch {
      return { exists: true, count: -1 };
    }
  };
  const cl = checkJson(join(home, ".claude", "settings.json"), isPdClaudeCmd);
  const agyPath = join(home, ".gemini", "config", "hooks.json");
  const agyTxt = existsSync(agyPath) ? readFileSync(agyPath, "utf8") : "";
  const agyInstalled = /agy-hook|pocketdeck/.test(agyTxt);
  const agyGate = /agy-gate/.test(agyTxt);
  const gm = checkJson(join(home, ".gemini", "settings.json"), isPdGeminiCmd);
  const oc = existsSync(join(home, ".config", "opencode", "plugins", "pocketdeck.js"));
  const url = (process.env.POCKETDECK_URL || `http://127.0.0.1:${process.env.DECKD_HOOK_PORT || 7778}`).replace(/\/+$/, "");

  console.log("Local harnesses:");
  console.log(`  claude    ${cl.count > 0 ? `installed (${cl.count} events)` : "not installed"}   ~/.claude/settings.json`);
  console.log(`  agy       ${agyInstalled ? (agyGate ? "installed (+ gate)" : "installed") : "not installed"}   ~/.gemini/config/hooks.json`);
  console.log(`  gemini    ${gm.count > 0 ? `installed (${gm.count} events)` : "not installed"}   ~/.gemini/settings.json`);
  console.log(`  opencode  ${oc ? "installed" : "not installed"}   ~/.config/opencode/plugins/pocketdeck.js`);

  console.log("\ndeckd endpoint:");
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const h = (await r.json()) as { clients?: number; lan?: boolean };
      console.log(`  ok    ${url} (tablets: ${h.clients ?? 0}, lan listener: ${h.lan ? "on" : "off"})`);
    } else {
      console.log(`  WARN  ${url} returned HTTP ${r.status}`);
    }
  } catch {
    console.log(`  DOWN  ${url} not reachable (start with: ./pd deckd)`);
  }
}

async function cmdInstallRemote(sshHost: string, targets: TargetHarness[], opts: { gate: boolean; url?: string; token?: string }) {
  const hooksDir = join(import.meta.dir, "hooks");
  console.log(`▸ Installing [${targets.join(", ")}] on ${sshHost}...`);
  await $`ssh ${sshHost} "mkdir -p ~/.local/share/pocketdeck"`.quiet();

  const files: string[] = [];
  if (targets.includes("claude")) files.push("claude-hook.sh", "claude-gate.sh");
  if (targets.includes("agy")) files.push("agy-hook.sh", "agy-gate.sh");
  if (targets.includes("gemini")) files.push("gemini-hook.sh", "gemini-gate.sh");
  if (targets.includes("opencode")) files.push("opencode-plugin.js");
  for (const f of files) {
    await $`scp -q ${join(hooksDir, f)} ${`${sshHost}:~/.local/share/pocketdeck/${f}`}`;
  }
  await $`ssh ${sshHost} "chmod +x ~/.local/share/pocketdeck/*.sh 2>/dev/null || true"`.quiet();

  const envLines = [
    "# Managed by PocketDeck (pd agents install-remote)",
    `export POCKETDECK_SSH_HOST=${JSON.stringify(sshHost)}`,
    ...(opts.url ? [`export POCKETDECK_URL=${JSON.stringify(opts.url)}`] : []),
    ...(opts.token ? [`export POCKETDECK_TOKEN=${JSON.stringify(opts.token)}`] : []),
    ...(opts.gate ? [`export POCKETDECK_GATE=1`] : []),
  ].join("\n");
  await $`ssh ${sshHost} "cat > ~/.local/share/pocketdeck/env.sh && chmod 600 ~/.local/share/pocketdeck/env.sh" < ${new Response(envLines + "\n")}`.quiet();

  // Remote config merge via python3 (standard on Linux/macOS SSH boxes)
  const py = `
import json, os, shutil
home = os.path.expanduser("~")
base = os.path.join(home, ".local", "share", "pocketdeck")
targets = ${JSON.stringify(targets)}
gate = ${opts.gate ? "True" : "False"}

def load(p):
    if not os.path.isfile(p): return {}
    txt = open(p).read().strip()
    return json.loads(txt) if txt else {}

def save(p, obj):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    bak = p + ".pocketdeck.bak"
    if os.path.isfile(p) and not os.path.isfile(bak): shutil.copy2(p, bak)
    tmp = p + ".tmp"
    with open(tmp, "w") as f: json.dump(obj, f, indent=2); f.write("\\n")
    os.replace(tmp, p)

def strip(groups, needle):
    out = []
    for g in (groups or []):
        if not isinstance(g, dict): continue
        hs = [h for h in g.get("hooks", []) if needle not in str(h.get("command", ""))]
        if hs: out.append({**g, "hooks": hs})
    return out

if "claude" in targets:
    p = os.path.join(home, ".claude", "settings.json")
    s = load(p); h = s.get("hooks") or {}
    for ev in ${JSON.stringify(CLAUDE_EVENTS)}:
        g = strip(h.get(ev), "claude-")
        g.append({"hooks": [{"type": "command", "command": os.path.join(base, "claude-hook.sh"), "timeout": 3}]})
        h[ev] = g
    gg = strip(h.get("PermissionRequest"), "claude-")
    if gate:
        gg.append({"hooks": [{"type": "command", "command": os.path.join(base, "claude-gate.sh"), "timeout": 60}]})
    if gg: h["PermissionRequest"] = gg
    else: h.pop("PermissionRequest", None)
    s["hooks"] = h; save(p, s)
    print("  ok  claude   ->", p)

if "agy" in targets:
    p = os.path.join(home, ".gemini", "config", "hooks.json")
    s = load(p)
    h = {"type": "command", "command": os.path.join(base, "agy-hook.sh"), "timeout": 3}
    pre = [{"matcher": "ask_question", "hooks": [h]}]
    if gate:
        pre.append({"matcher": "run_command", "hooks": [{"type": "command", "command": os.path.join(base, "agy-gate.sh"), "timeout": 35}]})
    s["pocketdeck"] = {
        "enabled": True,
        "SessionStart": [h],
        "PreInvocation": [h],
        "PreToolUse": pre,
        "PostToolUse": [{"matcher": "*", "hooks": [h]}],
        "PostInvocation": [h],
        "Stop": [h],
    }
    save(p, s)
    print("  ok  agy      ->", p)

if "gemini" in targets:
    p = os.path.join(home, ".gemini", "settings.json")
    s = load(p); h = s.get("hooks") or {}
    for ev in ${JSON.stringify(GEMINI_EVENTS)}:
        g = strip(h.get(ev), "gemini-")
        use_gate = gate and ev == "BeforeTool"
        g.append({"matcher": "*", "hooks": [{
            "name": "pocketdeck-gate" if use_gate else "pocketdeck",
            "type": "command",
            "command": os.path.join(base, "gemini-gate.sh" if use_gate else "gemini-hook.sh"),
            "timeout": 35000 if use_gate else 3000,
        }]})
        h[ev] = g
    s["hooks"] = h; save(p, s)
    print("  ok  gemini   ->", p)

if "opencode" in targets:
    dst = os.path.join(home, ".config", "opencode", "plugins", "pocketdeck.js")
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(os.path.join(base, "opencode-plugin.js"), dst)
    print("  ok  opencode ->", dst)
`;
  const r = await $`ssh ${sshHost} python3 - < ${new Response(py)}`;
  process.stdout.write(r.stdout.toString());

  if (!opts.url) {
    console.log(`\nAdd this to your local ~/.ssh/config so ${sshHost} reaches local deckd automatically:\n`);
    console.log(`Host ${sshHost}`);
    console.log(`    RemoteForward 7778 127.0.0.1:7778`);
    console.log(`\nThen reconnect and verify from ${sshHost}:`);
    console.log(`    curl -s http://127.0.0.1:7778/health`);
  } else {
    console.log(`\nConfigured ${sshHost} to post directly to ${opts.url}.`);
  }
}

async function cmdTest(opts: { harness: string; host: string; url: string; token?: string }) {
  const base = opts.url.replace(/\/+$/, "");
  const sid = `test-${Date.now() % 100000}`;
  const hdrs: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) hdrs.authorization = `Bearer ${opts.token}`;
  const send = async (body: Record<string, unknown>) => {
    const r = await fetch(`${base}/agent`, { method: "POST", headers: hdrs, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };

  console.log(`Sending test session (${opts.harness}@${opts.host}) to ${base}/agent ...`);
  await send({ harness: opts.harness, host: opts.host, sessionId: sid, cwd: "/tmp/pocketdeck-test", event: "prompt", prompt: "Verify PocketDeck AGENTS connection" });
  await send({
    harness: opts.harness,
    host: opts.host,
    sessionId: sid,
    cwd: "/tmp/pocketdeck-test",
    event: "tool_start",
    tool: { id: "t1", name: "Bash", input: { command: "echo hello pocketdeck", description: "Running smoke check" } },
  });
  await Bun.sleep(400);
  await send({ harness: opts.harness, host: opts.host, sessionId: sid, event: "tool_end", tool: { id: "t1", name: "Bash", ok: true } });
  await send({
    harness: opts.harness,
    host: opts.host,
    sessionId: sid,
    event: "turn_end",
    model: opts.harness === "gemini" ? "gemini-2.5-pro" : "claude-sonnet-4-6",
    reply: `Test session from ${opts.harness} on ${opts.host} arrived cleanly.`,
    usage: { id: `${sid}-u1`, input: 1200, output: 180, cacheRead: 400, cacheWrite: 0 },
  });
  console.log("ok — check the AGENTS pane on the tablet.");
}

function usage() {
  console.log(`pd agents: install and test agent harness hooks (docs/agents/README.md)

  pd agents status
  pd agents install <claude|agy|gemini|opencode|all> [--gate]
  pd agents uninstall <claude|agy|gemini|opencode|all>
  pd agents install-remote <ssh-host> <claude|agy|gemini|opencode|all> [--gate] [--url <url>] [--token <tok>]
  pd agents test [--harness claude|agy|gemini|opencode|custom] [--host <name>] [--url <url>] [--token <tok>]`);
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const sub = args[0] ?? "help";
  const flag = (name: string) => args.includes(name);
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const pos = args.slice(1).filter((a, i, arr) => !a.startsWith("--") && !(i > 0 && ["--url", "--token", "--harness", "--host"].includes(arr[i - 1]!)));

  try {
    if (sub === "status") {
      await cmdStatus();
    } else if (sub === "install") {
      const targets = parseHarnesses(pos[0]);
      const gate = flag("--gate");
      for (const h of targets) console.log(`  ok  ${h.padEnd(8)} -> ${installLocalHarness(h, { gate })}`);
    } else if (sub === "uninstall") {
      const targets = parseHarnesses(pos[0]);
      for (const h of targets) console.log(`  ok  ${h.padEnd(8)} -> ${uninstallLocalHarness(h)}`);
    } else if (sub === "install-remote") {
      const sshHost = pos[0];
      if (!sshHost) throw new Error("missing <ssh-host>");
      const targets = parseHarnesses(pos[1]);
      await cmdInstallRemote(sshHost, targets, { gate: flag("--gate"), url: opt("--url"), token: opt("--token") });
    } else if (sub === "test") {
      await cmdTest({
        harness: opt("--harness") ?? "custom",
        host: opt("--host") ?? (os.hostname() || "localhost").split(".")[0]!,
        url: opt("--url") ?? (process.env.POCKETDECK_URL || `http://127.0.0.1:${process.env.DECKD_HOOK_PORT || 7778}`),
        token: opt("--token") ?? process.env.POCKETDECK_TOKEN,
      });
    } else {
      usage();
      process.exit(sub === "help" || sub === "-h" || sub === "--help" ? 0 : 2);
    }
  } catch (e: any) {
    console.error(`pd agents: ${e?.message ?? e}`);
    process.exit(1);
  }
}
