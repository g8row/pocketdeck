#!/bin/sh
# User-friendly Linux installer for PocketDeck (downloads the latest GitHub Release
# .deb, .rpm, or .AppImage for your architecture, verifies SHA256, and installs it).
set -eu

REPO="${POCKETDECK_REPO:-g8row/pocketdeck}"
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64)  DEB_ARCH="amd64"; RPM_ARCH="x86_64"; AI_ARCH="amd64" ;;
  aarch64|arm64) DEB_ARCH="arm64"; RPM_ARCH="aarch64"; AI_ARCH="aarch64" ;;
  *) echo "unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing required command: $1" >&2; exit 1; }; }
need curl

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "fetching latest PocketDeck release from github.com/$REPO..."
API="https://api.github.com/repos/$REPO/releases/latest"
JSON=$(curl -fsSL "$API")

pick_url() {
  printf '%s\n' "$JSON" | grep -oE '"browser_download_url":\s*"[^"]+' | cut -d'"' -f4 | grep -E "$1" | head -n1
}

CHECKSUMS_URL=$(pick_url 'SHA256SUMS\.txt$' || true)
verify_sha() {
  file="$1"
  [ -n "$CHECKSUMS_URL" ] || return 0
  command -v sha256sum >/dev/null 2>&1 || return 0
  curl -fsSL "$CHECKSUMS_URL" -o "$TMP/SHA256SUMS.txt" || return 0
  base=$(basename "$file")
  expected=$(grep -F "  $base" "$TMP/SHA256SUMS.txt" | awk '{print $1}' || true)
  [ -n "$expected" ] || return 0
  actual=$(sha256sum "$file" | awk '{print $1}')
  if [ "$expected" != "$actual" ]; then
    echo "SHA256 mismatch for $base!" >&2
    exit 1
  fi
  echo "checksum verified ✓"
}

if command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then
  URL=$(pick_url "_${DEB_ARCH}\.deb$" || true)
  if [ -n "$URL" ]; then
    OUT="$TMP/$(basename "$URL")"
    echo "downloading $(basename "$URL")..."
    curl -fL "$URL" -o "$OUT"
    verify_sha "$OUT"
    echo "installing via apt (may prompt for sudo)..."
    sudo apt-get install -y "$OUT"
    echo "PocketDeck installed ✓ — launch it from your application menu or run 'pocketdeck'."
    exit 0
  fi
fi

if command -v dnf >/dev/null 2>&1 || command -v rpm >/dev/null 2>&1; then
  URL=$(pick_url "\.${RPM_ARCH}\.rpm$" || true)
  if [ -n "$URL" ]; then
    OUT="$TMP/$(basename "$URL")"
    echo "downloading $(basename "$URL")..."
    curl -fL "$URL" -o "$OUT"
    verify_sha "$OUT"
    if command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y "$OUT"
    else
      sudo rpm -Uvh "$OUT"
    fi
    echo "PocketDeck installed ✓ — launch it from your application menu or run 'pocketdeck'."
    exit 0
  fi
fi

URL=$(pick_url "_${AI_ARCH}\.AppImage$" || true)
if [ -z "$URL" ]; then
  echo "no matching release asset found for $ARCH at https://github.com/$REPO/releases" >&2
  exit 1
fi

APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/Applications"
BIN_DIR="$HOME/.local/bin"
mkdir -p "$APP_DIR" "$BIN_DIR"
OUT="$APP_DIR/PocketDeck.AppImage"
echo "downloading $(basename "$URL") → $OUT"
curl -fL "$URL" -o "$OUT"
verify_sha "$OUT"
chmod +x "$OUT"
ln -sf "$OUT" "$BIN_DIR/pocketdeck"
echo "PocketDeck AppImage installed ✓ — run 'pocketdeck' or launch $OUT."
