// Multi-harness hook & plugin management (Claude Code, Gemini CLI, OpenCode)
// plus built-in fast sidecar subcommands (`deckd hook`, `deckd gate`,
// `deckd gemini-hook`, `deckd gemini-gate`) so standalone packaged app users
// get one-click setup across Linux and macOS without needing curl or a repo checkout.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
// Bundled directly into the compiled deckd sidecar binary so standalone installs can write it without repo files.
import opencodePluginSource from "./hooks/opencode-plugin.js" with { type: "text" };

export const STANDARD_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;

export const GATE_HOOK_EVENT = "PermissionRequest" as const;

export const GEMINI_HOOK_EVENTS = [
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

const isPocketDeckCommand = (cmd: unknown): boolean =>
  typeof cmd === "string" &&
  (/(?:^|[\s/"'])claude-(?:hook|gate)\.sh(?:$|[\s"'])/.test(cmd) ||
    /\bdeckd(?:-[a-z0-9_-]+)?["']?\s+(?:hook|gate)\b/.test(cmd));

const isPocketDeckGeminiCommand = (cmd: unknown): boolean =>
  typeof cmd === "string" &&
  (/(?:^|[\s/"'])gemini-(?:hook|gate)\.sh(?:$|[\s"'])/.test(cmd) ||
    /\bdeckd(?:-[a-z0-9_-]+)?["']?\s+gemini-(?:hook|gate)\b/.test(cmd));

/** Determine the command strings to register in ~/.claude/settings.json, ~/.gemini/settings.json, and ~/.gemini/config/hooks.json. */
export function resolveHookCommands(opts?: { execPath?: string; deckdDir?: string; compiled?: boolean }): {
  hookCmd: string;
  gateCmd: string;
  agyHookCmd: string;
  agyGateCmd: string;
  geminiHookCmd: string;
  geminiGateCmd: string;
  mode: "binary" | "script";
} {
  const execPath = opts?.execPath ?? process.execPath;
  const compiled = opts?.compiled ?? !/(?:^|[/\\])bun(?:\.exe)?$/i.test(execPath);
  if (compiled) {
    const q = /\s/.test(execPath) ? `"${execPath}"` : execPath;
    return {
      hookCmd: `${q} hook`,
      gateCmd: `${q} gate`,
      agyHookCmd: `${q} agy-hook`,
      agyGateCmd: `${q} agy-gate`,
      geminiHookCmd: `${q} gemini-hook`,
      geminiGateCmd: `${q} gemini-gate`,
      mode: "binary",
    };
  }
  const dir = opts?.deckdDir ?? import.meta.dir;
  return {
    hookCmd: join(dir, "hooks", "claude-hook.sh"),
    gateCmd: join(dir, "hooks", "claude-gate.sh"),
    agyHookCmd: join(dir, "hooks", "agy-hook.sh"),
    agyGateCmd: join(dir, "hooks", "agy-gate.sh"),
    geminiHookCmd: join(dir, "hooks", "gemini-hook.sh"),
    geminiGateCmd: join(dir, "hooks", "gemini-gate.sh"),
    mode: "script",
  };
}

export interface HookStatus {
  path: string;
  exists: boolean;
  installed: boolean;
  installedCount: number;
  totalStandard: number;
  gateInstalled: boolean;
  commands: string[];
  recommended: { hookCmd: string; gateCmd: string; agyHookCmd: string; agyGateCmd: string; geminiHookCmd: string; geminiGateCmd: string; mode: "binary" | "script" };
}

/** Pure inspection of a parsed ~/.claude/settings.json object. */
export function inspectHooks(
  settings: SettingsObj,
  path: string,
  exists: boolean,
  recommended = resolveHookCommands(),
): HookStatus {
  const hooks = (settings?.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<string, HookGroup[]>;
  const foundCmds = new Set<string>();
  let installedCount = 0;

  const hasEvent = (ev: string): boolean => {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev]! : [];
    let matched = false;
    for (const g of groups) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks! : []) {
        if (isPocketDeckCommand(h?.command)) {
          matched = true;
          foundCmds.add(String(h.command));
        }
      }
    }
    return matched;
  };

  for (const ev of STANDARD_HOOK_EVENTS) if (hasEvent(ev)) installedCount++;
  const gateInstalled = hasEvent(GATE_HOOK_EVENT);

  return {
    path,
    exists,
    installed: installedCount === STANDARD_HOOK_EVENTS.length,
    installedCount,
    totalStandard: STANDARD_HOOK_EVENTS.length,
    gateInstalled,
    commands: [...foundCmds],
    recommended,
  };
}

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

/** Pure merge: installs or updates PocketDeck Claude Code hooks while preserving all other user hooks and settings. */
export function mergeHooks(
  raw: SettingsObj,
  opts: { hookCmd: string; gateCmd: string; enableGate: boolean },
): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const prevHooks = (next.hooks && typeof next.hooks === "object" ? next.hooks : {}) as Record<string, HookGroup[]>;
  const hooks: Record<string, HookGroup[]> = { ...prevHooks };

  for (const ev of STANDARD_HOOK_EVENTS) {
    const cleaned = stripMatching(hooks[ev], isPocketDeckCommand);
    cleaned.push({ hooks: [{ type: "command", command: opts.hookCmd, timeout: 3 }] });
    hooks[ev] = cleaned;
  }

  const cleanedGate = stripMatching(hooks[GATE_HOOK_EVENT], isPocketDeckCommand);
  if (opts.enableGate) {
    cleanedGate.push({ hooks: [{ type: "command", command: opts.gateCmd, timeout: 60 }] });
  }
  if (cleanedGate.length > 0) hooks[GATE_HOOK_EVENT] = cleanedGate;
  else delete hooks[GATE_HOOK_EVENT];

  next.hooks = hooks;
  return next;
}

/** Pure removal: removes only PocketDeck Claude Code hook entries, keeping everything else intact. */
export function removeHooks(raw: SettingsObj): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  if (!next.hooks || typeof next.hooks !== "object") return next;
  const hooks: Record<string, HookGroup[]> = { ...next.hooks };
  for (const ev of [...STANDARD_HOOK_EVENTS, GATE_HOOK_EVENT]) {
    if (!(ev in hooks)) continue;
    const cleaned = stripMatching(hooks[ev], isPocketDeckCommand);
    if (cleaned.length > 0) hooks[ev] = cleaned;
    else delete hooks[ev];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Pure inspection of ~/.gemini/settings.json. */
export function inspectGeminiHooks(
  settings: SettingsObj,
  path: string,
  exists: boolean,
  recommended = resolveHookCommands(),
): HookStatus {
  const hooks = (settings?.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<string, HookGroup[]>;
  const foundCmds = new Set<string>();
  let installedCount = 0;
  let gateInstalled = false;

  for (const ev of GEMINI_HOOK_EVENTS) {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev]! : [];
    let matched = false;
    for (const g of groups) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks! : []) {
        if (isPocketDeckGeminiCommand(h?.command)) {
          matched = true;
          const cmd = String(h.command);
          foundCmds.add(cmd);
          if (ev === "BeforeTool" && /gemini-gate/.test(cmd)) gateInstalled = true;
        }
      }
    }
    if (matched) installedCount++;
  }

  return {
    path,
    exists,
    installed: installedCount === GEMINI_HOOK_EVENTS.length,
    installedCount,
    totalStandard: GEMINI_HOOK_EVENTS.length,
    gateInstalled,
    commands: [...foundCmds],
    recommended,
  };
}

/** Pure merge for ~/.gemini/settings.json. */
export function mergeGeminiHooks(
  raw: SettingsObj,
  opts: { hookCmd: string; gateCmd: string; enableGate: boolean },
): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const prevHooks = (next.hooks && typeof next.hooks === "object" ? next.hooks : {}) as Record<string, HookGroup[]>;
  const hooks: Record<string, HookGroup[]> = { ...prevHooks };

  for (const ev of GEMINI_HOOK_EVENTS) {
    const cleaned = stripMatching(hooks[ev], isPocketDeckGeminiCommand);
    const useGate = opts.enableGate && ev === "BeforeTool";
    cleaned.push({
      matcher: "*",
      hooks: [
        {
          name: useGate ? "pocketdeck-gate" : "pocketdeck",
          type: "command",
          command: useGate ? opts.gateCmd : opts.hookCmd,
          timeout: useGate ? 35000 : 3000,
        },
      ],
    });
    hooks[ev] = cleaned;
  }

  next.hooks = hooks;
  return next;
}

/** Pure removal of PocketDeck Gemini CLI hooks. */
export function removeGeminiHooks(raw: SettingsObj): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  if (!next.hooks || typeof next.hooks !== "object") return next;
  const hooks: Record<string, HookGroup[]> = { ...next.hooks };
  for (const ev of GEMINI_HOOK_EVENTS) {
    if (!(ev in hooks)) continue;
    const cleaned = stripMatching(hooks[ev], isPocketDeckGeminiCommand);
    if (cleaned.length > 0) hooks[ev] = cleaned;
    else delete hooks[ev];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export function claudeSettingsPath(): string {
  return process.env.DECKD_CLAUDE_SETTINGS ?? join(os.homedir(), ".claude", "settings.json");
}

export function agyHooksPath(): string {
  return process.env.DECKD_AGY_HOOKS ?? join(os.homedir(), ".gemini", "config", "hooks.json");
}

export function geminiSettingsPath(): string {
  return process.env.DECKD_GEMINI_SETTINGS ?? join(os.homedir(), ".gemini", "settings.json");
}

export function opencodePluginPath(): string {
  return process.env.DECKD_OPENCODE_PLUGIN ?? join(os.homedir(), ".config", "opencode", "plugins", "pocketdeck.js");
}

function readSettingsFile(path: string): { settings: SettingsObj; exists: boolean } {
  if (!existsSync(path)) return { settings: {}, exists: false };
  const txt = readFileSync(path, "utf8").trim();
  if (!txt) return { settings: {}, exists: true };
  return { settings: JSON.parse(txt) as SettingsObj, exists: true };
}

function writeSettingsFile(path: string, settings: SettingsObj): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  renameSync(tmp, path);
}

export function getHooksStatus(path = claudeSettingsPath()): HookStatus {
  try {
    const { settings, exists } = readSettingsFile(path);
    return inspectHooks(settings, path, exists);
  } catch {
    return inspectHooks({}, path, existsSync(path));
  }
}

export function installHooks(enableGate = false, path = claudeSettingsPath()): HookStatus {
  const { settings } = readSettingsFile(path);
  const rec = resolveHookCommands();
  const next = mergeHooks(settings, { hookCmd: rec.hookCmd, gateCmd: rec.gateCmd, enableGate });
  writeSettingsFile(path, next);
  return inspectHooks(next, path, true, rec);
}

export function uninstallHooks(path = claudeSettingsPath()): HookStatus {
  const { settings, exists } = readSettingsFile(path);
  if (!exists) return inspectHooks({}, path, false);
  const next = removeHooks(settings);
  writeSettingsFile(path, next);
  return inspectHooks(next, path, true);
}

export function getGeminiStatus(path = geminiSettingsPath()): HookStatus {
  try {
    const { settings, exists } = readSettingsFile(path);
    return inspectGeminiHooks(settings, path, exists);
  } catch {
    return inspectGeminiHooks({}, path, existsSync(path));
  }
}

export function installGeminiHooks(enableGate = false, path = geminiSettingsPath()): HookStatus {
  const { settings } = readSettingsFile(path);
  const rec = resolveHookCommands();
  const next = mergeGeminiHooks(settings, { hookCmd: rec.geminiHookCmd, gateCmd: rec.geminiGateCmd, enableGate });
  writeSettingsFile(path, next);
  return inspectGeminiHooks(next, path, true, rec);
}

export function uninstallGeminiHooks(path = geminiSettingsPath()): HookStatus {
  const { settings, exists } = readSettingsFile(path);
  if (!exists) return inspectGeminiHooks({}, path, false);
  const next = removeGeminiHooks(settings);
  writeSettingsFile(path, next);
  return inspectGeminiHooks(next, path, true);
}

export interface OpenCodeStatus {
  path: string;
  installed: boolean;
  gateInstalled: boolean;
  mode: "plugin";
}

export function getOpenCodeStatus(path = opencodePluginPath()): OpenCodeStatus {
  const installed = existsSync(path);
  let gateInstalled = false;
  if (installed) {
    try {
      gateInstalled = /POCKETDECK_GATE.*===.*"1"|const GATE_ON = true/.test(readFileSync(path, "utf8")) && readFileSync(path, "utf8").includes("const GATE_ON = true");
    } catch {}
  }
  return { path, installed, gateInstalled, mode: "plugin" };
}

export function installOpenCodePlugin(enableGate = false, path = opencodePluginPath()): OpenCodeStatus {
  mkdirSync(dirname(path), { recursive: true });
  const src = enableGate
    ? opencodePluginSource.replace('const GATE_ON = env("POCKETDECK_GATE") === "1";', 'const GATE_ON = env("POCKETDECK_GATE", "1") === "1"; // enabled by PocketDeck')
    : opencodePluginSource;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, src);
  renameSync(tmp, path);
  return { path, installed: true, gateInstalled: enableGate, mode: "plugin" };
}

export function uninstallOpenCodePlugin(path = opencodePluginPath()): OpenCodeStatus {
  if (existsSync(path)) rmSync(path, { force: true });
  return { path, installed: false, gateInstalled: false, mode: "plugin" };
}

export function inspectAgyHooks(
  raw: Record<string, any>,
  path: string,
  exists: boolean,
  recommended = resolveHookCommands(),
): HookStatus {
  const pd = raw && typeof raw === "object" ? raw.pocketdeck : null;
  const cmds: string[] = [];
  let count = 0;
  let gateInstalled = false;
  if (pd && typeof pd === "object" && pd.enabled !== false) {
    const flatEvents = ["SessionStart", "PreInvocation", "PostInvocation", "Stop"];
    for (const ev of flatEvents) {
      const arr = Array.isArray(pd[ev]) ? pd[ev] : [];
      if (arr.some((h: any) => typeof h?.command === "string" && /agy-hook/.test(h.command))) {
        count++;
        for (const h of arr) if (typeof h?.command === "string") cmds.push(h.command);
      }
    }
    const postArr = Array.isArray(pd.PostToolUse) ? pd.PostToolUse : [];
    if (postArr.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => typeof h?.command === "string" && /agy-hook/.test(h.command)))) {
      count++;
    }
    const preArr = Array.isArray(pd.PreToolUse) ? pd.PreToolUse : [];
    for (const g of preArr) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (typeof h?.command === "string" && /agy-gate/.test(h.command)) {
          gateInstalled = true;
          cmds.push(h.command);
        }
      }
    }
  }
  return {
    path,
    exists,
    installed: count >= 5,
    installedCount: count,
    totalStandard: 5,
    gateInstalled,
    commands: [...new Set(cmds)],
    recommended,
  };
}

