#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Kriicky
# dev-navidrome.sh — throwaway Navidrome instance from inside the repository.
#
# Spins up a scratch Navidrome (port 4321) with generated test music, seeds
# test data via the companion service, and leaves it running for manual QA.
# Never touches the user's real Navidrome.
#
# Usage:
#   scripts/dev-navidrome.sh            # start (or restart) the throwaway ND
#   scripts/dev-navidrome.sh --stop     # stop it
#
# Everything lives under testdata/nd/ inside the repository.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ND_DIR="$ROOT/testdata/nd"
ND_BIN="$ND_DIR/bin/navidrome"
ND_VERSION="v0.65.0"
ND_PORT="${ND_PORT:-4321}"
ND_PIDFILE="$ND_DIR/navidrome.pid"

log() { printf '\033[1;36m[dev-navidrome]\033[0m %s\n' "$*"; }

stop() {
  if [[ -f "$ND_PIDFILE" ]] && kill -0 "$(cat "$ND_PIDFILE")" 2>/dev/null; then
    log "stopping Navidrome (pid $(cat "$ND_PIDFILE"))"
    kill "$(cat "$ND_PIDFILE")"
    rm -f "$ND_PIDFILE"
  else
    log "Navidrome not running"
  fi
}

if [[ "${1:-}" == "--stop" ]]; then stop; exit 0; fi

mkdir -p "$ND_DIR"/{bin,data,plugins,music}

# ── Download Navidrome binary once (cached) ───────────────────────────────────
if [[ ! -x "$ND_BIN" ]]; then
  log "downloading Navidrome $ND_VERSION (cached in testdata/nd/bin/)"
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64) ND_ARCH="linux_amd64" ;;
    aarch64|arm64) ND_ARCH="linux_arm64" ;;
    *) log "unsupported arch: $ARCH"; exit 1 ;;
  esac
  URL="https://github.com/navidrome/navidrome/releases/download/${ND_VERSION}/navidrome_${ND_VERSION#v}_${ND_ARCH}.tar.gz"
  TMP="$ND_DIR/bin/navidrome.tar.gz"
  curl -fsSL "$URL" -o "$TMP"
  tar -xzf "$TMP" -C "$ND_DIR/bin" navidrome 2>/dev/null || tar -xzf "$TMP" -C "$ND_DIR/bin"
  mv -f "$ND_DIR/bin/navidrome"* "$ND_BIN" 2>/dev/null || true
  chmod +x "$ND_BIN"
  rm -f "$TMP"
  log "Navidrome binary ready: $($ND_BIN --version 2>/dev/null || echo unknown)"
fi

# ── Generate test music (~30 small synthetic files, 6 artists) ────────────────
if [[ ! -d "$ND_DIR/music/.seeded" ]]; then
  log "generating test music in testdata/nd/music/"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const artists = [
      ["Aurora Skies", "Neon Meridian", ["Midnight Drive","Neon Lights","Horizon Line","Static Bloom","Falling Up"]],
      ["The Hollow Pines", "Roots and Ruin", ["Old Timber","Hollow","Rust Belt","Back Road Prayer","Smoke Over Water"]],
      ["Vela Kane", "Bassline Cartography", ["Sub Level","808 Atlas","Night Frequency","Bass Cathedral"]],
      ["Marlowe and the Fens", "Fenland", ["Drainwater Hymn","Willow Walk","Sedge and Moon","Reed Bed","Fenfire"]],
      ["Kestrel Overdrive", "Mach Divisions", ["Afterburner","Split-S","Mach 1","Redline"]],
      ["Sable Choir", "Vespers", ["Evening Office","Candle Rule","Compline","Nocturne for Strings"]],
    ];
    // ID3v1 tag: last 128 bytes = "TAG" + title(30) + artist(30) + album(30) + year(4) + comment(30) + genre(1)
    function id3v1(title, artist, album) {
      const tag = Buffer.alloc(128, 0);
      tag.write("TAG", 0);
      tag.write(title.slice(0, 30), 3);
      tag.write(artist.slice(0, 30), 33);
      tag.write(album.slice(0, 30), 63);
      tag.write("2026", 93);
      return tag;
    }
    for (const [artist, album, tracks] of artists) {
      const dir = path.join(process.argv[1], artist.replace(/[^A-Za-z0-9]+/g, "-"), album.replace(/[^A-Za-z0-9]+/g, "-"));
      fs.mkdirSync(dir, { recursive: true });
      tracks.forEach((t, i) => {
        // 2KB placeholder with a valid ID3v1 tag so Navidrome indexes artist/album/title
        const buf = Buffer.alloc(2048, 0);
        id3v1(t, artist, album).copy(buf, 2048 - 128);
        fs.writeFileSync(path.join(dir, `${String(i + 1).padStart(2, "0")} ${t}.mp3`), buf);
      });
    }
    fs.writeFileSync(path.join(process.argv[1], ".seeded"), "");
    console.log("music seeded");
  ' "$ND_DIR/music"
