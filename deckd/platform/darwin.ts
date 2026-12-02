// macOS: AppleScript for volumes, Music and keystrokes; `open` for apps.

import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { musicControls, readArtwork, readMusic } from "../providers/music.ts";
import type { CapabilityItem, Host, HostState, MemInfo, ScreenState } from "./types.ts";

const osa = (script: string) => $`osascript -e ${script}`.quiet().nothrow();
const osaQ = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** One osascript round trip for every live tile: volumes + Caffeine. Caffeine
 *  is only asked when already running (`tell` would launch it). */
const STATE = `set v to get volume settings
set c to "none"
if application "Caffeine" is running then
  tell application "Caffeine" to set c to (active as text)
end if
return ((output volume of v) as text) & "," & ((input volume of v) as text) & "," & ((output muted of v) as text) & "," & c`;

const has = (cmd: string) => !!Bun.which(cmd);

/** Built-in macOS sleep inhibit via `/usr/bin/caffeinate -di` when Caffeine.app isn't running. */
let caffeinateProc: ReturnType<typeof Bun.spawn> | null = null;
const caffeinateOn = () => caffeinateProc !== null && caffeinateProc.exitCode === null;

function stopCaffeinate() {
  if (!caffeinateProc) return;
  try {
    caffeinateProc.kill();
  } catch {}
  caffeinateProc = null;
}

