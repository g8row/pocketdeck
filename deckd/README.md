# deckd

The computer half of PocketDeck, for **macOS or Linux**. It is a single Bun process with no npm dependencies.
Everything OS-specific lives in `platform/` (`darwin.ts`, `linux.ts`); how the tablet is reached lives in `transport.ts`.

```bash
bun main.ts        # run
bun test           # unit tests (protocol, config, runner, gate, transcript, usage, focus)
```

## What it does

| | |
|---|---|
| **Link** | A TCP server on `127.0.0.1:7777`. Every 3 s it re-applies `adb reverse tcp:7777 tcp:7777` (Android tablet) and keeps an `ssh -R 7777:127.0.0.1:7777` tunnel to `DECKD_SSH` (mainline Alpine tablet over USB networking). Either way the tablet dials its own `127.0.0.1:7777`, and replugging just works. |
| **Hot reload** | Watches `../pocketjs/apps/desk/`. On save it runs `bun pocket compile --target android` and pushes the bundle (JS + font/texture pak) to the tablet, which swaps it in place (~2 s end to end). |
| **Providers** | Push state keys to the tablet (see below). |
| **Actions** | Tile taps arrive as `{t:"action", id}` and run on the host computer. |
| **Agent hooks** | `POST 127.0.0.1:7778/agent` (and legacy `/claude`) receives events from Claude Code, Gemini CLI, OpenCode, or custom webhooks — locally, over SSH `RemoteForward`, or via opt-in `DECKD_AGENT_BIND` + `DECKD_AGENT_TOKEN`. |
| **Permission gate** | `POST 127.0.0.1:7778/agent/permission` (and `/claude/permission`) holds a permission request for up to ~25 s (50 s for questions/plans) for an allow/deny tap on the tablet, else falls back cleanly. |
| **Deck Studio** | `http://127.0.0.1:7778/`: a web UI for panes, deck tiles and accent. It saves to `deck.config.json` and hot-pushes. |

## Providers

| Key | Source | Interval |
|---|---|---|
| `clock` | local time | 1 s |
| `host` | `{ os, name, screen }`: OS, hostname, and `active` / `locked` / `asleep` (Linux: logind `LockedHint`, DRM connector DPMS; macOS: `ioreg`) | 2 s |
| `sys` | host CPU and memory (`vm_stat` / `/proc/meminfo`), cores, GHz, GB, and `hist.{cpu,mem}.{1m,10m,1h}` (30 points: 2 s samples, 20 s and 2 min means; kept in memory, empty after a restart) | 2 s |
| `music` + art blob | macOS: Apple Music via AppleScript. Linux: any MPRIS player (`busctl`), art scaled with ImageMagick. Pushed as an RGBA blob. Also `player`, `shuffle`, `repeat`, `volume`; actions `music.shuffle`, `music.repeat`, `music.seek {pos}`, `music.volume {v}` | 1 s |
| `deck` | tiles + live subtitles from `config.ts` / `deck.config.json` | 5 s |
| `agents` | multi-harness & remote hook/plugin events (`providers/agents.ts`, `harnesses.ts`) + local transcript tail: harness, host, model, tokens, context, tool timeline | 1–3 s |
| `usage` | token usage from local Claude Code & Gemini CLI transcripts plus persisted remote/OpenCode/Gemini pushed usage (`usage-remote.jsonl`): today by hour, `days[7]`, `projects7d`, `byHarness`, `byHost` | 30 s |
| `focus` | the focus timer (state lives in deckd) | 1 s |
| `tablet` | battery (with temperature, voltage, current), free RAM, CPU clock, uptime via `adb shell` or the ssh connection | 30 s |

## Linux

```bash
deckd/linux/install.sh      # systemd user service, starts with the graphical session
journalctl --user -u deckd -f
```

What the builtins use (each is looked up at run time; a missing tool makes that tile a no-op):