export function mergeAgyHooks(
  raw: Record<string, any>,
  hookCmd: string,
  opts?: { gateCmd?: string; enableGate?: boolean },
): Record<string, any> {
  const next = { ...(raw && typeof raw === "object" ? raw : {}) };
  const h = { type: "command", command: hookCmd, timeout: 3 };
  // PreToolUse requires an explicit decision ("allow"|"deny"|"ask") because `{}` is treated as deny.
  // - ask_question (passive): posts the question for a read-only tablet alert and always returns {"decision":"allow"}.
  // - run_command (opt-in gate): holds on /agent/permission and returns allow/deny, or "ask" on timeout/offline.
  const preToolUse: HookGroup[] = [{ matcher: "ask_question", hooks: [h] }];
  if (opts?.enableGate && opts.gateCmd) {
    preToolUse.push({
      matcher: "run_command",
      hooks: [{ type: "command", command: opts.gateCmd, timeout: 35 }],
    });
  }
  next.pocketdeck = {
    enabled: true,
    SessionStart: [h],
    PreInvocation: [h],
    PreToolUse: preToolUse,
    PostToolUse: [{ matcher: "*", hooks: [h] }],
    PostInvocation: [h],
    Stop: [h],
  };
  return next;
}

export function removeAgyHooks(raw: Record<string, any>): Record<string, any> {
  const next = { ...(raw && typeof raw === "object" ? raw : {}) };
  delete next.pocketdeck;
  return next;
}

