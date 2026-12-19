# Development log

A condensed history of how the project evolved, kept for context on design decisions. The user-facing history is in [../CHANGELOG.md](../CHANGELOG.md).

## Foundation

- A Go/WASM Navidrome plugin captures every scrobble, playback report and now-playing event, enriches it (genre, album id/year/track count, small cover thumbnail via the Subsonic API), stores it in the plugin KV store and pushes it to a small companion service.
- The companion service (`web/server.mjs`, plain `node:http`, no runtime npm dependencies) keeps per-user play logs, serves the dashboard and the Wrapped story, and rebuilds snapshots pushed by the plugin.
- User list persisted to `DATA_DIR/users.json` (atomic write; corrupt file means warn and start empty), so users with zero plays still appear.
- Minutes are computed from `playedMs` when present, otherwise the track duration for counted plays (0 for uncounted); the formatter shows `<1m`, one decimal below 10 minutes, then whole minutes and `Xh Ym`.

## Authentication

- Wrapped sign-in is a username and password form. `POST /api/login` verifies the credentials against Navidrome's Subsonic `ping` (token = md5(password + salt)), sets an HttpOnly, SameSite=Lax session cookie (Secure behind HTTPS) and never stores or logs the password. Five failures per client address per 15 minutes returns 429.
- Personal routes check the session user (mismatch returns 403). The all-users overview stays public and aggregate-only unless `PUBLIC_STATS=0`.

## Detail views and dashboard extras

- `GET /api/artist/:id`, `/api/album/:id`, `/api/track/:id` compute on demand from the stored records (caps: 50 tracks, 20 albums, 12 months), session-gated. `GET /api/artwork/:id` serves a pushed thumbnail or an SVG placeholder.
- Hash-routed detail view (`#/artist/<id>`, `#/album/<id>`, `#/track/<id>`), clickable rows, "artist of the period" and "your obsession" cards, inline bars with a minutes/plays sort toggle, genre strip, and a theme that follows the OS colour scheme on first visit.
- `MAX_EVENTS_PER_USER` (10000) bounds memory; very old artists may undercount beyond it.

## Share card, calendar, blend

- Share card: canvas-drawn image (`sharecard.js`), saved or shared from the story; no server involvement.
- Listening calendar: `web/calendar.mjs` buckets plays by local calendar day (process `TZ`), computes streaks and busiest day/week; `GET /api/calendar/:user` and `GET /api/day/:user/:date`.
- Blend: `web/blend.mjs` compares two users (formula documented in the file header); `GET /api/blend`. The viewer must be one of the two users.

## Backdrop, story motion, soundtrack

- Backdrop: a paper cut-out collage ("cutpaper") behind the dashboard and story, with outlined year and "SIDE A" numerals; `?backdrop=off` opts out. In the story the pieces are recomposed per slide and kept clear of text and artwork.
- Story transitions: a sleeve-pull wipe between slides and an SVG tonearm "needle drop" before the soundtrack starts; reduced motion falls back to a crossfade.
- Soundtrack: each slide plays a short preview of its track via `/api/preview`. Two engines: an element-based engine (desktop, Android) and a buffer-based Web Audio engine used on iOS/iPadOS, where media elements stall on chunked responses. Override with `?audioengine=buffer|element|auto`; `?audiodebug=1` shows a log panel.
- A reduced-motion setting never produces a hard audio cut (400 ms fade minimum).
- Needs on-device verification for each release: iPhone Safari and Android Chrome (audio starts on the needle tap, works with the silent switch on, no gap at slide changes, lock-screen controls, resume after a call).

## Release hardening

- Concurrency caps on `/api/preview` and `/api/cover`, fail-closed ingest (no `TOKEN` means the service refuses to start unless `ALLOW_OPEN_INGEST=1`), `PUBLIC_STATS`, Subsonic token idle TTL, proxy handling via `TRUST_PROXY`. See [security-audit.md](security-audit.md).

## Push-only plugin (0.2.0)

- Problem: the plugin kept every play (about 900 B each) in its KVStore to compute statistics and snapshots itself. On a library with roughly 18,000 plays the store reached its 16MB cap and every later scrobble failed.
- Change: the service's `events.jsonl` became the single source of truth. The plugin builds the play record, pushes it, and stores nothing on success. A failed push goes into a small outbox (`plugin/internal/outbox`, at most 1000 entries of 4 KB, manifest `maxSize` 4MB) that is flushed in batches through `POST /api/events`; Navidrome is told the scrobble succeeded because the plugin owns the retry.
- Removed: the Go aggregation (`internal/stats`), the `scrobbleRetriever` backfill (`internal/backfill`) and its permission, snapshot pushes, the history push with its watermark, and KV pruning. `retainDays` and `timeZone` remain in the config schema but are ignored.
- Service: `/api/stats` and `/api/snapshots` are computed from the records (a legacy snapshot is served only for a period without plays), and `POST /api/events` lets a `report` replace a scrobble of the same user, track and minute so an outbox replay cannot lose the listened duration.
- Migration: the outbox flush also drains legacy `play:*` rows and a maintenance run deletes the unused `wrapped:`, `stats:` and `meta:` keys.