| Builtin | Linux |
|---|---|
| volume, mic | `wpctl` (PipeWire), else `pactl`, else `amixer` |
| music, transport | MPRIS over `busctl --user` (playing player first); art via `magick`/`convert` |
| caffeine | `org.freedesktop.ScreenSaver.Inhibit` (or GNOME's SessionManager) on a D-Bus connection deckd holds (`platform/dbus.ts`), plus `systemd-inhibit --what=idle:sleep`. Released when toggled off or deckd exits |
| lock | `loginctl lock-session` on the graphical session, else ScreenSaver.Lock |
| display sleep | KDE `kscreen-doctor --dpms off`, GNOME Mutter `PowerSaveMode`, `wlopm`, `xset dpms force off` |
| screenshot | `spectacle`, `gnome-screenshot`, `grim`, `maim`, `scrot`, `import` → Desktop or Pictures |
| terminal | `$TERMINAL`, the desktop's own, `x-terminal-emulator`, then common ones (cwd flags per terminal) |
| Claude | a Claude desktop build if installed, else raise a window titled `✳ …` (KWin), else a terminal running `claude` |
| CLAUDE pane: editor / folder / copy / focus | `claude.editor` mapped to a command (`Visual Studio Code` → `code`, `Zed` → `zeditor`…), `xdg-open`, `wl-copy`/`xclip`, KWin window runner or `wmctrl` |
| notifications, sound | `notify-send` or `org.freedesktop.Notifications` via `gdbus`; `pw-play`/`paplay` |
| "open app" tiles | the app's `.desktop` entry by Name or id (`gio launch`, `gtk-launch`, `kioclient`), else run as a command |

Deck Studio hides the AppleScript and Shortcut action types on Linux. Its tablet screenshot works over ssh too:
deckd asks the mainline kiosk to dump its DRM front buffer (SIGUSR1, only if the running binary supports it), else
reads `/dev/fb0`, and rotates the portrait panel to landscape.

## Configuration

- **`config.ts`** holds the built-in tiles and actions (mic toggle, volume, Terminal, Claude, screenshot) and their
  live subtitles. It is TypeScript, so a tile can compute anything.
- **`deck.config.json`** is written by Deck Studio and is git-ignored. It stores the pane order and visibility, extra
  deck tiles and the accent colour. Tile actions are one of these types: `shell`, `url`, `app`, `applescript`,
  `shortcut` or `builtin` (see `runner.ts`). AppleScript and Shortcuts need macOS; the others also work on Linux
  (and, untested, Windows). Every child process gets a timeout and its output is discarded.

Environment variables:

| Var | Default |
|---|---|
| `DECKD_PORT` | `7777` (tablet link) |
| `DECKD_HOOK_PORT` | `7778` (hooks + Deck Studio) |
| `DECKD_CONFIG` | `deckd/deck.config.json` |
| `POCKETJS_DIR` | `../pocketjs` |
| `DECKD_SSH` | `root@172.16.42.1`: ssh target of a mainline tablet (an `~/.ssh/config` alias works; key auth only; `off` disables) |
| `DECKD_AGENT_BIND` | *(unset)* — optional LAN/Tailscale bind address (e.g. `100.64.0.10:7779`) for remote agents; serves `/agent*` only, never Deck Studio |
| `DECKD_AGENT_TOKEN` | *(unset)* — required (≥ 16 chars) whenever `DECKD_AGENT_BIND` is non-loopback (`Authorization: Bearer <token>`) |

## Wire protocol (`protocol.ts`)

There is one JSON object per line in each direction. The other end is `pocketjs/hosts/android/src/link.rs`.

```ts
// Host → tablet
{ t: "state",  k, v }                         // a state key changed
{ t: "blob",   k, w, h, b64 }                 // RGBA image (album art)
{ t: "bundle", js, pak, viewport? }           // new app bundle → hot reload
// tablet → Host
{ t: "hello",  host, abi, bundle, viewport }  // bundle = FNV-1a hash; deckd skips the push if it matches
{ t: "action", id, args? }
{ t: "reloaded", ok, error? }
{ t: "error",  error }
```

## Security

Both primary servers bind to `127.0.0.1` only. Deck Studio's API needs a per-run token that deckd injects into the page it
serves, and requests with a foreign `Host` header are rejected. When `DECKD_AGENT_BIND` is enabled for non-loopback
remote agents, it runs on a separate server with constant-time Bearer token auth and never serves Deck Studio.

## Hooks & Plugins

- `hooks/claude-hook.sh` / `hooks/claude-gate.sh` — Claude Code hooks (local & remote SSH/LAN)
- `hooks/gemini-hook.sh` / `hooks/gemini-gate.sh` — Gemini CLI hooks (strict JSON stdout `{}`)
- `hooks/opencode-plugin.js` — zero-dependency OpenCode plugin

Install CLI and full harness guide: [docs/agents/README.md](../docs/agents/README.md).
