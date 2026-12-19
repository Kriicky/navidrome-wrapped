# Navidrome Wrapped

A Spotify-Wrapped-style **year in review** and **live listening stats** companion for
[Navidrome](https://www.navidrome.org), built from Navidrome's own scrobble history. No external services, no Last.fm dependency.

![Dashboard](docs/screenshots/dashboard-1440-light.png)

## Features

- **Dashboard**: server-wide totals, a card per listener, and personal stats by year, month or week (top artists, albums, tracks, genres, listening by hour and day, timeline, new artists discovered).
- **Wrapped story**: a swipeable, 10-slide year in review with a **soundtrack** (short previews of your top tracks, with crossfades and a "needle drop" start).
- **Blend**: compare two listeners (overlap score, common artists and songs, genre match, "might like" lists).
- **Listening calendar**: a GitHub-style year grid with streaks, busiest day and week, and a per-day drill-down.
- **Share card**: save or share your Wrapped as an image (story or square format).
- **Cut-paper backdrop**: the dashboard and story sit on a flat paper collage; add `?backdrop=off` to turn it off.
- Artist, album, track and genre **detail views**, real **Navidrome login** (the service never stores your password), light and dark themes, phone-friendly layout.

| Story (390 px) | Blend | Calendar | Share card |
|---|---|---|---|
| ![Story](docs/screenshots/story-390-light.png) | ![Blend](docs/screenshots/blend-1440-dark.png) | ![Calendar](docs/screenshots/calendar-1440.png) | ![Share card](docs/screenshots/share-card.png) |

(Screenshots use generated demo data.)

## How it works

- **Plugin** (`plugin/`): a Go/WASM plugin using Navidrome's Scrobbler capability. Every play is captured (enriched with genre, album and a small cover thumbnail via the Subsonic API) and pushed to the companion service, which stores it. The plugin keeps no play history of its own: only a small retry outbox in its KV store for plays whose push failed, flushed once the service is back.
- **Companion service** (`web/`): a plain `node:http` service with no runtime npm dependencies. It stores every play in `events.jsonl` (the single source of truth) and computes all statistics and Wrapped reports from it. It serves the dashboard, the story, the detail views and the stats JSON behind a Navidrome login. Navidrome plugins cannot serve HTTP, so the UI lives here.

```
Navidrome (scrobble events)
   |  scrobbler exports (nd_scrobbler_*)
   v
plugin.wasm  --> push each play right away
   |  POST /api/event (bearer TOKEN)
   |  on failure: outbox in KVStore (outbox:<user>:<minute>:<trackId>),
   |  flushed in batches via POST /api/events
   v
web/server.mjs (port 8787)  -->  events.jsonl (all plays)
                            -->  Dashboard  /
                            -->  Wrapped story  /wrapped/<username>
                            -->  Detail view   /#/artist|album|track|genre/<id>
                            -->  Stats JSON  /api/stats/<user>/<period>, ...
```

## Requirements

- **Navidrome 0.65 or newer with plugins enabled** (`ND_PLUGINS_ENABLED=true`, or `[Plugins] Enabled = true`). 0.65 is the tested version.
- Docker with Compose (recommended) or Node.js 22+ for the service.
- To build the plugin: Go 1.25+ (`GOTOOLCHAIN=auto` fetches it) and Node 22+.

## Quick start

### 1. Run the companion service

Generate a shared secret and start the service:

```bash
export WRAPPED_TOKEN="$(openssl rand -hex 32)"
docker compose -f docker-compose.example.yml up -d --build
```

[`docker-compose.example.yml`](docker-compose.example.yml) builds the image from [`Dockerfile`](Dockerfile), publishes the port on localhost only, and gives the service the network alias `wrapped.local` so Navidrome can reach it. Edit `NAVIDROME_URL` to point at your Navidrome and put both containers on the same Docker network. The full list of settings is in [Environment](#environment) below. Without Docker: `cd web && TOKEN=... NAVIDROME_URL=http://localhost:4533 node server.mjs`.

Open `http://127.0.0.1:8787/` to check it is up.

### 2. Build and install the plugin

```bash
scripts/build.sh                     # -> dist/navidrome-wrapped.ndp
cp dist/navidrome-wrapped.ndp /path/to/navidrome/plugins/
```

Then enable it and assign users:

```bash
navidrome plugin enable navidrome-wrapped
navidrome plugin edit navidrome-wrapped --all-users          # or: --users alice,bob
navidrome plugin edit navidrome-wrapped --config '{"serviceUrl":"http://wrapped.local:8787","serviceToken":"<the same token>"}'
```

You can also use Settings, Plugins, Navidrome Wrapped in the web UI. Replace `<the same token>` with `$WRAPPED_TOKEN`.

> **Gotcha: replacing the `.ndp` disables the plugin.** Navidrome disables a plugin whose file hash changed. After every upgrade run `navidrome plugin enable navidrome-wrapped` and **restart Navidrome**.

The plugin pushes plays from the moment it is enabled; it does not import Navidrome's older scrobble history (it no longer asks for the `scrobbleRetriever` permission). About 90 seconds after the plugin loads, and then nightly (`statsCron`), it runs a maintenance task: it pushes the Navidrome user list, queues the cover-art backfill and flushes the outbox.

### 3. Plugin configuration

| Config key | Default | Meaning |
|---|---|---|
| `serviceUrl` | `http://127.0.0.1:8787` | Base URL of the companion service |
| `serviceToken` | *(empty)* | Shared secret sent as `Authorization: Bearer <token>`; must equal the service `TOKEN` |
| `allowedCIDRs` | `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` | Comma-separated CIDR ranges a literal-IP `serviceUrl` may point at. Can only **narrow** the manifest's ranges (see [requiredHosts](#requiredhosts-and-privateloopback-targets)) |
| `pushEvents` | `true` | POST each play to `{serviceUrl}/api/event`. `false` = nothing is recorded anywhere |
| `statsCron` | `17 4 * * *` | Nightly maintenance (user list, cover-art backfill, cleanup of legacy storage keys) |
| `retainDays` | `730` | **Ignored since 0.2.0** (the service keeps the history). Kept in the schema so existing configurations stay valid |
| `timeZone` | *(empty)* | **Ignored since 0.2.0.** The service computes every statistic in its own time zone: set the service `TZ` instead. Kept so existing configurations stay valid |

## Running the companion service

```bash
cd web
TOKEN=change-me NAVIDROME_URL=http://localhost:4533 node server.mjs   # listens on 127.0.0.1:8787
```

### Environment

| Var | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker) |
| `PORT` | `8787` | Listen port |
| `TOKEN` | *(required)* | Shared bearer secret for the **POST ingest endpoints** (`/api/event`, `/api/events`, `/api/snapshot`, `/api/users-list`, `/api/artwork*`). Must equal the plugin's `serviceToken`. **The service refuses to start without it** (fail closed); generate one with `openssl rand -hex 24`. |
| `ALLOW_OPEN_INGEST` | *(unset)* | `1` = start without `TOKEN` (ingest open to anyone who can reach the port, loud warning). **Local development only.** `REQUIRE_TOKEN` is accepted but no longer needed. |
| `HOSTS` | *(empty)* | Extra allowed `Host` hostnames, comma-separated (`name` = any port, `name:port` = that port). `wrapped.local` is always allowed. |
| `DATA_DIR` | `./data` | Where state is persisted: `events.jsonl`, `users.json`, `snapshots.json`, `artwork/` |
| `NAVIDROME_URL` | `http://navidrome:4533` | Base URL the **service** uses to verify logins (Subsonic `/rest/ping`). Must be reachable from the service container (same Docker network). Not used for anything else. |
| `SESSION_SECRET` | *(random per start)* | HMAC key that signs the session cookie. Unset = random at startup, so **sessions end when the service restarts** (users just sign in again). Set it to any long random string to keep the signing key stable. |
| `REQUIRE_LOGIN` | `1` | `0` = turn login off: personal stats/events are open again and `/wrapped` shows the old user picker. Startup prints a warning. Use only if Navidrome is unreachable from the service. |
| `PREVIEWS` | `1` | `0` = no Wrapped soundtrack: the story runs silently and the login keeps nothing derived from the password. |
| `TRUST_PROXY` | *(unset)* | `1` = take the client IP (rate limit) from `X-Forwarded-For` and the `Secure` cookie decision from `X-Forwarded-Proto`. Only set behind a reverse proxy you control. |
| `SESSION_TTL_HOURS` | `168` (7 days) | Session lifetime (also the cookie `Max-Age`). Decimals allowed. Takes precedence over the older `SESSION_TTL_MS`. |
| `SUBSONIC_TOKEN_TTL_HOURS` | same as the session TTL | Idle limit for the Subsonic salt+token kept in memory for previews/covers. Once unused for this long it is dropped; the session stays valid but previews/covers answer `409` until the user signs in again. Shorter than the session TTL = less time a credential sits in memory. |
| `PUBLIC_STATS` | `1` | `1` = `/api/users`, `/api/users/<u>/periods`, `/api/snapshots` and the detail in `/api/health` are readable without signing in (usernames, per-user minutes and top artist). `0` = signed out sees only `{ok:true}` / an empty list / `401`; signed in sees the overview, and `/api/snapshots` only lists your own. The login form needs none of it (usernames are typed). No effect when `REQUIRE_LOGIN=0`. |
| `PREVIEW_MAX_CONCURRENT` | `6` | Max simultaneous `/api/preview` streams per signed-in session (each is a Navidrome transcode). Over the cap: `429` + `Retry-After`. Slots free on finish, error or client disconnect. `0` = unlimited. |
| `COVER_MAX_CONCURRENT` | `8` | Same for `/api/cover` (each is a Navidrome resize). `0` = unlimited. |
| `TZ` | `UTC` | Process time zone (IANA name, e.g. `Europe/Berlin`). Years, months, weeks, days and hours in the dashboard follow it. The plugin's `timeZone` setting is ignored since 0.2.0. |
| `ARTIST_WHOLE_MIN` | `3` | Minimum plays before an artist name containing a separator is treated as one artist rather than split. |
| `DEBUG_EVENTS` | *(unset)* | Any value logs the first 300 bytes of each ingest body. Debugging only; never in production. |
| `LOGIN_MAX_FAILS` | `5` | Failed logins allowed per client IP per window before `429`. |
| `LOGIN_WINDOW_MS` | `900000` (15 min) | Rate-limit window. |
| `MAX_EVENTS_PER_USER` | `50000` | Play records kept per user; the oldest (by `playedAt`) are pruned beyond this (see "Known limits"). Each record costs about 0.7 KB of heap (about 35 MB per user at the default). |
| `MAX_BATCH_EVENTS` | `500` | Most events accepted by one `POST /api/events` (more gets `413`); the `MAX_BODY_BYTES` limit applies too. |
| `MAX_USERS` | `100` | Cap on distinct users (events and known-user list). |
| `MAX_SNAPSHOTS` | `200` | Cap on stored snapshots (oldest dropped). |
| `MAX_ARTWORK_FILES` | `5000` | Cap on stored artwork thumbnails (`DATA_DIR/artwork/`); further thumbs are skipped. |
| `MAX_BODY_BYTES` | `1048576` | Request body limit. |

**Auth scope:** two separate mechanisms.
- **Ingest** (`POST /api/event`, `/api/events`, `/api/snapshot`, `/api/users-list`): the shared `TOKEN` bearer secret (plugin → service).
- **Reading personal stats** (`GET /api/stats/<user>/<period>`, `GET /api/events/<user>`): a signed-in
  **session whose user matches the path user**. No session → `401`, another user's session → `403`.
- **Detail routes** (`/api/artist|album|track|genre/...`): same session rule as stats. `/api/artwork/<id>` is public (thumbnails only).
- **Session routes:** `POST /api/login`, `POST /api/logout` (JSON body; a cross-origin `Origin` gets `403`) and
  `GET /api/session` (public; returns who you are).
- Still public: the static pages, `GET /api/users` (the all-users overview: aggregate per-user totals + top artist,
  no per-play detail), `GET /api/users/<user>/periods`, `GET /api/snapshots` (list of user/period/kind names, no stats; one computed `wrapped` entry per year with plays, plus any legacy snapshots), `/api/health`.
  Keep the port on a trusted network (LAN/Tailscale) anyway: the overview exposes who listens how much.

### Signing in (Wrapped login)

`/wrapped` and `/wrapped/<username>` show a **login form** (Navidrome username + password)
unless you already have a valid session for that user.

1. The browser POSTs `{username, password}` to `POST /api/login`.
2. The service verifies them against Navidrome with a Subsonic `GET {NAVIDROME_URL}/rest/ping`
   using token auth (`t = md5(password + salt)`, random `s` salt, so the password is never sent
   to Navidrome in clear either). Navidrome answers HTTP 200 even for bad credentials, so the
   service checks `subsonic-response.status == "ok"`.
3. On success it sets the cookie `nw_session`: random 256-bit id (kept in an in-memory map
   `id → {username, expires}`) plus an HMAC signature with `SESSION_SECRET`; `HttpOnly`,
   `SameSite=Lax`, `Path=/`, `Max-Age` 7 days, and `Secure` when the request arrived over HTTPS.
4. The page then loads `/wrapped/<your username>`. A visit to `/wrapped/<someone else>` shows the
   login form again; their data is never sent to your browser. "Sign out" on the last slide
   destroys the session server-side.

The password is held only in memory for the duration of the ping; it is never stored or logged,
and only the username goes into the session. **Rate limit:** 5 failed logins per client IP per
15 minutes, then `429` + `Retry-After` (counted before Navidrome is contacted, so a locked IP
cannot be used to test passwords). Sessions live in memory: a service restart signs everyone out.
If Navidrome can't be reached the login returns `502`.

The dashboard's "Your stats" panel uses the same session: "Use my stats" opens an inline sign-in form
(same `POST /api/login`), so you can sign in from either page. `localStorage["nw-user"]` only pre-fills
the username; it never grants access. The old user picker is only shown when `REQUIRE_LOGIN=0`.

**Route access summary**

| Route | Access |
|---|---|
| `GET /api/stats/<user>/<period>`, `GET /api/summary/<user>/<period>`, `GET /api/highlights/<user>/<period>`, `GET /api/periods/<user>`, `GET /api/events/<user>`, `GET /api/artist\|album\|track\|genre/<id>?user=` | Session user must equal `<user>` (`?user=`, default: the signed-in user). No session `401`, other user's session `403`. With `REQUIRE_LOGIN=0` open (detail routes then need `?user=`, else `400`). |
| `POST /api/event`, `/api/events`, `/api/snapshot`, `/api/users-list` | `TOKEN` bearer (`401` if wrong/missing, when `TOKEN` is set) |
| `POST /api/login`, `POST /api/logout`, `GET /api/session` | Public (login is rate-limited) |
| `GET /api/users`, `/api/users/<user>/periods`, `/api/snapshots`, `/api/health`, `/api/artwork/<id>`, static pages | Public |

**Host allowlist (DNS-rebinding defence):** any IP-literal `Host` (`10.0.0.6:8787`,
`[::1]:8787`, a VPN address on a mapped port) is accepted on any port; `localhost` and `wrapped.local`
(plus `HOSTS`) are accepted; any other hostname gets `403`.

**Docker example:** see [`docker-compose.example.yml`](docker-compose.example.yml). Plugin config for it: `serviceUrl = http://wrapped.local:8787`, `serviceToken = <TOKEN>`.

- **Dashboard (all-users overview):** http://127.0.0.1:8787/ — shows server-wide totals and a card per user. (public, aggregate only). "Use my stats" signs you in (Navidrome password) and shows your own stats below.
- **Wrapped story:** http://127.0.0.1:8787/wrapped/&lt;username&gt; — deep-link works. Without a matching session you get a login form (Navidrome username + password); after login you land on your Wrapped and stay signed in for 7 days. See "Signing in" above.
- **Health:** http://127.0.0.1:8787/api/health
- **Stats JSON:** http://127.0.0.1:8787/api/stats/&lt;user&gt;/&lt;period&gt; (requires your session cookie)
  (`period` = `all-time` | `YYYY` | `YYYY-MM` | `YYYY-Www`)

The service persists ingested events under `web/data/` so restarts
don't lose them. Seed realistic demo data with:

```bash
node scripts/seed-test-data.js     # pushes 4800 events + WrappedReports
```

### Users list endpoint

On init and on every nightly maintenance run the plugin POSTs the full Navidrome user list
(`{"users":[{"username","name","isAdmin"}]}`) to `{serviceUrl}/api/users-list`, so users
with no plays still appear in the dashboard overview. It uses the same token/headers as
the other pushes; failures are logged and ignored.

**Persistence:** the service writes the list to `DATA_DIR/users.json` (atomically: temp file +
rename, mode 0644) on every push and reloads it on startup, so zero-play users survive a
container restart without waiting for the next plugin push. Entries are validated on load like
the live endpoint (non-empty string `username`, capped at `MAX_USERS`). A missing file starts
empty; a corrupt file logs a warning and starts empty (never crashes).

**Legacy snapshots:** since 0.2.0 nothing pushes snapshots any more and every report is computed from `events.jsonl`. `POST /api/snapshot` stays for older plugin versions; snapshots they pushed are kept in `DATA_DIR/snapshots.json`
(atomic temp file + rename, mode 0644, debounced ~0.5 s after the last push and flushed on
SIGTERM/SIGINT) and reloaded on startup. A stored snapshot is served only for a period in which the user has no plays; otherwise the computed report wins. Entries are re-validated on load (same checks as `POST /api/snapshot`, each at most
`MAX_BODY_BYTES`, newest `MAX_SNAPSHOTS` kept; bad entries are dropped with a warning, a corrupt file
starts empty).

### Listening minutes

For a **counted** play, listened time is `playedMs` if present, otherwise `durationSec × 1000`.
Scrobble-sourced records have `playedMs: null`; since Navidrome only scrobbles after 50% / 4 min
of playback, using the full track duration is an acceptable approximation. **Uncounted** plays
add no time. This works on already-stored data (no migration). Display: one decimal under 10
minutes (`5.9m`), `<1m` for anything under a minute (never `0m` for a nonzero listen), whole
minutes up to 59, then `Xh Ym`. `/api/users` returns `minutes` as a number with 2 decimals.

### Artist names

Every artist aggregation the service computes itself (dashboard highlights, `/api/summary` on-demand reports,
artist detail and rank, new artists, soundtrack candidates, genre-detail top artists, the users card) counts an
artist under a canonical name (`artistCreditsFor` in `web/server.mjs`):

- Grouping is case-, whitespace-, punctuation- and apostrophe-insensitive ("LIL UZI VERT" = "Lil Uzi Vert", "Jay-Z" = "JAY Z").
  The display name is the most frequent original spelling in the user's records (ties: mixed case over ALL CAPS).
- Joint credits: a record whose `artists[]` has more than one entry credits each; otherwise the raw `artist` string is
  split on `, ` / ` & ` / ` x ` / ` feat. ` / ` ft. ` / ` featuring ` / ` with `. A play by "A, B" counts for A and for B.
- Allowlist (kept whole): the full string is an `artists[]` name, or appears in at least `ARTIST_WHOLE_MIN` (default 3)
  records, and none of its parts is a solo artist elsewhere ("Tyler, The Creator", "Earth, Wind & Fire"). `feat.` credits always split.
- `#/artist/<name>` resolves any spelling and finds the artist at any credit position.
- Stored records are untouched; the map is rebuilt per user whenever the records change.
- `/api/stats` reports are computed from the records, so they use the same canonical names. A legacy pushed snapshot (served only for a period without plays) still carries the plugin's raw names.

## Backdrop

The dashboard and the Wrapped story have a flat "cut paper" layer behind the content (vermilion/ink shapes and outlined
serif numerals, `web/public/backdrop.css` + `backdrop.js`). It is on by default; append `?backdrop=off` to opt out
(remembered in localStorage; `?backdrop=on` re-enables). Hidden in print; no animation.
On the story the three pieces are dynamic: each slide has its own deterministic composition and the pieces glide between them on slide change
(`story.js` dispatches `nw:slide` {index, dir}; `backdrop.js` retargets CSS transform transitions, with a faint idle drift that pauses on hold).
`prefers-reduced-motion` swaps instantly. The dashboard stays static.

## Deploying securely

The service speaks plain HTTP and ships with safe defaults for a single machine; for anything else:

1. **Set `TOKEN`** (required) and the same value as the plugin's `serviceToken`.
2. **Bind deliberately.** `HOST` defaults to `127.0.0.1`. In Docker you need `HOST=0.0.0.0` inside the container, so publish the port on a
   private interface only: `ports: ["<private-ip>:8790:8787"]` (a VPN or LAN address) or a LAN address, never a public one.
3. **Or put an HTTPS reverse proxy in front** (Caddy, nginx, Traefik) and set `TRUST_PROXY=1`. The session cookie then gets the `Secure`
   flag when the proxy sends `X-Forwarded-Proto: https`, and login rate limiting uses the client IP from `X-Forwarded-For` (last hop).
   Without `TRUST_PROXY` both headers are ignored (so a client cannot spoof them), and the cookie is `Secure` only if the service itself
   terminates TLS. Add your public hostname to `HOSTS`, and make the proxy overwrite (not append to) `X-Forwarded-*`.
4. **`PUBLIC_STATS=0` on untrusted networks**: hides usernames and per-user numbers from anyone not signed in.
5. **Keep `REQUIRE_LOGIN=1`** (default) and `PREVIEWS` as you like (`0` stores no Subsonic credentials at all). Consider a shorter
   `SESSION_TTL_HOURS` and `SUBSONIC_TOKEN_TTL_HOURS` on shared hosts.
6. **Concurrency caps** (`PREVIEW_MAX_CONCURRENT`, `COVER_MAX_CONCURRENT`) bound how much Navidrome work one session can trigger; lower
   them if Navidrome runs on weak hardware. Login attempts are limited per IP (`LOGIN_MAX_FAILS`, `LOGIN_WINDOW_MS`).
7. Set a stable `SESSION_SECRET` if you want sessions to survive restarts; keep `DATA_DIR` on a private volume (it holds play history).

The Blend page is visible only to its two participants; each sees the other's aggregate artist/track play counts for the compared period
and nothing else (see docs/security-audit.md).

## Security notes

- **Token auth:** when the service runs with `TOKEN` set it requires `Authorization: Bearer <token>`
  on every POST ingest endpoint (GETs are open by design, see above). Set the plugin's `serviceToken`
  to the same value. Without a token the service refuses to start (`ALLOW_OPEN_INGEST=1` is the
  development-only opt-out).
- **Host allowlist:** the plugin only pushes to `127.0.0.1`, `localhost`, `wrapped.local` or a literal IP inside the
  `allowedCIDRs` setting (default: the RFC 1918 private ranges; the manifest's `requiredHosts` is the upper bound), over http/https. Any other `serviceUrl` is logged
  as a warning and nothing is pushed or recorded.
- **Headers:** every push sends `Content-Type: application/json` (the service rejects other
  types, which blocks cross-site "simple" POSTs) plus the bearer token when configured.
- **KV keys:** the only keys the plugin writes are `outbox:<user>:<minute>:<trackId>`; user names and track ids are
  percent-escaped (`:` -> `%3A`, `%` -> `%25`), so one user's prefix can never match another's.
- **Failure handling:** every play is pushed to the service first. If the push fails, the play (without its cover
  thumbnail) is queued in the outbox and Navidrome is told the scrobble succeeded, because the plugin now owns the
  retry. Only a failing outbox write returns `scrobbler(retry_later)`. See "Outbox" below.

## Throwaway dev instance

`scripts/dev-navidrome.sh` spins up a scratch Navidrome (port 4321) with generated
test music, the plugin, and the companion service — everything under
`testdata/nd/`, never touching your real Navidrome:

```bash
scripts/dev-navidrome.sh           # start (downloads ND v0.65.0 once, caches it)
scripts/dev-navidrome.sh --stop    # stop
```

It reads the service's actual bound port from its log (free-port fallback) and
points the plugin's `serviceUrl` config + the seed at it, so the port-shuffle
never breaks the push.

## Upgrading

Service: rebuild the image (`docker compose up -d --build`) or replace `web/server.mjs`, `web/blend.mjs`, `web/calendar.mjs`
and `web/public/` and restart. Stored data in `DATA_DIR` is compatible between versions; there is no migration.
At least `TOKEN` and `NAVIDROME_URL` must be set (optionally `SESSION_SECRET`, and `TRUST_PROXY=1` behind a proxy).

Plugin: the pushed record gained fields, so replace the installed `.ndp` with `dist/navidrome-wrapped.ndp`
and **restart Navidrome**. Manifest permissions are unchanged: album metadata and cover art use the existing
`subsonicapi` permission (the `artwork` permission is not used for this), so no re-approval is needed.
The service works without the plugin update; new plays just lack album ids, track totals and real covers.

**0.2.0 (push-only plugin):** deploy the service first, then the plugin. The service needs the new `POST /api/events`
replay rule and the computed `/api/stats` (both in this version). The `.ndp` hash changes, so Navidrome disables the
plugin: re-enable it and restart Navidrome. The manifest no longer asks for the `scrobbleRetriever` permission and the
KVStore `maxSize` drops from 16MB to 4MB. The `retainDays` and
`timeZone` settings stay valid but are ignored; set `TZ` on the service instead.

Migration is automatic: the plugin sends any leftover `play:*` rows from older versions through the outbox and deletes
them once the service acknowledges them, and the first maintenance run (about 90 s after load) deletes the unused
`wrapped:`, `stats:` and `meta:` keys. Plays the service already holds are deduplicated, so nothing is counted twice. Old
`snapshots.json` entries are harmless and can be deleted. To shrink a bloated `kvstore.db`, stop Navidrome and `VACUUM` it.

## Development

```bash
# build wasm + pack .ndp (dist/plugin.wasm, dist/navidrome-wrapped.ndp)
scripts/build.sh                  # add --tests to run the Go + web suites first
# or by hand (Go >= 1.25):
cd plugin && GOOS=wasip1 GOARCH=wasm go build -trimpath -buildvcs=false -buildmode=c-shared -o ../dist/plugin.wasm .
cd .. && node scripts/pack.js     # zips manifest.json + plugin.wasm

# tests
cd web && npm test                # node:test
cd plugin && go test ./...
```

## Tests

```bash
# Go (Layer 1: pure Go, no wasm — scrobble rule, capture, outbox, push):
# Requires Go >= 1.25 (GOTOOLCHAIN=auto downloads it).
cd plugin && GOTOOLCHAIN=auto go test ./...        # all packages pass

# Web (service + UI):
cd web && npm test                # node:test, covers server.mjs, login/session/rate-limit
                                  # (auth.test.mjs), detail endpoints (detail*.test.mjs) and headless-Chromium UI flows
                                  # (browser/detail-view/visual tests, desktop 1440px + phone 390px).
# Browser test setup (once; the browser stays inside web/.pw-browsers, git-ignored):
#   cd web && npm install && PLAYWRIGHT_BROWSERS_PATH=$PWD/.pw-browsers npx playwright install chromium
# Without Playwright/Chromium the browser tests are skipped with a note.

# plus: web/test/hardening.test.mjs covers body limits, __proto__,
# NUL keys, disk reload, non-string username rejection.
```

## File layout

```
navidrome-wrapped/
├── LICENSE                  # GNU GPL v3
├── THIRD-PARTY-NOTICES.md   # dependency licenses
├── Dockerfile, docker-compose.example.yml
├── docs/                    # design notes, security audit, development log, screenshots
├── plugin/
│   ├── main.go              # scrobbler exports + lifecycle/scheduler wiring
│   ├── manifest.json        # plugin manifest (permissions, config schema)
│   └── internal/            # scrobble rule, capture, outbox, push
├── web/
│   ├── server.mjs           # companion service (node:http)
│   ├── blend.mjs, calendar.mjs
│   ├── public/              # dashboard, story, detail view, styles
│   └── test/                # node:test suite (+ screenshot scripts)
├── scripts/                 # build.sh, pack.js, dev-navidrome.sh, seed-test-data.js
├── testdata/                # demo scrobble fixtures (written by scripts/seed-test-data.js)
└── dist/                    # build output (git-ignored)
```

## Wrapped story and soundtrack

`/wrapped/<user>` is a record in eleven "tracks": cover, A1 minutes, A2 genres, A3 top artists (count-down),
A4 the #1 artist, A5 top songs, B1 top albums, B2 hour-of-day clock, B3 streak, B4 new artists, liner notes.
Slides with nothing to show (no genre tags, no new artists) are skipped. **Drop the needle** starts auto-advance
(the top segments are the timer) and the soundtrack: each slide plays ~40 s of a song tied to it (the #1 artist's
most played track on the artist slides, the #1 song on A5, …), crossfaded. Tap the left third to go back, elsewhere
to go forward; press and hold or Space pauses; M mutes. Arrow keys and the buttons always work.

- Seamless on phones (`web/public/story-audio.js`): tracks play through Web Audio (`<audio>` -> gain node), so crossfades and mute work on iOS where `element.volume` is ignored (plain `volume` fades are the fallback); the next slide's preview is preloaded while the current one plays, fast tapping never overlaps tracks, a hidden tab or locked screen pauses the story and resumes on return, and lock-screen controls come from the Media Session API. iOS Safari specifics (silent switch, background audio) need a real-device check.
- `GET /api/soundtrack/<user>/<period>` (session user only): candidate track ids per top track/artist/album/genre,
  most played then most recent first. The page tries them in order (history holds tracks since deleted).
- `GET /api/preview/<trackId>` (session only, track must be in the signed-in user's own records): the service
  streams `/rest/stream?format=mp3&maxBitRate=128&timeOffset=⅓` from Navidrome with that user's own Subsonic
  salt + token, capped at ~45 s of audio, `Cache-Control: no-store`. Streaming does not scrobble.
- The salt + token (`md5(password+salt)`, the same pair Navidrome's web UI keeps in the browser) is stored only in
  the in-memory session; it dies on logout, expiry or restart. Sessions created before this feature, or with
  `PREVIEWS=0`, have no token: the story then runs silently and says why on the cover.

## Share card

The last Wrapped screen (liner notes) has **Save image** (1080x1920 story) and **Square** (1080x1080) buttons. The card is drawn
client-side on a canvas by `web/public/sharecard.js` from the stats the story already loaded for the signed-in user (name, period,
minutes, plays, top genre, longest streak, top 5 artists and tracks, hero cover). Paper/ink/vermilion, system serif and sans fonts,
no external requests: the cover comes from same-origin `/api/cover` (falling back to `/api/artwork`), so the canvas is never tainted;
missing art becomes a flat block with an initial. Long names are ellipsised. On phones (coarse pointer + file sharing support) it opens
the share sheet with the PNG, otherwise it downloads `wrapped-<user>-<period>.png`. "Share" became "Copy link". Tests:
`test/sharecard.test.mjs` (model/layout/fit), `test/sharecard.browser.test.mjs` (real PNG download); `node test/shoot-sharecard.mjs`
writes `screenshots/sharecard/`. Not added to the dashboard (only the story has the full stats payload loaded).

## Listening calendar
A GitHub-style year grid on the dashboard (Monday-first weeks, month and weekday labels, legend), shaded in tints of the single vermilion accent. Days are local calendar days (container TZ, e.g. America/New_York), so DST days are just 23 or 25 hours long. Hover, focus or tap a day for date, plays and minutes; click it for that day's top tracks and artists. Above the grid: days listened, longest and current streak, busiest day and busiest week (Monday-start).
- `GET /api/calendar/:user?year=YYYY` (default: this year) -> `{user, year, years, days:[{date, plays, minutes}], summary}`; only days with counted plays are listed. Session user only, ETag-validated.
- `GET /api/day/:user/:date` (`YYYY-MM-DD`) -> `{date, plays, minutes, topTracks, topArtists}`. Same gate.
- Code: `web/calendar.mjs` (maths), `web/public/calendar.js` + `calendar.css` (UI). Tests: `web/test/calendar.test.mjs`; screenshots: `node test/shoot-calendar.mjs` -> `screenshots/calendar/`.
- Story streak slide (B3): the big number plus a month-row year grid (one cell per day, gold tints by plays, the longest run in paper, filled in date order in ~1.2 s; static under reduced motion) and three liner-notes stats (days listened, busiest day, streak now). It fetches `/api/calendar/:user?year=` for the story's year; an all-time story shows the trailing 12 months (a decade of days does not fit a phone, and the last year is the recognisable part; an older all-time record is noted). Hidden when there are no plays or the fetch fails. Code: `web/public/story-calendar.js` (pure helpers + render) + `story-calendar.css`; tests `web/test/story-calendar.test.mjs`; `node test/shoot-story-streak.mjs <label>` -> `screenshots/story-streak/`.

## Blend

`#/blend` (button "Blend with a friend" on the dashboard hero) compares your listening with another user's:
`GET /api/blend?a=<user>&b=<user>&period=all|YYYY|YYYY-MM|YYYY-Www`. Logic lives in `web/blend.mjs`, page in
`web/public/blend.js` + `blend.css`.

- **Score (0-100)** = `round(100 * sum_k sqrt(share_a(k) * share_b(k)))` over canonical artists (share = credited plays / all
  credits of that user in the period; same merging of case variants and joint credits as the rest of the app). 100 means identical
  proportions, 0 no artist in common; play counts do not matter, only shares. A separate genre score appears only when both
  users have 30+ tagged plays (tags are sparse).
- Also: shared artists (both play counts), shared songs, genres in common, and "X might like": the other user's heavy artists
  (3+ plays) that X never played, with a track to start with.
- **Auth**: the signed-in user must be one of the two (401 signed out, 403 otherwise). The other participant's aggregates (artist and
  track play counts) are visible to them; no raw records. Preview buttons only appear for tracks in the viewer's own history.

## Dashboard flair

`web/public/flair.css` and `flair.js` are a presentation layer over `app.js`, `extras.js` and `detail.js`: a full-width vermilion hero band (outside `<main>`, hidden on artist/album/track detail routes), numbered section heads, scroll reveals, growing chart bars, and play-preview buttons on the top artists/albums/tracks lists with a fixed preview dock. Previews reuse `/api/soundtrack`, `/api/preview` and `/api/cover`, and only appear for signed-in sessions that have the soundtrack token. Motion respects `prefers-reduced-motion`.

## Detail view, routing and clickable rows

Every artist, album and track in the dashboard lists and the Wrapped story is a real link
(`<a>`, keyboard focusable, hover state, chevron) to a detail view. One component
(`web/public/detail.js`, styles in `detail.css`) renders all three modes from
`GET /api/artist|album|track|genre/:id?user=&period=`:

- **Genre** (click a genre in the dashboard's genre strip): "Genre · #N of M · <period>", listening time, scrobbles, share, first/last
  play, top songs (Minutes | Plays) with a round preview button on each row, top artists in the genre, minutes per month. Matching is
  case-insensitive on the same split genre list as the dashboard (a record tagged "Rock; Indie" counts under both). Song rows on the
  artist and album pages get the same preview buttons (a sibling `<button>` of the row link, added by `flair.js` only when previews are on).

- **Artist**: artwork, "#N artist of <period> (of M)" (server `rank`/`artistCount`), listening time (whole minutes, plus "about N h"
  for big values), scrobbles, share of your listening, first/last play, top songs (sort by
  minutes or plays), albums ("7/12 tracks" when the album size is known), minutes per month,
  and hour and weekday patterns.
- **Album**: artwork, year, artist link, per-track minutes and plays.
- **Track**: title, artist and album links, plays, minutes, first/last play.

The period bar re-fetches and re-renders; a period with no plays shows an empty state.
Artwork is `<img src="/api/artwork/:id">` (thumbnail or placeholder, no Navidrome token in any URL).

**Routing** is hash based, so deep links, reloads and back/forward work with no server change:

```
#/artist/<name>?period=2026          id is URL-encoded (spaces, &, / ...)
#/album/<albumId or album name>?period=all
#/track/<trackId>?period=2026-12
#/genre/<name>?period=all           canonical spelling from the dashboard; matched case-insensitively
```

`period` is `all | YYYY | YYYY-MM | YYYY-Www` (default `all`) and round-trips through the URL.
An optional `&user=<name>` pins the link to one account. The detail data is personal: the
view uses the session from `/api/session`, and if nobody (or a different user) is signed in
it shows an inline sign-in prompt instead of data. Links generated by the UI omit `user`,
so a shared link shows the recipient their own numbers.

Dashboard and story links carry the period of the snapshot they were rendered from. The
story links go to `/#/...` (the dashboard page hosts the router).

## Dashboard extras

Once you are signed in, `web/public/extras.js` layers extra cards on top of the dashboard lists. It reads
your own aggregates; it never downloads the raw records. `GET /api/highlights/<user>/<period>` returns just what the cards
need (about 7 KB for a 15,000-record user): totals, the top 10 artists/albums/tracks/genres by minutes and by plays, the
artist of the period with its top song and album, the obsession, the previous period's totals and label, and minutes per
day for a month or week. `GET /api/periods/<user>` returns `{years, months, weeks}` that have records or a snapshot.
Both use the same rules as `/api/summary` (so the numbers match), the same session gate (`401`/`403`, `400` for a bad
period), are cached per data version and answer `304` to a matching `If-None-Match`. If they fail, the plain lists stay
as they were. `GET /api/events/<user>` still exists (full record list, session-gated) but nothing on the dashboard fetches it.

Responses of 1 KB or more (JSON, HTML, JS, CSS, SVG) are gzip/deflate-compressed when the client sends `Accept-Encoding`
(`Vary: Accept-Encoding`); static files carry `ETag` and `Last-Modified` and answer `304`.

- **Artist of the period**: top artist with minutes, top song and top album.
- **Your obsession**: the song with the most plays in a single day (shown when it was played at least twice that day).
- **Comparison vs previous period**: minutes and plays with percentage change against the preceding year, month or
  week (not shown for "all time").
- **Period dropdowns generated from your data** (year, then month or week) instead of fixed buttons; the period is kept in the URL (`?period=`).
- **Hero row** for the #1 artist, **inline bars** proportional to #1 in the artist/album/track/genre lists, a
  **Sort by: Minutes | Plays** toggle, and a full-width **genre strip**.
- **Theme** follows the OS (`prefers-color-scheme`) on first visit (`theme-init.js`); the toggle still overrides and is remembered.

## Detail endpoints and artwork

Computed on demand from the per-play records the plugin pushes (`events.jsonl`), so any period works.
All three require a session for `?user=` (no session → 401, someone else's → 403; `?user=` defaults to
the signed-in user). `?period=` is `all` (default), `2026`, `2026-12` or `2026-W49` (UTC, ISO weeks);
anything else → 400. Minutes use the shared listening rule (`playedMs`, else the full duration; plays
that did not count add 0). Plays are records that counted. Users or ids with no plays get `200` with empty arrays.

| Endpoint | Returns |
|---|---|
| `GET /api/artist/<name>?user=&period=` | `{ artist, totals:{minutes,plays,share}, tracks[≤50], albums[≤20], monthly[≤12], hourPattern[24], weekdayPattern[7], firstPlay, lastPlay, rank, artistCount }`. `<name>` is the URL-escaped artist name; `share` = artist minutes / the user's total minutes in the period. Albums group by `albumId`, or by album name for older records; `tracksTotal` is `null` without `albumTrackCount`. |
| `GET /api/genre/<name>?user=&period=` | `{ genre, totals:{minutes,plays,share}, tracks[≤50]:{trackId,title,artist,album,albumId,plays,minutes}, artists[≤10]:{name,plays,minutes}, monthly[≤12], firstPlay, lastPlay, rank, genreCount }`. Counted plays only; `genre` is the period's most frequent spelling; `rank` by plays. An unknown genre or empty period is `200` with zero totals and empty lists; a name that is empty or not a single genre (e.g. `Rock; Indie`) is `400`. |
| `GET /api/album/<albumId or name>?user=&period=` | `{ album:{title,year,artist,tracksPlayed,tracksTotal}, tracks[≤50], minutes, plays, firstPlay, lastPlay, rank, albumCount }` |
| `GET /api/track/<trackId>?user=&period=` | `{ track:{title,album,artist}\|null, plays, minutes, firstPlay, lastPlay }` |
| `GET /api/artwork/<trackId or albumId>` | The stored thumbnail (`image/jpeg` or `image/png`), else a gradient + letter SVG placeholder (`?name=` picks the letter). Public; never contains a Navidrome token. |

`firstPlay`/`lastPlay` are epoch **seconds** (UTC) of the first/last counted play in the period, or `null`.
`rank` is the 1-based position among all artists (resp. albums) with counted plays in that period, and
`artistCount`/`albumCount` is how many there are; `rank` is `null` when there are no counted plays.
**Ranking = counted plays descending, then name ascending** (deterministic; the dashboard lists sort by minutes
by default, so a rank can differ from the position in a minutes-sorted list). Albums rank by `albumId`, else name.

**New optional record fields** on `POST /api/event`: `albumId`, `albumTrackCount`, `albumYear`, and
`artworkThumb` (base64 JPEG/PNG; the service accepts ≤ 64 KiB decoded, and a `data:image/...;base64,`
prefix is allowed; the plugin itself sends 64px thumbs of ≤ 16 KB). The thumb is written to `DATA_DIR/artwork/<trackId>.jpg` (and `<albumId>.jpg`) and is not kept in
the record. Bad or missing thumbs are skipped without failing the event. Older records lack all of these
and fall back (album name grouping, no track totals, placeholder art). Ids that are not plain
`[A-Za-z0-9_-]{1,64}` are hashed for the file name, so no id can escape `DATA_DIR/artwork/`.

**Limit:** only the newest `MAX_EVENTS_PER_USER` (default **50000**) records per user are kept. Older plays
are pruned, so detail for an artist you have not played in a long time can undercount.

**Computed statistics:** the service computes every report on demand from the stored records (`GET /api/stats/<user>/<period>` and
`GET /api/summary/<user>/<period>` return the same numbers; `all` has no snapshot, the dashboard asks `/api/summary/<user>/all`),
with the plugin's counting rules (counted plays only, minutes from `playedMs` else track duration, longest/current streak in UTC
calendar days, first play, histograms, monthly minutes, top lists, new artists). Any valid year, month or week with plays works the same way. Same session gate as `/api/stats`.
Because records are capped at `MAX_EVENTS_PER_USER`, "all time" means "all plays still held": the page shows a
subtle "Since <first record date>" line, noting when older plays were pruned (`recordsCapped` in the JSON).

## Album metadata and artwork thumbnails (plugin push)

Each pushed play record (`POST /api/event`) now also carries, when resolvable:

| field | meaning |
|---|---|
| `albumId` | Navidrome album id (from `getSong`; the PDK `TrackInfo` has no album id) |
| `albumTrackCount` | tracks on the album (`getAlbum` `songCount`) |
| `albumYear` | release year (`getSong`, falling back to `getAlbum`) |
| `artworkThumb` | base64 album-cover thumbnail, requested at 64px via `getCoverArt&size=64` (dropped if >16 KB or not an image) |

All four are `omitempty`: records captured before this change and
tracks where resolution fails simply lack them, and the service falls back gracefully.
`albumTrackCount`/`artworkThumb` are cached per album in the plugin cache (7 days), so an
album costs one `getAlbum` + one `getCoverArt` call, not one per scrobble.
Everything goes through the existing `subsonicapi` permission (`SubsonicAPICallRaw` for the
image bytes), so **no manifest permission change** was needed.

A plugin rebuild is required to get these fields (see "Development" and "Deploy / upgrade").

## How plays get into the service

The service's per-play records (`events.jsonl`) are the single source of truth: they feed the detail views, the extras,
all periods, artist rank, `/api/stats` and `/api/summary`. Two paths fill them:

1. **Live:** every scrobble / playback report is pushed with `POST /api/event` as it happens.
2. **Outbox replay:** if that push fails (service down, wrong token, network), the plugin stores the play in its
   KVStore under `outbox:<user>:<minute>:<trackId>` (the cover thumbnail is dropped) and tells Navidrome the scrobble
   succeeded. A flush task sends the queue through `POST /api/events` (batch).

**Outbox details** (`plugin/internal/outbox`): a play report replaces a scrobble of the same user, track and minute. At most
1000 entries of 4 KB each are kept; when the queue is full the oldest entry is dropped with a logged warning. A flush runs
30 s after a play was queued, 20 s after the plugin loads and on a `*/5 * * * *` cron. It sends batches of 100, deletes
entries only after a 2xx response, stops at the first failure and works within a 15 s budget. The flush also drains
`play:*` rows written by plugin versions before 0.2.0. Only a failing outbox write makes the plugin return
`scrobbler(retry_later)`. Watch the Navidrome log for `outbox:` warnings (service unreachable or token wrong).

`POST /api/events` body: `{"events":[{username, trackId, playedAt, …}, …]}`, at most `MAX_BATCH_EVENTS` entries and
no `artworkThumb`. Each entry goes through the same validation as `/api/event`; an entry that fails it (or has no
numeric `playedAt`, or would exceed `MAX_USERS`) is counted in `rejected` and the rest are stored. Response:
`{"ok":true,"accepted":N,"duplicates":N,"rejected":N}`. The batch is idempotent: identity is (username, trackId,
minute of `playedAt`), the same rule `/api/event` uses, so replaying a batch changes nothing. A batch never overwrites an
existing record, with one exception: a `report` replaces a stored non-report record (a scrobble) of the same user, track
and minute, because an outbox replay can deliver the report after the scrobble half of the play already got through.
The index is rebuilt from `events.jsonl` at startup. Records are kept in `playedAt` order, so pruning at the cap
drops the oldest plays. The batch is appended to disk in one write before the `200` is sent.

The nightly maintenance task (`statsCron`, and 90 s after the plugin loads) pushes the Navidrome user list, queues the
per-user cover-art backfill, schedules a flush and deletes the legacy KV prefixes `wrapped:`, `stats:` and `meta:`.
Task names used by older versions (`rebuild`, `bootstrap`, `history`, `prune`) are still accepted and ignored.

The plugin does not import Navidrome's existing scrobble history, so a fresh install starts counting from the moment it
is enabled. Plays recorded before that are only present if an older plugin version already pushed them.

## Known limits

- **Event cap: `MAX_EVENTS_PER_USER` (default 50000).** The service keeps only the newest records per user
  (the oldest are pruned), and detail views, the extras cards and ranks are computed from those records.
  A heavy listener's older history can therefore be undercounted. Raise the env var if needed (memory grows with it).
- **Old records lack album fields.** Records captured before the plugin update have no `albumId`,
  `albumTrackCount`, `albumYear` or artwork; they group by album *name*, show no "x/y tracks" and use a
  placeholder cover until the track is played again. Existing records are not rewritten.
- **No inbound HTTP routes from the plugin.** Navidrome plugins can't serve
  requests (security model), so the UI lives in the companion service. Run both.
- **No history import.** The plugin only records plays from the moment it is enabled (0.2.0 removed the
  `scrobbleRetriever` backfill and the permission with it).
- **The KVStore is only an outbox.** It is capped at 4MB (manifest `maxSize`) and holds at most 1000 queued plays
  (about 4 KB each at most), so even a long service outage cannot fill it; beyond that the oldest queued plays are dropped
  with a warning.
- **Genre comes from the library** (Subsonic `getSong`). Tracks without a genre
  tag contribute an empty genre (omitted from top-genre stats).
- **Service downtime is covered by the outbox.** If the companion service is down, plays wait in the plugin's outbox
  and are sent in batches once it is back (see "How plays get into the service"). `pushEvents=false` disables recording
  entirely.

- **Scrobble-sourced plays have no listened duration.** A `scrobble` event carries
  no `playedMs` (Navidrome only tells us the play counted, not how long it ran).
  The stats layer falls back to the track's full `durationSec` for counted
  scrobbles, so Wrapped "minutes" reflects the whole track length, not the actual
  listen. Plays that arrive via `playback_report` (state=stopped) carry the real
  `playedMs` and are counted exactly.

- **Wrapped login is real, but small.** Personal stats require a Navidrome login (see "Signing in").
  Limits: sessions are in memory (restart = sign in again); logins need the service to reach
  Navidrome (`NAVIDROME_URL`); the rate limit is per client IP, so behind a proxy without
  `TRUST_PROXY=1` everyone shares one bucket; Navidrome accounts that use only reverse-proxy
  auth, or have no Subsonic password, can't log in here; and the page is plain HTTP unless you
  put TLS in front, so the password crosses your LAN/Tailscale hop in clear (Tailscale encrypts it
  already; a bare LAN does not; terminate TLS or keep it on Tailscale). The all-users overview is
  intentionally open (aggregate only). `/wrapped/<user>` share links no longer work for anyone but
  that user.

### requiredHosts and private/loopback targets

Navidrome blocks plugin HTTP calls to private/loopback addresses unless the manifest's `http.requiredHosts`
contains an **explicit IP or CIDR**. A hostname alone (`wrapped.local`) is *not* enough, because it resolves to a
private Docker address that the hostname entry does not cover. Navidrome logs *"private/loopback addresses require
explicit requiredHosts in manifest"* when this is missing.

The manifest is static (Navidrome reads it at install time and it cannot be changed through plugin config), so it
ships a generic ceiling: `127.0.0.1`, `localhost`, `wrapped.local` and the RFC 1918 private ranges
`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`. That covers any normal Docker or LAN setup.

Two knobs on top of that:

- **Narrow it at runtime** with the plugin setting `allowedCIDRs` (comma-separated), for example
  `172.20.0.0/16` to accept only your Docker network. It can only restrict what the manifest allows; an invalid value
  is ignored with a logged warning. Empty means the default (the RFC 1918 ranges).
- **Widen it** (service on a public IP, a CGNAT/VPN range such as `100.64.0.0/10`, or another hostname that resolves
  to a private address): edit `plugin/manifest.json` -> `permissions.http.requiredHosts`, add the same range to
  `AllowedHosts` / `DefaultAllowedCIDRs` in `plugin/internal/push/push.go` if you also want it accepted by default,
  and rebuild. If the plugin and manifest disagree the pushes fail (Navidrome reports a generic *"unrecoverable"* error); the plugin then keeps the plays in its outbox, so nothing is lost while you fix the setting.

The plugin mirrors the list defensively (`push.AllowedHosts` + `push.SetAllowedCIDRs` in `plugin/internal/push/push.go`):
a `serviceUrl` whose host is not loopback, allowlisted or CIDR-covered is refused with a logged warning
(nothing is pushed or recorded).

### Story transitions and the needle drop
`web/public/story-transitions.js` + `.css`: slides change with a flat sleeve-pull wipe (old-colour panel slides away, outgoing content drifts out, incoming content staggers in from the travel direction; back navigation mirrors; reduced motion = crossfade). "Drop the needle" swings an SVG tonearm onto the cover disc, spins it up, then wipes into the first slide (~1.5s, second tap skips). Audio still starts inside the tap. Frames: `node test/shoot-story-fx.mjs`.

## Running the tests

```bash
cd plugin && go test ./...                   # Go 1.25+
cd web && npm ci && npm test                 # Node 22+; Playwright browser tests skip without Chromium
```

## License

Copyright (C) 2026 Kriicky.

Navidrome Wrapped is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, either version 3 of the License,
or (at your option) any later version (SPDX: `GPL-3.0-or-later`). See [LICENSE](LICENSE).

The plugin is linked against the Navidrome plugin SDK, which is GPL-3.0; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
for all dependency licenses.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md);
the audit history is in [docs/security-audit.md](docs/security-audit.md). Design background is in
[docs/design-notes.md](docs/design-notes.md) and [docs/development-log.md](docs/development-log.md).
