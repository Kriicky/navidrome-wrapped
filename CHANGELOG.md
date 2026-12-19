# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-19

### Changed

- The plugin is now push-only. Every play is pushed to the companion service, whose `events.jsonl` is the single source of truth; the plugin no longer keeps plays in its KV store. This fixes scrobbles being discarded once the 16MB KV store filled up on large libraries.
- Plays whose push fails are parked in a small retry outbox (`outbox:<user>:<minute>:<trackId>`, at most 1000 entries of 4 KB each, oldest dropped with a warning) and flushed in batches of 100 through `POST /api/events`: 30 s after a play was queued, 20 s after the plugin loads and every five minutes. Entries are deleted only after a 2xx response, and Navidrome is told the scrobble succeeded because the plugin owns the retry. Leftover `play:*` rows from older versions are drained the same way.
- Manifest: KV store `maxSize` lowered from 16MB to 4MB, and the `scrobbleRetriever` permission removed.
- `statsCron` now schedules a maintenance task (user list, cover-art backfill, outbox flush, deletion of legacy KV keys) instead of a stats rebuild. The config keys `retainDays` and `timeZone` stay in the schema so existing configurations remain valid, but they are ignored: the service computes every statistic in its own `TZ`.
- Service: `GET /api/stats/<user>/<period>` and `GET /api/snapshots` are computed from the stored records. A legacy pushed snapshot is served only for a period in which the user has no plays. The top-artists/genres overlay on snapshots was removed because the computed report already has canonical names.
- Service: in a `POST /api/events` batch a `report` now replaces a stored scrobble of the same user, track and minute (outbox replay); every other repeat is still a duplicate.

### Removed

- Plugin-side statistics (`internal/stats`), the scrobble-history backfill (`internal/backfill`), the history push with its watermark, snapshot pushes and KV pruning. Navidrome's older scrobble history is no longer imported; plays are counted from the moment the plugin is enabled.

### Upgrading

Deploy the service first, then the plugin, re-enable it and restart Navidrome (see "Upgrading" in the README). Existing KV data is migrated automatically; plays the service already has are deduplicated.

## [0.1.0] - 2026-12-10

First public release.

### Added

- Navidrome plugin (Go/WASM, Scrobbler capability) that captures plays, enriches them with genre, album and cover thumbnail, stores them in the plugin KV store, backfills existing scrobble history and pushes events and nightly snapshots to the companion service.
- Companion service (`node:http`, no runtime dependencies): dashboard, 10-slide Wrapped story with soundtrack, artist/album/track/genre detail views, listening calendar, Blend between two listeners, share card, cut-paper backdrop, light and dark themes.
- Navidrome-verified login with sessions and rate limiting; bearer-token ingest that fails closed without `TOKEN`; `PUBLIC_STATS`, concurrency caps, host allowlist and CSP headers.
- Plugin setting `allowedCIDRs` to narrow which networks the service URL may point at (default: RFC 1918 private ranges); manifest `requiredHosts` covers loopback, `wrapped.local` and the private ranges.
- Dockerfile and Compose example, build and dev scripts, Go and Node test suites.
- GNU GPL v3 or later license.