async function toggleCaffeine(): Promise<void> {
  // If Caffeine.app is already running, control it; otherwise use built-in /usr/bin/caffeinate.
  const running = (await osa('application "Caffeine" is running')).stdout.toString().trim() === "true";
  if (running) {
    await osa(`tell application "Caffeine"
  if active then
    turn off
  else
    turn on
  end if
end tell`);
    return;
  }
  if (caffeinateOn()) {
    stopCaffeinate();
    return;
  }
  if (!has("caffeinate")) return;
  caffeinateProc = Bun.spawn(["caffeinate", "-di"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

/** Parse macOS `~/Library/DoNotDisturb/DB/Assertions.json` for an active Focus/DND assertion. Pure; tested. */
export function parseMacDndAssertions(raw: string): boolean | null {
  try {
    const parsed = JSON.parse(raw) as { data?: Array<{ storeAssertionRecords?: unknown[] }> };
    if (!Array.isArray(parsed?.data)) return null;
    return parsed.data.some((entry) => Array.isArray(entry.storeAssertionRecords) && entry.storeAssertionRecords.length > 0);
  } catch {
    return null;
  }
}

async function readDnd(): Promise<boolean | null> {
  const path = join(os.homedir(), "Library/DoNotDisturb/DB/Assertions.json");
  if (!existsSync(path)) return null;
  try {
    return parseMacDndAssertions(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function toggleDnd(): Promise<void> {
  if (has("shortcuts")) {
    const r = await $`shortcuts run "Toggle Focus"`.quiet().nothrow();
    if (r.exitCode === 0) return;
  }
  // Fallback: macOS Focus shortcut via AppleScript if user mapped it, otherwise no-op
  await osa('tell application "System Events" to tell process "ControlCenter" to click menu bar item "Focus" of menu bar 1');
}

/** Parse `nightlight status` output ("on" / "off"). Pure; tested. */
export function parseMacNightLight(out: string): boolean | null {
  const m = /\b(on|off)\b/i.exec(out);
  return m ? m[1]!.toLowerCase() === "on" : null;
}

async function readNightLight(): Promise<boolean | null> {
  if (!has("nightlight")) return null;
  const r = await $`nightlight status`.quiet().nothrow();
  return r.exitCode === 0 ? parseMacNightLight(r.stdout.toString()) : null;
}

async function toggleNightLight(): Promise<void> {
  if (!has("nightlight")) return;
  await $`nightlight toggle`.quiet().nothrow();
}

/** Parse `ioreg -c AppleBacklightDisplay -r -d 1` brightness fraction. Pure; tested. */
export function parseMacBrightnessIoreg(out: string): number | null {
  const cur = /"brightness"\s*=\s*\{[^}]*"value"\s*=\s*(\d+)/.exec(out);
  const max = /"brightness"\s*=\s*\{[^}]*"max"\s*=\s*(\d+)/.exec(out);
  if (!cur || !max) return null;
  const m = Number(max[1]);
  if (!m) return null;
  return Math.max(0, Math.min(100, Math.round((Number(cur[1]) / m) * 100)));
}

async function readBrightness(): Promise<number | null> {
  if (has("brightness")) {
    const r = await $`brightness -l`.quiet().nothrow();
    const m = /brightness\s+([\d.]+)/.exec(r.stdout.toString());
    if (m) return Math.max(0, Math.min(100, Math.round(Number(m[1]) * 100)));
  }
  const io = await $`ioreg -c AppleBacklightDisplay -r -d 1`.quiet().nothrow();
  return io.exitCode === 0 ? parseMacBrightnessIoreg(io.stdout.toString()) : null;
}

async function setBrightness(args: unknown): Promise<void> {
  if (!has("brightness")) return;
  const raw = typeof args === "object" && args !== null ? (args as { v?: unknown }).v : args;
  const n = Number(raw);
  if (!Number.isFinite(n)) return;
  const frac = (Math.max(0, Math.min(100, Math.round(n))) / 100).toFixed(2);
  await $`brightness ${frac}`.quiet().nothrow();
}

async function readState(): Promise<HostState | null> {
  const [r, brightness, dnd, nightLight] = await Promise.all([
    osa(STATE),
    readBrightness().catch(() => null),
    readDnd().catch(() => null),
    readNightLight().catch(() => null),
  ]);
  const [out, input, muted, caf] = r.stdout.toString().trim().split(",");
  if (out === undefined || input === undefined) return null;
  const inp = Number(input) || 0;
  const caffeine = caf === "none" ? (has("caffeinate") ? caffeinateOn() : null) : caf === "true";
  return { out: Number(out) || 0, input: inp, muted: muted === "true", micMuted: inp === 0, caffeine, dnd, nightLight, brightness };
}

async function capabilities(): Promise<CapabilityItem[]> {
  const hasBrightnessCli = has("brightness");
  const hasNightCli = has("nightlight");
  const hasShortcuts = has("shortcuts");
  const hasSsh = has("ssh");
  const hasAdb = has("adb");
  const acc = await osa('tell application "System Events" to get name of first process whose frontmost is true');
  const accessibilityOk = acc.exitCode === 0;
  return [
    { id: "audio", label: "volume & mic", ok: has("osascript"), detail: "AppleScript CoreAudio" },
    { id: "music", label: "media", ok: has("osascript"), detail: "Music.app via AppleScript" },
    { id: "caffeine", label: "caffeine", ok: has("caffeinate"), detail: has("caffeinate") ? "built-in caffeinate / Caffeine.app" : "missing" },
    {
      id: "brightness",
      label: "brightness",
      ok: hasBrightnessCli,
      detail: hasBrightnessCli ? "brightness CLI" : "read-only via ioreg",
      ...(hasBrightnessCli ? {} : { hint: "brew install brightness for slider write support" }),
    },
    {
      id: "dnd",
      label: "focus / dnd",
      ok: hasShortcuts,
      detail: hasShortcuts ? "Shortcuts (Toggle Focus)" : "Control Center fallback",
      hint: 'create a Shortcut named "Toggle Focus" for one-tap Focus toggling',
    },
    {
      id: "nightlight",
      label: "night shift",
      ok: hasNightCli,
      detail: hasNightCli ? "nightlight CLI" : "not installed",
      ...(hasNightCli ? {} : { hint: "brew install smudge/smudge/nightlight" }),
    },
    {
      id: "lock",
      label: "lock screen",
      ok: accessibilityOk,
      detail: accessibilityOk ? "Accessibility granted" : "Accessibility permission required",
      ...(accessibilityOk ? {} : { hint: "System Settings → Privacy & Security → Accessibility → allow PocketDeck" }),
    },
    { id: "ssh", label: "tablet ssh", ok: hasSsh, detail: hasSsh ? "OpenSSH" : "ssh not found" },
    { id: "adb", label: "tablet adb", ok: hasAdb, detail: hasAdb ? "adb available" : "optional (Android rollback)" },
  ];
}

let micRestore = 75;

/** `vm_stat` → used bytes like Activity Monitor's "memory used" (app + wired + compressed). Pure; tested. */
export function usedFromVmStat(out: string): number {
  const page = Number(/page size of (\d+)/.exec(out)?.[1] ?? 16384);
  const get = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0) * page;
  return Math.max(0, get("Anonymous pages") - get("Pages purgeable") + get("Pages wired down") + get("Pages occupied by compressor"));
}

async function memInfo(): Promise<MemInfo | null> {
  const r = await $`vm_stat`.quiet().nothrow();
  if (r.exitCode !== 0) return null;
  return { used: usedFromVmStat(r.stdout.toString()), total: os.totalmem() };
}

/** UNTESTED on a Mac (written on Linux). Locked: the console session's CGSSessionScreenIsLocked
 *  (ioreg Root). Asleep: IODisplayWrangler below power state 4 (Intel Macs; Apple silicon
 *  has no wrangler, so it reports only active / locked). */
export function parseMacScreen(rootIoreg: string, wrangler: string): ScreenState {
  const ps = /"CurrentPowerState"\s*=\s*(\d+)/.exec(wrangler);
  if (ps && Number(ps[1]) < 4) return "asleep";
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(rootIoreg) ? "locked" : "active";
}

async function screen(): Promise<ScreenState> {
  const [root, wr] = await Promise.all([
    $`ioreg -n Root -d1`.quiet().nothrow(),
    $`ioreg -n IODisplayWrangler -r -d1`.quiet().nothrow(),
  ]);
  return parseMacScreen(root.stdout.toString(), wr.stdout.toString());
}

export const darwin: Host = {
  name: "macOS",

  /** Used memory % like Activity Monitor's "memory used" (app + wired + compressed). */
  async memPercent() {
    const m = await memInfo();
    return m ? Math.max(0, Math.min(100, Math.round((100 * m.used) / m.total))) : 0;
  },
  memInfo,
  screen,

  readState,
  capabilities,
  cleanup: stopCaffeinate,

  actions: {
    "mic.toggle": async () => {
      const v = (await readState())?.input ?? 0;
      if (v > 0) micRestore = v;
      await osa(`set volume input volume ${v > 0 ? 0 : micRestore}`);
    },
    "vol.down": () => osa("set volume output volume ((output volume of (get volume settings)) - 6)"),
    "vol.up": () => osa("set volume output volume ((output volume of (get volume settings)) + 6)"),
    "vol.mute": () => osa("set volume output muted (not (output muted of (get volume settings)))"),
    "open.terminal": () => $`open -a Terminal`.quiet().nothrow(),
    "open.claude": () => $`open -a Claude`.quiet().nothrow(),
    screenshot: () =>
      $`screencapture -x ${`${process.env.HOME}/Desktop/desk-${new Date().toISOString().replace(/[:.]/g, "-")}.png`}`
        .quiet()
        .nothrow(),
    // ⌃⌘Q: the system "Lock Screen" shortcut (needs Accessibility for osascript)
    lock: () => osa('tell application "System Events" to keystroke "q" using {control down, command down}'),
    "display.sleep": () => $`pmset displaysleepnow`.quiet().nothrow(),
    "caffeine.toggle": toggleCaffeine,
    "dnd.toggle": toggleDnd,
    "nightlight.toggle": toggleNightLight,
    "brightness.set": setBrightness,
    "music.toggle": () => osa('tell application "Music" to playpause'),
    "music.next": () => osa('tell application "Music" to next track'),
    "music.prev": () => osa('tell application "Music" to previous track'),
  },

  info: {
    "mic.toggle": "mute / unmute the Mac microphone",
    "vol.down": "output volume −6",
    "vol.up": "output volume +6",
    "vol.mute": "mute / unmute the output",
    "open.terminal": "open Terminal",
    "open.claude": "open the Claude app",
    screenshot: "screenshot to Desktop",
    lock: "lock the screen",
    "display.sleep": "sleep the display",
    "caffeine.toggle": "keep awake on / off (built-in caffeinate or Caffeine.app)",
    "dnd.toggle": 'Focus / Do Not Disturb on / off (Shortcut "Toggle Focus")',
    "nightlight.toggle": "Night Shift on / off (`nightlight` CLI)",
    "brightness.set": "set display brightness (0–100; `brightness` CLI)",
    "music.toggle": "Music play / pause",
    "music.next": "Music next track",
    "music.prev": "Music previous track",
  },

  music: { read: readMusic, artwork: readArtwork, ...musicControls },

  async notify(title, body) {
    await osa(`display notification "${osaQ(body)}" with title "${osaQ(title)}"`);
  },
  async sound() {
    await $`afplay -v 0.25 /System/Library/Sounds/Glass.aiff`.quiet().nothrow();
  },
  async copy(text) {
    const p = Bun.spawn(["pbcopy"], { stdin: "pipe" });
    p.stdin.write(text);
    p.stdin.end();
    await p.exited;
  },
  async openTerminal(cwd) {
    await $`open -a Terminal ${cwd}`.quiet().nothrow();
  },
  async openEditor(cwd, editor) {
    const r = await $`open -a ${editor} ${cwd}`.quiet().nothrow();
    if (r.exitCode !== 0) await $`open ${cwd}`.quiet().nothrow(); // editor missing → Finder
  },
  async openSshTerminal(sshHost, cwd) {
    const q = cwd ? `'${cwd.replace(/'/g, "'\\''")}'` : "";
    const cmd = `ssh -t ${sshHost} ${q ? `"cd ${q} 2>/dev/null; exec \\$SHELL -l"` : ""}`.trim().replace(/"/g, '\\"');
    await osa(`tell application "Terminal" to do script "${cmd}"\ntell application "Terminal" to activate`);
  },
  async openSshEditor(sshHost, cwd, editor) {
    const lower = editor.toLowerCase();
    const bin = lower.includes("cursor") ? "cursor" : lower.includes("zed") ? "zed" : "code";
    const remotePath = cwd || "/";
    if (bin === "zed") {
      await $`zed ssh://${sshHost}${remotePath.startsWith("/") ? remotePath : `/${remotePath}`}`.quiet().nothrow();
      return;
    }
    await $`${bin} --remote ssh-remote+${sshHost} ${remotePath}`.quiet().nothrow();
  },
  async openFolder(cwd) {
    await $`open ${cwd}`.quiet().nothrow();
  },
  async focusClaude() {
    await $`open -a Claude`.quiet().nothrow();
  },
};