export function getAgyStatus(path = agyHooksPath()): HookStatus {
  try {
    const { settings, exists } = readSettingsFile(path);
    return inspectAgyHooks(settings, path, exists);
  } catch {
    return inspectAgyHooks({}, path, existsSync(path));
  }
}

export function installAgyHooks(enableGate = false, path = agyHooksPath()): HookStatus {
  const { settings } = readSettingsFile(path);
  const rec = resolveHookCommands();
  const next = mergeAgyHooks(settings, rec.agyHookCmd, { gateCmd: rec.agyGateCmd, enableGate });
  writeSettingsFile(path, next);
  return inspectAgyHooks(next, path, true, rec);
}

export function uninstallAgyHooks(path = agyHooksPath()): HookStatus {
  const { settings, exists } = readSettingsFile(path);
  if (!exists) return inspectAgyHooks({}, path, false);
  const next = removeAgyHooks(settings);
  writeSettingsFile(path, next);
  return inspectAgyHooks(next, path, true);
}

export function getAllHarnessStatus() {
  return {
    claude: getHooksStatus(),
    agy: getAgyStatus(),
    gemini: getGeminiStatus(),
    opencode: getOpenCodeStatus(),
  };
}

/** Extract latest PLANNER_RESPONSE reply + token usage from an Antigravity transcript.jsonl file. */
function readAgyTranscriptTail(tp: string): { model?: string; reply?: string; usage?: Record<string, unknown> } {
  try {
    if (!tp || !existsSync(tp)) return {};
    const txt = readFileSync(tp, "utf8");
    const tail = txt.length > 524288 ? txt.slice(txt.length - 524288) : txt;
    let model = "";
    let reply = "";
    let usage: Record<string, unknown> | undefined;
    for (const line of tail.split("\n").reverse()) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type !== "PLANNER_RESPONSE") continue;
      if (!model && typeof rec.model === "string") model = rec.model;
      if (!usage && (rec.input_tokens || rec.output_tokens || rec.cache_read_tokens)) {
        usage = {
          id: `step-${rec.step_index ?? 0}`,
          model: String(rec.model || model),
          input_tokens: Number(rec.input_tokens) || 0,
          output_tokens: Number(rec.output_tokens) || 0,
          cache_read_input_tokens: Number(rec.cache_read_tokens) || 0,
        };
      }
      if (!reply && typeof rec.content === "string" && rec.content.trim()) {
        reply = rec.content.trim().slice(0, 3000);
      }
      if (usage && reply) break;
    }
    return { ...(model ? { model } : {}), ...(reply ? { reply } : {}), ...(usage ? { usage } : {}) };
  } catch {
    return {};
  }
}