fi

# ── Copy the plugin in (if built) ─────────────────────────────────────────────
NDP="$ROOT/dist/navidrome-wrapped.ndp"
if [[ -f "$NDP" && ! -f "$ND_DIR/plugins/navidrome-wrapped.ndp" ]]; then
  cp "$NDP" "$ND_DIR/plugins/"
  log "copied plugin to throwaway ND plugins folder"
fi

# ── Start Navidrome ────────────────────────────────────────────────────────────
if [[ -f "$ND_PIDFILE" ]] && kill -0 "$(cat "$ND_PIDFILE")" 2>/dev/null; then
  log "Navidrome already running (pid $(cat "$ND_PIDFILE"))"
else
  log "starting throwaway Navidrome on 127.0.0.1:$ND_PORT"
  ND_DATAFOLDER="$ND_DIR/data" \
  ND_MUSICFOLDER="$ND_DIR/music" \
  ND_PLUGINS_ENABLED=true \
  ND_PLUGINS_FOLDER="$ND_DIR/plugins" \
  ND_PLUGINS_AUTORELOAD=true \
  ND_PORT="$ND_PORT" \
  ND_LISTENADDRESS=127.0.0.1 \
  "$ND_BIN" > "$ND_DIR/navidrome.log" 2>&1 &
  echo $! > "$ND_PIDFILE"
  sleep 3
  if kill -0 "$(cat "$ND_PIDFILE")" 2>/dev/null; then
    log "Navidrome running: http://127.0.0.1:$ND_PORT (admin/admin seeded by ND)"
    log "logs: testdata/nd/navidrome.log"
  else
    log "Navidrome failed to start — check testdata/nd/navidrome.log"
    tail -5 "$ND_DIR/navidrome.log" || true
    exit 1
  fi
fi

# ── Start companion service + seed ────────────────────────────────────────────
log "starting companion service"
(cd "$ROOT/web" && ALLOW_OPEN_INGEST=${ALLOW_OPEN_INGEST:-1} node server.mjs > "$ROOT/testdata/nd/service.log" 2>&1 &
 echo $! > "$ROOT/testdata/nd/service.pid")
sleep 1
# The service picks the first free port from 8787 (fallback if occupied). Read the
# actual bound port from its log so the seed and the URLs below are correct.
SVC_PORT="$(grep -oE 'listening on http://127\.0\.0\.1:[0-9]+' "$ROOT/testdata/nd/service.log" 2>/dev/null | grep -oE '[0-9]+$' | head -1)"
[[ -z "$SVC_PORT" ]] && SVC_PORT=8787
log "companion service on 127.0.0.1:$SVC_PORT"

# ── Point the plugin at the companion service ────────────────────────────────
# The plugin's manifest default is http://127.0.0.1:8787, but the service may bind
# a different port (free-port fallback). Set its serviceUrl config to match.
if [[ -f "$ND_DIR/plugins/navidrome-wrapped.ndp" ]]; then
  ND_DATAFOLDER="$ND_DIR/data" ND_MUSICFOLDER="$ND_DIR/music" \
    "$ND_BIN" plugin edit navidrome-wrapped \
    --config "{\"serviceUrl\":\"http://127.0.0.1:$SVC_PORT\",\"pushEvents\":true}" \
    >/dev/null 2>&1 || log "warn: could not set plugin serviceUrl config"
fi

log "seeding test data (pushes events + wrapped snapshots)"
SEED_URL="http://127.0.0.1:$SVC_PORT" node "$ROOT/scripts/seed-test-data.js" || log "seed failed — is the service up? check testdata/nd/service.log"

log ""
log "  Dashboard : http://127.0.0.1:$SVC_PORT/"
log "  Wrapped   : http://127.0.0.1:$SVC_PORT/wrapped/alice"
log "  Navidrome : http://127.0.0.1:$ND_PORT"
log "  Stop with : scripts/dev-navidrome.sh --stop"