# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-10

First public release.

### Added

- Navidrome plugin (Go/WASM, Scrobbler capability) that captures plays, enriches them with genre, album and cover thumbnail, stores them in the plugin KV store, backfills existing scrobble history and pushes events and nightly snapshots to the companion service.
- Companion service (`node:http`, no runtime dependencies): dashboard, 10-slide Wrapped story with soundtrack, artist/album/track/genre detail views, listening calendar, Blend between two listeners, share card, cut-paper backdrop, light and dark themes.
- Navidrome-verified login with sessions and rate limiting; bearer-token ingest that fails closed without `TOKEN`; `PUBLIC_STATS`, concurrency caps, host allowlist and CSP headers.
- Plugin setting `allowedCIDRs` to narrow which networks the service URL may point at (default: RFC 1918 private ranges); manifest `requiredHosts` covers loopback, `wrapped.local` and the private ranges.
- Dockerfile and Compose example, build and dev scripts, Go and Node test suites.
- GNU GPL v3 or later license.
