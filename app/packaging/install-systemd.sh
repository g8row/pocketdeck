#!/bin/sh
# Install PocketDeck as a systemd user service (starts with the graphical session).
# Replaces any legacy deckd.service / deskd.service unit if present.
set -eu

BIN="${1:-}"
if [ -z "$BIN" ]; then
  if command -v pocketdeck >/dev/null 2>&1; then
    BIN=$(command -v pocketdeck)
  elif [ -x "$HOME/.local/bin/pocketdeck" ]; then
    BIN="$HOME/.local/bin/pocketdeck"
  else
    ROOT=$(cd "$(dirname "$0")/../.." && pwd)
    if [ -x "$ROOT/app/src-tauri/target/release/pocketdeck" ]; then
      BIN="$ROOT/app/src-tauri/target/release/pocketdeck"
    fi
  fi
fi

if [ -z "$BIN" ] || [ ! -x "$BIN" ]; then
  echo "pocketdeck binary not found (install the .deb/.rpm/.AppImage or pass its path as \$1)" >&2
  exit 1
fi

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"

# Remove legacy CLI deckd.service so it does not compete for ports 7777/7778
if [ -f "$UNIT_DIR/deckd.service" ] || systemctl --user is-enabled deckd.service >/dev/null 2>&1; then
  systemctl --user disable --now deckd.service 2>/dev/null || true
  rm -f "$UNIT_DIR/deckd.service"
  echo "removed legacy deckd.service"
fi

UNIT="$UNIT_DIR/pocketdeck.service"
cat > "$UNIT" <<EOF
[Unit]
Description=PocketDeck: statusbar companion and deckd host daemon
PartOf=graphical-session.target
After=graphical-session.target

[Service]
Type=simple
ExecStart=$BIN --background
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now pocketdeck.service
echo "pocketdeck.service installed: $UNIT"
echo "logs: journalctl --user -u pocketdeck -f    studio: http://127.0.0.1:7778/"