/** Fast CLI subcommand: reads stdin JSON and forwards it to local deckd without failing the agent.
 *  Supports: `hook`, `gate` (Claude Code), `agy-hook`, `agy-gate` (Antigravity — strict JSON stdout),
 *  `gemini-hook`, `gemini-gate` (Gemini CLI — strict `{}` JSON stdout). */
export async function runHookSubcommand(
  mode: "hook" | "gate" | "agy-hook" | "agy-gate" | "gemini-hook" | "gemini-gate",
  port: number,
): Promise<void> {
  const isAgy = mode === "agy-hook" || mode === "agy-gate";
  const isGemini = mode === "gemini-hook" || mode === "gemini-gate";
  const isGate = mode === "gate" || mode === "agy-gate" || mode === "gemini-gate";
  const strictJson = isGemini || isAgy;
  let agyFallback = mode === "agy-gate" ? '{"decision":"ask"}\n' : "{}\n";
  try {
    const raw = await new Response(Bun.stdin.stream()).text();
    let body = raw;
    if ((isGemini || isAgy) && raw.trim()) {
      try {
        const obj = JSON.parse(raw);
        obj.harness = isAgy ? "agy" : "gemini";
        if (isGate) obj._gate = true;
        obj._host = (process.env.POCKETDECK_HOST || os.hostname() || "localhost").split(".")[0];
        if (process.env.POCKETDECK_SSH_HOST) obj._ssh_host = process.env.POCKETDECK_SSH_HOST;
        if (mode === "agy-hook" && obj.hookEventName === "PreToolUse") {
          agyFallback = obj.toolCall?.name === "ask_question" ? '{"decision":"allow"}\n' : '{"decision":"ask"}\n';
        }
        if (mode === "agy-hook" && typeof obj.transcriptPath === "string" && ["Stop", "PostInvocation", "PostToolUse"].includes(String(obj.hookEventName ?? ""))) {
          const extra = readAgyTranscriptTail(obj.transcriptPath);
          if (extra.model) obj._model = extra.model;
          if (extra.reply) obj._reply = extra.reply;
          if (extra.usage) obj._usage = extra.usage;
        }
        body = JSON.stringify(obj);
      } catch {}
    }
    const base = (process.env.POCKETDECK_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
    const url = isGate
      ? isGemini || isAgy
        ? `${base}/agent/permission`
        : `${base}/claude/permission`
      : `${base}/agent`;
    const timeoutMs = isGate ? (isGemini || isAgy ? 30_000 : 58_000) : 1_000;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (process.env.POCKETDECK_TOKEN) headers.authorization = `Bearer ${process.env.POCKETDECK_TOKEN}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method: "POST", headers, body, signal: ctrl.signal });
      if (isGate && res.ok) {
        const text = (await res.text()).trim();
        if (mode === "agy-gate") {
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed.decision === "string") {
              process.stdout.write(`${text}\n`);
              return;
            }
          } catch {}
          process.stdout.write(agyFallback);
          return;
        }
        if (strictJson) {
          process.stdout.write(text.startsWith("{") ? `${text}\n` : "{}\n");
          return;
        }
        if (text) process.stdout.write(text);
        return;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Always exit 0 so a stopped deckd never breaks the agent.
  }
  if (isAgy) process.stdout.write(agyFallback);
  else if (strictJson) process.stdout.write("{}\n");
}
