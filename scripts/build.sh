#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Kriicky
# build.sh — build the Navidrome Wrapped plugin (wasm) + package the .ndp.
#
# Usage:
#   scripts/build.sh          # build plugin.wasm + dist/navidrome-wrapped.ndp
#   scripts/build.sh --tests  # also run the Go + web test suites
#
# Requirements: Go ≥1.25 (GOTOOLCHAIN=auto downloads it), Node ≥18.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"   # lets Go fetch the toolchain version go.mod asks for

log() { printf '\033[1;36m[build]\033[0m %s\n' "$*"; }

# ── 1. Go host build + tests (Layer 1: pure Go, no wasm) ──────────────────────
log "go build -buildvcs=false ./... (host)"
(cd "$ROOT/plugin" && go build -buildvcs=false ./...)

if [[ "${1:-}" == "--tests" ]]; then
  log "go test ./..."
  (cd "$ROOT/plugin" && go test ./...)
  log "web tests"
  (cd "$ROOT/web" && npm test)
fi

# ── 2. wasm build (plain Go wasip1 + c-shared → exports _initialize) ──────────
# -buildmode=c-shared is REQUIRED: it exports _initialize (no params), which
# Navidrome's extism go-sdk auto-calls at instantiation. A plain _start-only
# module panics runtime.notInitialized on the first capability export.
log "wasip1 wasm build (-buildmode=c-shared)"
(cd "$ROOT/plugin" && GOOS=wasip1 GOARCH=wasm go build -trimpath -buildvcs=false -buildmode=c-shared -o "$ROOT/dist/plugin.wasm" .)

# ── 3. Package .ndp (zip of manifest.json + plugin.wasm) ──────────────────────
log "packaging .ndp"
node "$ROOT/scripts/pack.js"

log "done: dist/navidrome-wrapped.ndp"