# PocketDeck Desktop App

Lightweight native statusbar companion and visual Customizer for `deckd`, built with **Tauri v2 (Rust)**, a compiled `deckd` sidecar (`bun build --compile`), and the [g8row design system](https://github.com/g8row/design).

## Features

- **Native statusbar / tray icon** on Linux (StatusNotifierItem / AppIndicator) and macOS (`NSStatusItem` template icon, menu-bar-only when the Customizer window is closed).
- **4 live icon states**: idle, tablet connected, Agent attention/waiting, and paused — driven in real time over SSE (`/api/events`) with zero polling.
- **OS-adaptive quick controls** directly from the statusbar menu:
  - **Linux**: PipeWire/PulseAudio volume & mic mute, D-Bus Caffeine, KDE/GNOME Do Not Disturb & Night Light, screenshot, lock, display sleep, MPRIS play/pause.
  - **macOS**: CoreAudio volume & mic mute, built-in `caffeinate` / Caffeine.app, Focus / Do Not Disturb, Night Shift, `screencapture`, lock screen, `pmset` display sleep, Music.app play/pause.
- **Lazy Customizer window** (PocketDeck Studio): destroyed on close so idle memory stays minimal while sitting in the status bar. Includes drag-and-drop 4×3 tile preview, visual SVG icon picker, live tablet screen mirror, one-click multi-harness installer (**Claude Code**, **Gemini CLI**, **OpenCode**) + SSH/LAN remote agent snippet, OS capability diagnostics, transport config, and live daemon log console.
- **Standalone & self-contained**: end users do not need Bun or a repo checkout installed. Config and remote usage ledger live in `~/.config/pocketdeck/` (Linux) or `~/Library/Application Support/PocketDeck/` (macOS). Full agent harness guide: [docs/agents/README.md](../docs/agents/README.md).

## Installing

### Linux

Download the package for your distro from GitHub Releases (`.deb`, `.rpm`, or `.AppImage`), or run the installer:

```sh
curl -fsSL https://raw.githubusercontent.com/g8row/pocketdeck/main/app/packaging/install-linux.sh | sh
```

Arch Linux users can build with [`app/packaging/PKGBUILD`](packaging/PKGBUILD).

> The `.deb` and `.rpm` packages install `/usr/lib/systemd/user/pocketdeck.service`. Enable it via the Customizer (**Host & Daemon → systemd user service**) or run `app/packaging/install-systemd.sh` (which also removes any legacy `deckd.service` unit).

### macOS

Download `PocketDeck_<version>_aarch64.dmg` (Apple Silicon) or `PocketDeck_<version>_x64.dmg` (Intel) from GitHub Releases and drag **PocketDeck** to Applications, or use the Homebrew Cask template in [`app/packaging/pocketdeck.rb`](packaging/pocketdeck.rb).

For macOS Lock Screen and Focus controls:
- Grant **Accessibility** in *System Settings → Privacy & Security → Accessibility* if you use the Lock Screen tile.
- Create a Shortcut named `Toggle Focus` for one-tap Focus/DND toggling; optionally install `brightness` or `nightlight` via Homebrew (see **Host & Daemon → OS Control Health** in the Customizer).

## Building from source

Prerequisites: **Bun**, **Rust**, and on Linux `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev` (plus `rpm`/`patchelf` for `.rpm`/`.AppImage`).

```sh
cd app
bun install
bun run build          # generates icons, compiles deckd sidecar, builds native installers
```

For fast local development (uses `deckd/main.ts` directly without recompiling the sidecar):

```sh
cd app
bun run dev
```
