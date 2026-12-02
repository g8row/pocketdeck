# Stage 5 · PocketDeck

Stage 5 of 5 · **you are here:** Linux on the eMMC, `healthy` · **you need:** stage 4, Bun + Rust musl target + Zig
on the host · **you end with:** the deck UI on the panel, deckd feeding it, hot reload from the host
Previous: [04](04-linux.md) · If it fails: [recovery](recovery.md)

## 1. The UI on the tablet

```sh
./pd deploy
```

Builds the PocketJS Linux host (`pocketjs-kiosk`, static aarch64 musl, DRM/KMS scanout, Goodix touch) and the `deck`
app bundle (`pocketjs/apps/desk`), copies both to `/opt/pocketjs`, installs the OpenRC service `pocketdeck-ui`
with its options in `/etc/conf.d/pocketdeck-ui` (touch masking for the cracked glass, power key behaviour), and
starts it. A tablet that still has the pre-rename `pocketjs` service is migrated. `pd log ui` follows its log.

## 2. deckd on the host

```sh
./pd deckd              # foreground: watches the app sources, rebuilds and pushes on save (~2 s)
./pd deckd --install    # Linux: systemd user service started with the graphical session
```

deckd keeps an `ssh -R 7777` tunnel to the tablet (`DECKD_SSH`, default `root@172.16.42.1`); the UI dials
127.0.0.1:7777 on its side. **Deck Studio** at <http://127.0.0.1:7778/> edits panes, deck tiles and the accent
(`deckd/deck.config.json`, git-ignored). Everything deckd provides and every setting:
[deckd/README.md](../../deckd/README.md).

## 3. Coding agent hooks (optional; the AGENTS pane needs them)

Install hooks/plugins for Claude Code, Gemini CLI, or OpenCode locally or on remote SSH machines:

```sh
./pd agents install claude               # or: gemini, opencode, all (add --gate for tablet approvals)
./pd agents install-remote <ssh-host> all
./pd agents test                         # verify end-to-end on the tablet
```

For manual JSON snippets, SSH `RemoteForward`, LAN/Tailscale bearer-token setup, and custom webhooks, see
[docs/agents/README.md](../agents/README.md).

Done when: the panel shows the deck, the header link dot is on, saving a file in `pocketjs/apps/desk/` reloads
the tablet, and a deck tile runs its action on the host.

Day-to-day work after this: [dev/workflow.md](../dev/workflow.md).
