// Claude Code hook management (~/.claude/settings.json) and built-in `deckd hook` / `deckd gate` subcommands.
// Keeps hook setup one-click and portable across Linux and macOS without relying on external curl scripts.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

export const STANDARD_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;

export const GATE_HOOK_EVENT = "PermissionRequest" as const;

type HookEntry = { type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
type SettingsObj = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

const isPocketDeckCommand = (cmd: unknown): boolean =>
  typeof cmd === "string" &&
  (/(?:^|[\s/"'])claude-(?:hook|gate)\.sh(?:$|[\s"'])/.test(cmd) ||
    /\bdeckd(?:-[a-z0-9_-]+)?["']?\s+(?:hook|gate)\b/.test(cmd));

/** Determine the command strings to register in ~/.claude/settings.json. */
export function resolveHookCommands(opts?: { execPath?: string; deckdDir?: string; compiled?: boolean }): {
  hookCmd: string;
  gateCmd: string;
  mode: "binary" | "script";
} {
  const execPath = opts?.execPath ?? process.execPath;
  const compiled = opts?.compiled ?? !/(?:^|[/\\])bun(?:\.exe)?$/i.test(execPath);
  if (compiled) {
    const q = /\s/.test(execPath) ? `"${execPath}"` : execPath;
    return { hookCmd: `${q} hook`, gateCmd: `${q} gate`, mode: "binary" };
  }
  const dir = opts?.deckdDir ?? import.meta.dir;
  return {
    hookCmd: join(dir, "hooks", "claude-hook.sh"),
    gateCmd: join(dir, "hooks", "claude-gate.sh"),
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
  recommended: { hookCmd: string; gateCmd: string; mode: "binary" | "script" };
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

function stripEvent(groups: HookGroup[] | undefined): HookGroup[] {
  if (!Array.isArray(groups)) return [];
  const kept: HookGroup[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const inner = Array.isArray(g.hooks) ? g.hooks.filter((h) => !isPocketDeckCommand(h?.command)) : [];
    if (inner.length > 0) kept.push({ ...g, hooks: inner });
  }
  return kept;
}

/** Pure merge: installs or updates PocketDeck hooks while preserving all other user hooks and settings. */
export function mergeHooks(
  raw: SettingsObj,
  opts: { hookCmd: string; gateCmd: string; enableGate: boolean },
): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  const prevHooks = (next.hooks && typeof next.hooks === "object" ? next.hooks : {}) as Record<string, HookGroup[]>;
  const hooks: Record<string, HookGroup[]> = { ...prevHooks };

  for (const ev of STANDARD_HOOK_EVENTS) {
    const cleaned = stripEvent(hooks[ev]);
    cleaned.push({ hooks: [{ type: "command", command: opts.hookCmd, timeout: 3 }] });
    hooks[ev] = cleaned;
  }

  const cleanedGate = stripEvent(hooks[GATE_HOOK_EVENT]);
  if (opts.enableGate) {
    cleanedGate.push({ hooks: [{ type: "command", command: opts.gateCmd, timeout: 60 }] });
  }
  if (cleanedGate.length > 0) hooks[GATE_HOOK_EVENT] = cleanedGate;
  else delete hooks[GATE_HOOK_EVENT];

  next.hooks = hooks;
  return next;
}

/** Pure removal: removes only PocketDeck hook entries, keeping everything else intact. */
export function removeHooks(raw: SettingsObj): SettingsObj {
  const next: SettingsObj = { ...(raw && typeof raw === "object" ? raw : {}) };
  if (!next.hooks || typeof next.hooks !== "object") return next;
  const hooks: Record<string, HookGroup[]> = { ...next.hooks };
  for (const ev of [...STANDARD_HOOK_EVENTS, GATE_HOOK_EVENT]) {
    if (!(ev in hooks)) continue;
    const cleaned = stripEvent(hooks[ev]);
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

/** Fast CLI subcommand: reads stdin JSON and forwards it to local deckd without failing Claude Code. */
export async function runHookSubcommand(mode: "hook" | "gate", port: number): Promise<void> {
  try {
    const body = await new Response(Bun.stdin.stream()).text();
    const url = mode === "gate" ? `http://127.0.0.1:${port}/claude/permission` : `http://127.0.0.1:${port}/claude`;
    const timeoutMs = mode === "gate" ? 58_000 : 1_000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: ctrl.signal,
      });
      if (mode === "gate" && res.ok) {
        const text = await res.text();
        if (text) process.stdout.write(text);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Always exit 0 so a stopped deckd never breaks Claude Code.
  }
}
