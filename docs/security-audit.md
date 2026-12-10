# Security audit notes — navidrome-wrapped

Detailed audit history. The reporting policy is in [../SECURITY.md](../SECURITY.md).

**Audit:** continuation of the first automated audit run (Appendix A) · **Date:** 2026-12-09
**Method:** read-only source inspection of the current working tree, plus bounded local probes of `web/server.mjs`
(run on a temp port with a temp `DATA_DIR`, then stopped and cleaned up). No source files were modified.
Existing suites pass on the current tree: `node --test web/test/` 28/28, `go test ./...` all packages OK.

Status vocabulary: **fixed** (verified in current source), **partially fixed**, **open**, **false-positive**,
**needs-validation** (blocked on a fact outside source). Severity is given only to source-confirmed records.

> **2026-12-09 (login update):** N-1's "no per-user authorization" is now addressed for personal
> stats: `GET /api/stats/:user/:period` and `GET /api/events/:user` require a Navidrome-verified
> session for that user (section H). The older "GETs are open / the sign-in is a picker" statements in
> this file describe the state before that change, except for the routes listed as still public in H.
>
> **2026-12-09 (dashboard aggregates):** `GET /api/highlights/:user/:period` and `GET /api/periods/:user` return
> aggregates of a user's own records (top lists, listening days) and go through `requireSessionFor` exactly like
> `/api/summary` (401 / 403, 400 for a bad period). The gate runs before any `If-None-Match` check, so a leaked ETag
> never yields a 304 to the wrong user; responses are `Cache-Control: private, no-cache`. The dashboard no longer
> fetches `/api/events/:user`. Compression is `node:zlib` only, applied after the gate to bodies of 1 KB or more.

## Summary

| | Count |
|---|---|
| Prior findings (13) | 8 fixed, 2 partially fixed (P-4, P-6), 3 open (P-3, P-10, P-13) |
| Prior rejected (3) | 3 remain false-positive |
| Prior needs_validation (3) | 0 resolved by new code; 1 reclassified to a confirmed finding (N-1); 2 remain open |
| New findings | N-1 re-scored (see below), N-2 resolved, 7 low (N-3..N-9), 4 informational (N-10..N-13) |

**Top issues now (all open):**
1. **N-1 (re-scored: Low, accepted by design)** Ingest POSTs require the bearer token (when `TOKEN` is set). Reads are open to anyone who can reach the port, and there is no per-user authorization.
2. **N-2 (resolved)** Content-Type 415 and the Host allowlist are in place. See the 2026-12-09 update below.
3. **P-3** Colon-delimited KV keys let `prune()` delete another user's records and let `listPlays` mix users. This is worse than first reported.
4. **P-9** The memory cap bounds only the per-user event count. Users, snapshots and per-event size are still unbounded.

---

## A. Prior findings — current status

| ID (prior fingerprint) | Orig. sev | Status | Evidence in current source |
|---|---|---|---|
| P-1 `client-xss-unescaped-numeric-fields` | High | **fixed** | `esc()` now wraps every previously raw sink: `app.js:183, 201, 221`; `story.js:256, 267`. Re-swept all `innerHTML`/attribute interpolations in `app.js` and `story.js`. All other dynamic strings go through `esc()` or `textContent`. Remaining non-escaped interpolations are `Math.round()` results, array indices or `toFixed()` output, which are always numbers or `NaN`. |
| P-2 `genre-lookup-unescaped-query` | Medium | **fixed** | `url.QueryEscape` on id and username: `capture.go:272`, `backfill/host.go` (getSong and search3 calls in `Resolve`). |
| P-3 `kv-key-colon-ambiguity-username` | Medium | **open (re-rated, see detail below)** | `types.go:57-62` still builds `play:<user>:<min>:<trackId>` with raw `:`. The minute-bucket change did not touch the delimiter problem, and `prune()` (`main.go:277-298`) is now destructive for colon-containing usernames. |
| P-4 `scrobble-playback-double-write` | Medium | **partially fixed** | Plugin KV is deduped by minute bucket with report-over-scrobble precedence (`types.go:51-59`, `capture.go:198-205`). Not fixed: (a) the service still stores both pushed events (N-5); (b) the two events can straddle a minute boundary and get two keys. |
| P-5 `snapshot-envelope-mismatch` | Medium | **fixed** | `server.mjs:297` returns `snap.json` (the inner report). The client reads top-level fields (`app.js:327`, `story.js:408`). |
| P-6 `server-unbounded-memory-growth` | Medium | **partially fixed; residual tracked as P-9 (open)** | Body cap is real: a 2 MB POST returns 413 (`server.mjs:128-150`, probed). Event cap is per-user count only (`:64-72`). See P-9. |
| P-7 `genre-cache-unbounded` | Low | **fixed** | `maxGenreCacheEntries = 500` with clear-on-full (`capture.go:254-263`). Cosmetic: the comment above `genreCache` still mentions `CacheSetString`, which isn't used. |
| P-8 `push-event-custom-quoteJSON-incomplete` | Low | **fixed** | `quoteJSON` now uses `json.Marshal` (`push.go:330-336`). `Snapshot` still splices the caller-supplied `jsonBody` verbatim. The only caller passes `json.Marshal` output (`main.go:187, 203`), so this is safe today. |
| P-10 `push-fire-and-forget-no-retry` | Low | **open** | Unchanged (`push.go:346-367`). New detail: `rebuild()` returns on the first failing user or push (`main.go:151-153, 187`), so one bad push starves every later user's snapshot until the next cron. |
| P-11 `server-proto-kind-orphan` | Low | **fixed** | `Object.create(null)` accumulator (`server.mjs:~294`). Probed: kind `__proto__` is now returned as an own key. |
| P-12 `server-snapshot-key-colon-split` | Low | **fixed** | NUL-joined `snapKey` (`:58-59`). Lookups filter on the envelope's own `user`/`period`/`kind`, and the colon form is display-only (`displayKey`). Residual nit: a `\u0000` inside user/period/kind could still collide keys, e.g. `("a\0b","c")` vs `("a","b\0c")`. Reject control characters on input if you care. |
| P-13 `now-playing-timestamp-hardcoded-zero` | Info | **open** | `main.go:53` unchanged. No consumer in source. |
| P-14 `server-object-username-orphan` | Info | **fixed** | `typeof rec.username !== "string"` is rejected with 400 (`server.mjs:~255`), and the same check applies on disk reload (`:85`). |

P-1..P-14 follow the order of the prior report, with P-9 left unused in this table. P-9 is the label for the open residual of P-6 (memory growth), described below.

### P-3 detail (open, Medium — escalated impact)
`PlayPrefix("alice")` is `"play:alice:"`, and it also matches keys of a user named `alice:bob` (`play:alice:bob:<min>:<track>`).

- **Destructive prune.** For user `alice`, `main.go:284-293` takes `rest = "bob:<min>:<track>"` and the first-colon segment `"bob"`. `parseInt("bob")` returns `0` (`main.go:312-314`), so `ts = 0 < cutoff` and `KVStoreDelete` removes `alice:bob`'s play record. All of that user's plays can be deleted on the monthly prune.
- **Cross-user data mixing.** `listPlays("alice")` (`main.go:230`) and `EnsureBackfillNeeded` (`backfill.go:176`) use the same prefix. `alice`'s Wrapped report and pushed snapshot include `alice:bob`'s plays. `alice` never gets backfilled if `alice:bob` has records.
- **Precondition:** two usernames where one is `<other>:<suffix>`. Whether Navidrome permits `:` in usernames is not source-visible here. The prior run assumed it does.
- **Smallest fix:** make the user segment unambiguous. Use a delimiter that can't be in a username (`\x1f`), or percent-encode user and trackId in `PlayKey` and `PlayPrefix`. Also make `prune()` skip (`continue`) on a non-numeric segment instead of treating it as 0.

### P-9 detail (open, Medium — residual of P-6)
`server.mjs:63-72, 97-107`:
- `MAX_EVENTS_PER_USER` bounds the list length per username, but usernames are arbitrary strings, so there are unbounded Map keys. I probed it: 7 distinct users accepted with a cap of 3.
- Each event can be up to 1 MB, so the worst case is about 10 GB per username. Cap total bytes, or whitelist and validate fields.
- `snapshots` has no count cap, and each value is up to 1 MB.
- `flushToDisk()` rewrites the entire `events.jsonl` on every POST (O(total) per request). Concurrent `writeFile` calls are unserialized, so the file can interleave or corrupt. Flushes are also unthrottled.
- **Fix:** cap distinct users and snapshots, cap record size after parsing and pick known fields, serialize or debounce the flush (or append-only). With N-1's auth, only the plugin can write.

### P-4 residual
- Plugin side: `capture.go:200-205` ignores a `kvGet` error and proceeds to overwrite. The window is small.
- A replay of the same track within one minute (a short track on repeat) collapses into one record. This is a trade-off of the new key.

---

## B. New findings (ranked)

### Medium

> **Update (companion-service Docker fix, 2026-12-09) — N-1 re-scored Low / accepted; N-2 resolved.**
> - **Auth scope.** `TOKEN` is required (constant-time compare via `timingSafeEqual`) on POST `/api/event`, `/api/snapshot` and `/api/users-list` only. GETs are intentionally open: a browser can't send `Authorization` on navigation, and the sign-in picker means the user list is public in this household deployment. Probed: with `HOST=0.0.0.0 TOKEN=…`, `GET /` and `/wrapped/alice` return 200 without a token; unauthenticated POST returns 401; authenticated POST returns 200.
> - **Startup rule.** An empty `TOKEN` no longer exits. It prints a `*** WARNING … ingest endpoints are unauthenticated ***` banner on stderr when `HOST` is non-loopback. `REQUIRE_TOKEN=1` + empty `TOKEN` exits 1 (`FATAL`). Verified by tests.
> - **Host allowlist.** IP-literal Hosts (any port, IPv4 and `[v6]`) always pass; `localhost`, `wrapped.local` (always) and `HOSTS` entries pass; every other hostname gets 403. The Content-Type 415 check is unchanged.
> - **New residuals (accepted):**
>   1. *GETs open by design.* Anyone who can reach the port can read every user's plays and Wrapped reports. Keep the port on LAN/Tailscale only, never on a public interface or a public reverse proxy.
>   2. *Open ingest when `TOKEN` is empty.* Warn-only is a deliberate availability choice. Anyone reaching the port can forge events and snapshots (bounded by `MAX_USERS`, `MAX_SNAPSHOTS`, the per-user cap and the body cap). Use `REQUIRE_TOKEN=1` to make it fatal.
>   3. *IP-literal Hosts are always allowed.* This is safe against rebinding, because a rebinding page's Host is a hostname, never an IP. It means the Host check gives no protection against a client that already reaches the IP. Cross-site writes are still blocked by the 415 and preflight rule, and cross-site reads by the browser's same-origin policy.
>   4. *`HOSTS` entries are matched exactly.* There are no wildcards, and `name` (without a port) matches any port. A hostname that you add to `HOSTS` and that an attacker can re-point at the service via DNS re-opens rebinding for that name only.
>   5. *Plaintext HTTP and a shared token.* The token travels in clear on the Docker or Tailscale hop. Tailscale encrypts its own transport, but a plain LAN does not.
> - **Still open from the original text below:** no per-user authorization (user A can read user B's reads), and the startup banner prints `127.0.0.1` even when `HOST` is wider (cosmetic).
>
> The original N-1 and N-2 records below are kept for history.

**N-1 · No authentication or per-user authorization on any endpoint** — `web/server.mjs:205-330`; client "sign-in" at `app.js:80-89` and `story.js:105-108`; plugin push `push.go:346-355`
- **Boundary and principal:** any actor that can reach the service port. By default that is any local process or user. If `HOST` widens the bind, it is any network actor.
- **Result (probed):** `GET /api/users` lists every username with play and minute totals and top artist. `GET /api/events/<user>` returns that user's full raw play history, with titles and timestamps. `GET /api/stats/<user>/<period>`, `GET /api/snapshots` and `/wrapped/<user>` return every report. No credential is required to read any user. Equally, `POST /api/event` and `POST /api/snapshot` accept forged data for any username.
- **"Sign-in" is not authentication:** it is a username picked from a list and stored in `localStorage` (`nw-user`). User A can pick B.
- **Share links:** `/wrapped/<user>` (`story.js:181-215`) is an identity URL, not a capability token. It exposes the whole Wrapped report: top tracks, artists, albums and genres with play counts, hourly and weekday listening histograms, streak, first play and new artists. It works for anyone who can reach the service, and the user can't revoke or scope it. `wrapped.html` OG/Twitter tags are static and generic (`My Navidrome Wrapped`). They carry no user data, so link previews don't leak anything beyond the URL.
- **Outbound push contents:** username, trackId, title, album, artist, artist IDs/MBIDs, genre, duration, playedMs, playedAt, playerName and source for every play, plus full report snapshots. They go over plaintext `http://` to `serviceUrl` with no credential.
- **Reclassifies prior needs-validation `server-info-disclosure-host-widen`:** the new code does not address `HOST`. The missing-auth fact is source-confirmed regardless of `HOST`. The deployed `HOST` value only sets who the attacker is. The startup banner (`:383`) prints `127.0.0.1` even when `HOST` widens the bind, which hides the exposure.
- **Smallest fix:** add a shared secret. A new plugin config key such as `serviceToken` is sent as `Authorization: Bearer …` by `push.post`, and the service requires it on all POSTs. Gate reads too: either the token or loopback-only. Refuse to start with a non-loopback `HOST` and no token. If the "all users" overview is intended, document that it is single-household only.

**N-2 [RESOLVED] · Cross-origin writes (CSRF) and DNS-rebinding reads** — `web/server.mjs:250-285`, handler entry `:~175`
- **Boundary:** a browser on the same host, for example a malicious page the user visits.
- **Probed:** `POST /api/event` with `Content-Type: text/plain`, `Origin: http://evil.example` and a JSON body returned `200 {"ok":true}` and stored the record. `text/plain` is a CORS "simple" request, so no preflight blocks it. Requests with a spoofed `Host: evil.example` are also served, so a DNS-rebinding page can read `/api/users`, `/api/events/*` and so on from a loopback-bound service.
- **Result:** any website can inject or poison events and snapshots and so skew totals and the overview. After the P-1 fix the injected strings are escaped, so this is integrity and disclosure, not script execution. Rebinding turns the loopback default into a remote read of N-1's data.
- **Fix:** require `Content-Type: application/json` on POSTs (415 otherwise), which forces a preflight the server never grants. Allowlist the `Host` header (`127.0.0.1:<port>`, `localhost:<port>`, configured names). Combine with the N-1 token.

**P-3** — see above (Medium, open).

**P-9** — see above (Medium, open).

### Low

**N-3 · Service does not dedupe events; comment claims it does** (residual of P-4) — `server.mjs:67-72`; claim at `capture.go:196-197`
`addEvent` always appends. A scrobble and a report for one play are both pushed (the plugin intentionally pushes the report as an upgrade). Probed: two events for the same user/track/playedAt gave `plays: 2` on `/api/users`. The overview totals and top artist are therefore inflated, while the plugin's own KV stats are correct.
**Fix:** key events by `user|trackId|floor(playedAt/60)` and replace, preferring `source:"report"`. Or fix the comment and accept the overview being approximate.

**N-4 · Port fallback can redirect listening data to a squatter** — `server.mjs:33-39, 392-397` with plugin default `http://127.0.0.1:8787` (`main.go:86`)
`findFreePort` silently moves to 8788+ if 8787 is occupied. The plugin keeps pushing, in plaintext with no auth, to 8787. Any local process that binds 8787 first receives every play event and snapshot. Fix: fail fast if the configured port is taken, and add the N-1 token so a squatter can't be mistaken for the service.

**N-5 · No schema validation of pushed records and snapshots** — `server.mjs:250-285`
Only `username`/`trackId` (events) and `user`/`period`/`kind` (snapshots) are checked. Everything else is stored verbatim up to 1 MB, re-served and persisted. The client is safe through `esc()`/`textContent`, and malformed shapes (non-array histograms, null list items) throw into the `renderError` path, which is escaped. Validate against `plugin/internal/stats/schema.json` or a field whitelist. This also bounds P-9.

**N-6 · Backfill overwrites live records** — `backfill.go:134-139`
`Store.Set` is unconditional, so a backfilled record in the same minute bucket replaces a live "report" record, which loses `playedMs`, `playerName` and `genre`. Reuse the capture dedup rule (never replace a report). Note too that `EnsureBackfillNeeded` only backfills when the user has zero `play:` keys (`backfill.go:176-182`), so any live capture before the first rebuild prevents history seeding.

**N-7 · Prune ignores legacy second-granularity keys** — `main.go:293`
Keys written before the minute-bucket change store seconds (about 1.7e9). `×60` makes them look like year ~5000, so they never expire. Retention silently fails for existing data. Only relevant for deployed data; the dev instance is throwaway. Fix: treat a segment greater than about 1e10 as seconds.

**N-8 · Missing browser hardening headers; third-party font fetch** — `server.mjs` (no headers set anywhere); `index.html:7-9`, `wrapped.html:15-17`
No CSP, `X-Content-Type-Options`, `X-Frame-Options` or `frame-ancestors`, and `Referrer-Policy` is not set. Google Fonts loads on every view without SRI, so a self-hosted listening dashboard discloses viewer IP and the page origin to Google. A CSP (`script-src 'self'`) would be useful defense in depth behind the P-1 fix. Self-host the font.

**N-9 · KVStore-full handling (confirmed from source side; was needs-validation)** — `capture.go:206-208`, `main.go:184, 200`, `backfill.go:139`
Source confirms there is no pre-check (`KVStoreGetStorageUsed` is only logged in `OnInit`, `main.go:113`) and no overflow strategy. On a failed `kvSet` the capture returns before the push, so with a full 16 MB store the service also stops receiving events. A failed `KVStoreSet` of the report returns before `push.Snapshot` (`main.go:184-189`). The runtime error surface is host-defined (not source-visible). Prune is monthly with a 730-day default. Fix: check usage in `OnCallback` and prune early above ~80%, and push the event before or independently of the KV write.

### Informational

- **N-10** `/api/*` with malformed percent-encoding returns 500, not 400. Probed: `/api/events/%E0%A4%A` returned 500 and the server survived (`handler().catch`, `server.mjs:~373`). Client side, `story.js:34` `decodeURIComponent` throws uncaught on a bad path, which breaks only that viewer's own page.
- **N-11** `DEBUG_EVENTS` logs the first 300 characters of raw event bodies (`server.mjs:254`). That is PII in logs and a log-injection vector when enabled. Off by default.
- **N-12** `IsAuthorized` always returns true (`main.go:38`). It relies entirely on Navidrome's user assignment, which is fine for this design.
- **N-13** The dashboard "Export JSON" filename embeds the unsanitized `currentUser` (`app.js:275`). Browsers sanitize `download` names, so there is no impact.

---

## C. Prior needs-validation items — resolution

| Item | Result |
|---|---|
| `server-info-disclosure-host-widen` | **Not addressed by new code; promoted to confirmed N-1 (Medium).** `HOST` still widens the bind (`server.mjs:26, 39, 382`) with no token and no loopback restriction on `/api/users` or `/api/events`. The exposure depends on the deployed `HOST` value, which isn't visible in source. The lack of auth is confirmed. |
| `kvstore-maxsize-no-overflow-handling` | **Still open; source gap confirmed (N-9, Low).** The new code adds no overflow handling. The runtime failure mode still needs a dev-instance run to observe. |
| `plugin-host-ssrf-serviceurl` | **Still needs-validation.** The plugin does no host check on `serviceUrl` (`main.go:84-87`, `push.go:346-356`). Whether `requiredHosts` (`manifest.json`: `127.0.0.1`, `localhost`, `wrapped.local`) is enforced is a Navidrome host behavior with no source here (the PDK's host side isn't in the repo). `serviceUrl` is admin-set config, so exploitation needs an admin. The impact if unenforced is exfiltration of all play data to an arbitrary host. Smallest defensive fix: validate the parsed host against the allowlist in `withCaptor`/`rebuild` before calling `push`. Validation plan: set `serviceUrl` to a non-allowlisted host in `scripts/dev-navidrome.sh` and observe `HTTPSend`. |

## D. Prior rejected items — re-check

| Item | Status |
|---|---|
| `server-path-traversal-startswith-guard` | **false-positive (confirmed).** The covering test "path traversal is blocked" passes. `new URL()` normalizes dot segments before `join()`. The `startsWith(PUBLIC)` check (`server.mjs:348`) has no trailing separator, but it is unreachable for sibling-prefix directories after normalization. Add `+ sep` as a cheap hardening step. |
| `push-snapshot-pct-q-escaping` | **false-positive, now moot.** `%q` was replaced by `json.Marshal` (`push.go:330`). |
| `configget-no-schema-defaults` | **false-positive (unchanged).** |

---

## E. Coverage statement

**Covered this run (source inspection, read-only; the server also probed locally):**

| Area | How |
|---|---|
| `web/server.mjs` — body limit, `__proto__`, NUL keys, disk reload, routing, static serving | Full read plus local probes: 413, CSRF text/plain, Host spoof, dedupe, proto kind and username, bad percent-encoding, headers. |
| `web/public/app.js`, `story.js` | Full read. Every `innerHTML`/attribute sink was checked for escaping. Sign-in flow, focus trap, share button and export were reviewed. |
| `web/public/index.html`, `wrapped.html`, `styles.css` | Grepped for scripts, external resources, OG/meta tags, ARIA attributes and external `url()`/`@import`. `styles.css` has no external loads. |
| `plugin/internal/scrobble/types.go`, `capture/capture.go`, `push/push.go`, `backfill/host.go`, `plugin/main.go` | Full read of each, covering key construction, dedup, URL/JSON construction, cache cap, prune and the outbound push contents. |
| Cross-cutting classes | Injection (JSON/URL/HTML/XSS/SQL — no SQL in this codebase), authN/authZ, per-user access, share links, secrets (grep for credentials/tokens: none; no secrets in the repo, and `web/data/` is gitignored and holds only test events), outbound data, input validation, DoS (body cap, event cap, cache cap, disk flush), CSRF/CORS/DNS rebinding, security headers, third-party resources. |
| Dependencies | `go.mod` (the pinned pseudo-version PDK plus test-only libraries) and `package.json` (zero runtime npm deps). No vulnerability database lookup was done. |

**Not covered, or only carried forward from run 1:**
- `plugin/internal/stats/*` (`stats.go`, `period.go`, `types.go`, `schema.json`). Not audited as a boundary. In run 1 the only plugin ledger entry was `plugin/main.go`. Only `period.go` was skimmed for date-range logic. Aggregation-time DoS on very large KV sets and numeric overflow remain unreviewed.
- `plugin/internal/backfill/backfill.go` pagination loop termination (depends on host `next` cursor semantics) and `scrobble/rule.go`. Skimmed only.
- `scripts/*` (`build.sh`, `dev-navidrome.sh`, `seed-test-data.js`, `pack.js`). Not re-audited; run 1's "clean" result is carried forward. The seed script's snapshot envelope should be re-checked against the server contract.
- Navidrome host behavior: `requiredHosts` enforcement, `SubsonicAPICall` user scoping, KVStore full-store errors, whether usernames may contain `:`. None of it is source-visible here. These are the needs-validation items above.
- Deployment: the real `HOST`/`PORT`, reverse proxy, TLS and filesystem permissions on `DATA_DIR` aren't in source, so none are assumed.
- No dynamic testing of the plugin's wasm build, no fuzzing, no browser-based XSS execution testing. Escaping was verified by source review only.
- The `reference/` and `dist/` directories, and the test files, were not reviewed.

This is still a single-reviewer pass, not an exhaustive audit.

## F. New endpoint: POST /api/users-list (added after the live test)

The plugin now pushes the full Navidrome user list (usernames, optional display
names, isAdmin flag) to the service on init and on every rebuild, so users with
zero plays appear in the all-users overview.

**Endpoint review (read-only source inspection):**
- Input validation: requires `users` to be an array (400 otherwise); per-entry
  `username` must be a non-empty string (invalid entries skipped). ✅
- Auth + Content-Type + Host allowlist: inherited from the N-1/N-2 fixes (the
  endpoint is in the authenticated-POST group; 415 on wrong Content-Type; 403 on
  unknown Host). ✅
- DoS: `MAX_USERS` cap (100); entries past the cap are skipped, not stored. Body
  size bounded by `MAX_BODY_BYTES`. ✅
- Injection: `username` is a Map key; `name`/`isAdmin` are rendered via
  `esc()` in app.js. ✅
- **Residual (Low, open):** `knownUsers` is memory-only and not flushed to disk
  like events are. After a service restart it is empty until the next plugin
  init/rebuild push. Impact is low (the plugin re-pushes on every rebuild and on
  Navidrome restart), but a restart window shows fewer users. Smallest fix: flush
  knownUsers to a `users.json` at startup like events, or accept the window.
- **Residual (Informational):** the `isAdmin` flag is exposed in `/api/users`
  responses. Minor for a household dashboard; strip it if the service is ever
  exposed publicly.

## G. users.json persistence and minutes fix

- `DATA_DIR/users.json` (the persisted `/api/users-list` data) is written atomically (temp file +
  rename) with mode 0644, like `events.jsonl`. It holds usernames, display names and admin flags
  only — no secrets or tokens. Load is validated, capped at `MAX_USERS`, and a corrupt file is
  logged and ignored rather than crashing the service.
- The listening-minutes fix (counted play: `playedMs`, else `durationSec`) removes the "0 minutes
  everywhere" display bug for scrobble-sourced records. No security impact.

## H. Wrapped login, sessions and rate limiting (added 2026-12-09)

**What was added** (`web/server.mjs`, `web/public/story.js`, `wrapped.html`, `wrapped.css`):
`POST /api/login`, `POST /api/logout`, `GET /api/session`; in-memory sessions; per-IP failed-login
limiter; session check on `GET /api/stats/:user/:period` and `GET /api/events/:user`.
Method: source review plus the tests in `web/test/auth.test.mjs` and `browser.test.mjs` (a fake
Navidrome that implements `/rest/ping` token auth; headless Chromium). Not tested against a real Navidrome.

**Pre-existing bug found while reproducing (fixed):** the CSP added for N-8 had `style-src 'self'`
without `'unsafe-inline'`, so every `style="…"` attribute was blocked (92 console errors per session).
`wrapped.html`'s `style="display:none"` on the sign-in overlay was ignored, so the overlay was always
shown on top of the page and the picker "did nothing". Fix: `style-src-attr 'unsafe-inline'` (attributes
only; `<style>` elements and all scripts stay blocked). **Residual (Low):** inline style attributes can be
used for CSS-based data exfiltration if an HTML injection ever slips past `esc()`; no such sink is known.

| Area | Result |
|---|---|
| **Cookie** | `nw_session=<id>.<HMAC-SHA256>`; `HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`; `Secure` when the socket is TLS or (with `TRUST_PROXY=1`) `X-Forwarded-Proto: https`. The id is 256 random bits; the signature is checked in constant time **before** the map lookup; a client-chosen id with no valid signature is ignored (no session fixation; a new id is issued on every login). Tested: flags, forged signature, missing signature. |
| **Expiry / revocation** | Server-side `expires` checked on every use, expired entries deleted on sight and swept on login; map capped at 1000 (oldest evicted). Logout deletes the server-side session, so a copied cookie dies too (tested). Tested expiry with `SESSION_TTL_MS`. |
| **Password handling** | Held in local variables only for one request; never stored, never in the session, never logged (the 502 path logs only the transport error message; tested that the password is absent from service output). Body capped (username 128, password 256 chars). Responses use `Cache-Control: no-store`. |
| **Subsonic call** | Query built with `URLSearchParams` (`&`, `=`, spaces, unicode in the username are percent-encoded; tested with `we ird&u=x`). `t = md5(password + salt)` with a fresh random 64-bit salt per attempt (md5 is mandated by the Subsonic protocol, not a design choice). The target is the fixed `NAVIDROME_URL` env value, never request data (no SSRF); redirects are not followed; 5 s timeout. Success requires `subsonic-response.status == "ok"` (Navidrome answers 200 for bad credentials). Transport failure → 502, never a session. |
| **Rate limit** | 5 failures / IP / 15 min, then 429 + `Retry-After`; checked **before** contacting Navidrome, so a locked IP can't keep probing passwords, and a correct password is refused while locked (tested). Malformed login bodies also count. Success does not reset the counter. `X-Forwarded-For` is ignored unless `TRUST_PROXY=1` (tested: spoofed XFF doesn't bypass); with it, the **last** XFF entry is used (the hop our own proxy appended). Table capped at 10 000 IPs. |
| **CSRF / login CSRF** | Three layers: JSON-only `Content-Type` (415 otherwise, forces a CORS preflight that is never granted), an `Origin` must equal `Host` check on login/logout (403, tested), and `SameSite=Lax`. Requests without `Origin` (curl, old clients) are allowed; they can't be driven by a victim's browser cross-site. |
| **Open redirect** | None possible: the form's `action` is the constant `/api/login`, there is no `next`/`redirect` parameter, and the post-login target is `/wrapped/` + `encodeURIComponent(username from the server response)`, a same-origin path. CSP `form-action 'self'`. Without JS a native form post gets 415 (no leak: the password would travel in the body, not the URL). |
| **Authorization** | Stats/events return 401 without a session and 403 if the session user ≠ path user (tested; the body of a 403 contains no data). Case: the typed username is mapped to the pushed name by exact match first, then case-insensitive only if unambiguous. |
| **User enumeration** | Unknown user and wrong password give the same 401 text; timing differs only by Navidrome's own response. |

**Residual risks (accepted unless noted):**
1. **Plaintext HTTP.** The password and cookie cross the LAN/Tailscale hop unencrypted unless TLS is
   terminated in front. Tailscale encrypts the transport; a bare LAN does not. The `Secure` flag cannot be
   set on plain HTTP. *Recommendation: serve over Tailscale or put TLS in front, then set `TRUST_PROXY=1`.*
2. **Shared rate-limit bucket behind NAT / proxy (Medium for availability).** Docker port publishing or a
   proxy can make every client appear as one IP. Then 5 bad attempts by anyone lock **all** logins for 15
   minutes (a trivial LAN-side lockout), and without `TRUST_PROXY=1` behind a proxy the bucket is shared.
   Existing sessions keep working. There is no per-username limit (it would let an attacker lock a victim
   out), so a distributed guesser with many IPs (or an IPv6 /64) is not stopped.
3. **Origin check vs. reverse proxies.** The `Origin == Host` rule breaks logins if a proxy rewrites `Host`;
   the proxy must preserve it (and `HOSTS` must allow the public name).
4. **Sessions are in memory.** A restart logs everyone out (by design). `SESSION_SECRET` only keys the
   signature; it does not make sessions survive restarts.
5. **Subsonic token in Navidrome's logs.** `u`, `t` and `s` are in the ping's query string; anyone who can
   read Navidrome's access logs can brute-force `md5(password+salt)` offline. Inherent to Subsonic token auth.
6. **Still public by design:** `GET /api/users` (per-user play/minute totals, top artist, display name, `isAdmin`),
   `/api/health` (usernames, counts), `/api/snapshots` and `/api/users/:user/periods` (which users have which
   periods, no stats), and all static pages. A logged-in user can read only their own stats/events, but
   everyone who can reach the port still sees who listens how much (N-1's accepted residual).
7. **Ingest is unchanged.** `POST /api/event|snapshot|users-list` still rely on `TOKEN`; with an empty
   `TOKEN` anyone who reaches the port can forge data for any user, which would show up in that user's
   *own* Wrapped. Login does not protect integrity.
8. **`REQUIRE_LOGIN=0`** reverts personal reads to open (startup warns). **Dashboard follow-up:** `app.js`
   ("Your stats" panel, not changed here) fetches the gated routes without handling 401/403, so a signed-out
   visitor sees "HTTP 401" there until they sign in via `/wrapped`; the cookie is shared.
9. **Share links** `/wrapped/<user>` now only work for that user's own session.

## I. Detail endpoints and artwork (added 2026-12-09)

New routes in `web/server.mjs`: `GET /api/artist/:id`, `/api/album/:id`, `/api/track/:id` (all `?user=&period=`)
and `GET /api/artwork/:id`; `POST /api/event` also accepts an optional `artworkThumb`. Audit result: no new
open findings. Covered by `web/test/detail.test.mjs`.

| Area | Result |
|---|---|
| Per-user access | The three detail routes go through `requireSessionFor`: no session → 401, another user's session → 403. If `?user=` is omitted it defaults to the session user. With `REQUIRE_LOGIN=0` they are open, like the other personal routes. |
| ID parsing | `:id` is taken from the raw path segment (`[^/]+`) and `decodeURIComponent`-ed; malformed escapes → 400. The id is only compared with record fields (`===`), never used as a path, key or regex. |
| Path traversal (artwork) | The id never reaches the filesystem unchanged. It is used as the file stem only if it matches `^[A-Za-z0-9_-]{1,64}$`, otherwise a SHA-256 prefix is used (`h-<hex>`). The file is always `DATA_DIR/artwork/<stem>.jpg`. Tested with `..%2F`, `%2e%2e`, `..%5C` and an id containing `/`. |
| Artwork access | `/api/artwork/:id` is **public** (no session): `<img>` loads must work and it holds no listening data. Ids are Navidrome track/album ids, so the exposure is "someone who guesses an id can see a 64px cover". No Navidrome token or password is ever in a URL or response. |
| Artwork ingest | Behind the ingest `TOKEN`. The thumb must be base64 (optional `data:image/(jpeg\|png);base64,` prefix), ≤ 64 KiB decoded, and start with JPEG or PNG magic bytes; anything else is silently skipped and the event is still stored. Files are written temp + rename, mode 0644. `artworkThumb` is not kept in the event record. The file's content type on serve is sniffed from the magic bytes, and `nosniff` is set. |
| Artwork residual | The number of artwork files is not capped (each ≤ 64 KiB). Only a holder of the ingest `TOKEN` can create them (or anyone, if `TOKEN` is empty, see N-1). Existing art for an id is not overwritten. |
| XSS | Detail routes return JSON only. The placeholder SVG puts one `escXml`-escaped character from `?name=` (max 8 chars in, first code point out) into a `<text>` node; the gradient hue comes from a hash. No scripts, and the CSP blocks inline script anyway. |
| Response size | Capped: top 50 tracks, top 20 albums, last 12 months, fixed 24/7 patterns. |
| DoS | Each request is one linear pass over the user's records, bounded by `MAX_EVENTS_PER_USER` (10000). `period` is validated (`all`, `YYYY`, `YYYY-MM`, `YYYY-Www`) → 400 otherwise. |
| New record fields | `albumId`, `albumTrackCount`, `albumYear` go through the same `sanitizeEvent` type/length rules as the other fields. |
| Cache | Detail routes send `Cache-Control: no-store`. Artwork: 1 day for real art, 5 min for placeholders. |

## J. Round 3 audit (2026-12-09)

**Scope and method.** Scoped, quick-profile pass over the code added since section I: login/session/rate limiter,
the session-gated detail routes, `/api/stats|events`, public `/api/artwork`, the `artworkThumb` ingest, `users.json`
persistence, CSP/headers, the client files (`auth.js`, `app.js`, `extras.js`, `detail.js`, `story.js`) and
`plugin/internal/capture/enrich.go`. Source review plus local probes through the test suite (fake Navidrome, temp
`DATA_DIR`, no live service touched). **Partial coverage:** the audit tooling's companion files and validators
were not available, so no schema validation was run. Fixes were applied in this pass.

### Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| R3-1 | **Medium** | **Login rate limit bypass by parallel guesses.** The 5-failures check ran before `await readBody` and `await subsonicPing`; a failure was recorded only after Navidrome answered. A burst of N concurrent bad logins from one IP all passed the check, so the limit only held for serial attackers (Navidrome has no throttle of its own on Subsonic token auth). | **fixed** |
| R3-2 | Low | **IPv6 bucket evasion.** The limiter keyed on the full address, so a client with a /64 had 2^64 buckets. | **fixed** (keyed on the /64) |
| R3-3 | Medium with empty `TOKEN`, Low otherwise | **Artwork disk fill.** Thumbnails (<= 64 KiB, two files per event: track + album id) outlive the capped event list and had no count cap; with the default warn-only empty `TOKEN`, anyone who can reach the port could fill the disk. | **fixed** (`MAX_ARTWORK_FILES`, default 5000, seeded from the directory at first write) |
| R3-4 | Low | **Garbage numeric env values disable controls.** `LOGIN_MAX_FAILS`, `LOGIN_WINDOW_MS`, `SESSION_TTL_MS` (and the other limits) parsed to `NaN`: the limiter never locked and sessions never expired (`NaN <= now` is false). | **fixed** (`posInt` falls back to the default) |
| R3-5 | Low | **Session-map eviction by one account.** Logins are unlimited for a valid user; 1000 of them evicted every other user's session. | **fixed** (20 sessions per user, oldest of that user dropped first) |
| R3-6 | Low | **`/api/users-list` stored arbitrary fields** (`{...u}`) in memory and `users.json` (up to 1 MB per entry, any nesting; also re-served in part by `/api/users`). | **fixed** (whitelist: `username`, `name` string, `isAdmin` boolean; same on reload) |
| R3-7 | Low | **Lone UTF-16 surrogates crash the UI.** `slice(0, 512)` in `sanitizeEvent` (or a crafted `"\ud83d"`) stores a malformed string; `encodeURIComponent` in `detailHref`/`art()` then throws and the dashboard lists or detail page fail to render. `art()` also sliced labels mid-emoji. Reachable by anyone who can ingest (open ingest when `TOKEN` is empty). | **fixed** (server `toWellFormed` after truncation; client `encodeSafe`/`artLabel`) |
| R3-8 | Low | **Event with object/array/boolean `trackId`** was stored with `trackId: "undefined"` (the rejected field fell through to `String(undefined)`). | **fixed** (400) |
| R3-9 | Low | **Placeholder SVG could embed a non-XML character** from `?name=` (control chars, U+FFFE), producing an ill-formed image. No script path (still `escXml`'d, CSP and `nosniff` apply). | **fixed** (replaced with the music-note glyph) |
| R3-10 | Info | Static guard `startsWith(PUBLIC)` had no trailing separator. Unreachable (URL normalisation removes dot segments), now `PUBLIC + sep`. | **fixed** |
| R3-11 | Low | **Plugin `fetchThumb` trusted the `image/*` Content-Type** and never looked at the bytes (SVG/HTML labelled `image/...` would be base64'd and pushed; the service drops it by magic bytes, so no impact beyond waste). | **fixed** (JPEG/PNG magic check; **the plugin changed, `plugin.wasm` and the `.ndp` were rebuilt**). The old test fixture `ff d8 01 02` was not a valid JPEG header and was changed to `ff d8 ff e0`. |
| R3-12 | Info | **Snapshots were memory-only** (lost on restart until the nightly push). | **fixed** (new `DATA_DIR/snapshots.json`, atomic, mode 0644, debounced; same validation, `MAX_BODY_BYTES` per entry and `MAX_SNAPSHOTS` re-applied on load, so a tampered file cannot bypass limits; corrupt file starts empty). It holds the same Wrapped/stats data the API already serves. |

No Critical or High findings. Regression tests: `web/test/round3.test.mjs` (13 tests, R3-1..R3-10 in the test names) and
`TestThumbRequiresJPEGOrPNGMagic` in `plugin/internal/capture/capture_test.go`.

### Checked and clean

- **SSRF / injection in login:** `NAVIDROME_URL` is fixed config; the query is built with `URLSearchParams`; redirects are not followed; control characters in the username are rejected. No timing oracle beyond Navidrome's own.
- **Cookie:** HMAC-signed id verified in constant time before the lookup; HttpOnly, SameSite=Lax; server-side expiry and revocation. **CSRF:** JSON-only Content-Type (415), Origin must equal Host on login/logout (an `Origin: null` is rejected), SameSite cookie.
- **Authorization:** detail routes, `/api/stats`, `/api/events` all go through `requireSessionFor`; `?user=` cannot select another user (403), and `__proto__`/odd ids only hit `Map` lookups or `===` comparisons.
- **Artwork path:** id never reaches the filesystem unchanged (safe stem or SHA-256 prefix); ids with `/`, `..`, `%2e`, backslash tested. Content type comes from magic bytes with `nosniff`; non-image bytes are never stored (size <= 64 KiB, base64 charset checked before decode, JPEG/PNG magic required).
- **DOM XSS / `javascript:` URLs:** every dynamic string in `innerHTML` is passed through `esc()` or is a number produced by `Math.round`/`toFixed`/an index; all `href`s come from `detailHref` (always `#/...`) or a constant `/wrapped/` + `encodeURIComponent`; `route.type` is whitelisted by the router regex and `route.id`/`user`/`period` only reach `esc()`, `textContent` or `encodeURIComponent`. Attributes are double-quoted everywhere, so the missing `'` escape is not exploitable. Hash `period` is validated by regex. Sign-in prompt text (including session/route user names) goes through `esc()`.
- **CSP:** `script-src 'self'`, no inline scripts, `frame-ancestors 'none'`, `form-action 'self'`, `base-uri 'none'`.

### Residual risk (accepted or needs a deployment fact)

1. `events.jsonl` still grows by one line per accepted event between restarts (compacted only at startup). With a set `TOKEN` only the plugin can write; with an empty `TOKEN` this is the same open-ingest disk-fill risk as before (P-9 / N-1). Use `TOKEN` and `REQUIRE_TOKEN=1`.
2. The rate limiter is still per client address: behind NAT or a proxy without `TRUST_PROXY=1` everyone shares one bucket (lockout by any LAN client). With `TRUST_PROXY=1` on a port that is also reachable directly, `X-Forwarded-For` is attacker-controlled, which defeats the limiter. Only enable it when the proxy is the sole path. A distributed guesser with many addresses is not stopped (no per-username limit by design).
3. `/api/artwork/:id` is public; real art versus the placeholder tells a caller that some user played that id (ids are Navidrome ids, not guessable). Artwork already stored for an id is never replaced, and a literal id of the form `h-<32 hex>` could shadow a hashed id (ingest-token holders only).
4. `canonicalUser` falls back to a Unicode case-insensitive match; whether Navidrome folds case the same way is not source-visible (needs validation). Impact is limited to which pushed name a Navidrome-authenticated user maps to.
5. Unchanged from section H: plaintext HTTP between browser and service, Subsonic token visible in Navidrome logs, open public listing routes (`/api/users`, `/api/health`, `/api/snapshots`, periods), `style-src-attr 'unsafe-inline'`.

## K. Batch ingest `POST /api/events` (added 2026-12-09)

New ingest surface, same posture as `/api/event`:

- **Auth/CSRF:** the generic POST gate runs before routing, so the bearer `TOKEN` (when set) and the `application/json`
  rule (415) apply with no per-route code. Tests: 401 without or with a wrong token, 415 for `text/plain`.
- **Size:** `MAX_BODY_BYTES` (1 MiB, 413) plus `MAX_BATCH_EVENTS` (500, 413). Sanitized strings are still clipped to 512
  units and `artists` to 32, so an accepted batch's memory is bounded by 500 x one event.
- **Validation:** every entry goes through `sanitizeEvent` (field whitelist, so no `__proto__`/`constructor` keys survive);
  a bad entry is counted as `rejected` and does not fail the batch. Entries carrying `artworkThumb` or lacking a numeric
  `playedAt` are rejected, so a batch can never write the artwork directory and every stored entry is idempotent.
- **MAX_USERS:** enforced per entry; entries for new users past the cap are `rejected`.
- **Disk/memory:** `MAX_EVENTS_PER_USER` is now 50000 (about 35 MB heap per user). Replays add nothing to `events.jsonl`
  (duplicates are not appended). Residual: a token holder can still fill up to MAX_USERS x cap records; that is the same
  trust boundary as `/api/event`. With an empty `TOKEN` the endpoint is open, exactly like the single-event one.
- **Dedupe index:** Map keyed by `user|track|minute`; user names only ever appear as Map keys and inside strings.

## L. Wrapped soundtrack: previews streamed with the session's Subsonic token (added 2026-12-10)

**Change to §H "Password handling":** the password is still never stored. What the login now keeps, **in the
server-side session object only** (never in the cookie, on disk, in a response or a log), is the Subsonic
`u`/`s`/`t` triple from the ping it already makes: `t = md5(password + salt)`. That pair is password-equivalent for
the Subsonic API (as for any Subsonic client, and exactly what Navidrome's own web UI receives from `/auth/login`
and keeps in localStorage), so it is treated as a credential:

| Control | Detail |
|---|---|
| Lifetime | Dies with the session: logout, expiry (`SESSION_TTL_MS`), eviction, service restart. |
| Use | `GET /api/preview/:trackId` → `${NAVIDROME_URL}/rest/stream` (fixed env URL, no request-controlled target, no redirects, 20 s to first byte; fetched with `node:http` so a client hang-up destroys the upstream socket and Navidrome stops transcoding, tested) and `GET /api/cover/:trackId?kind=album\|artist` → `getSong` + `getCoverArt?size=600` (only `image/jpeg\|png\|webp\|gif` relayed, never SVG; ≤ 4 MB; `Cache-Control: private`). Both require the session and a track from the session user's own records. |
| Scope | The session's own user only; the track must appear in **that user's own** listening records (404 otherwise, also for other users' tracks). `/api/soundtrack/:user/:period` goes through `requireSessionFor` (401/403). |
| Output | Only `audio/*` upstream responses are relayed, re-labelled `audio/mpeg`, capped at ~45 s of 128 kbit/s (`PREVIEW_MAX_BYTES`), `Cache-Control: no-store`, `nosniff`. Subsonic JSON errors become a plain 404/502; upstream bodies/headers are never echoed. |
| Side effects | `/rest/stream` does not create scrobbles or now-playing entries (checked in Navidrome's `server/subsonic/stream.go`), so previews never count as plays. Transcoding (`format=mp3`) is needed for `timeOffset`; results land in Navidrome's transcoding cache. |
| Off switch | `PREVIEWS=0`: nothing derived from the password is kept; `/api/preview` answers 409, the story runs silently. |

Tests: `test/soundtrack.test.mjs` (gates, cap, deleted track, other user's track, token absent from logs,
`PREVIEWS=0`), `test/story-audio.browser.test.mjs` (real MP3 playback, crossfade, fallback, pause/mute, silent mode).

---

## M. Release-hardening review (2026-12-10)

A review before public release found four **Low** issues and no Medium or higher. Each is now configurable; the defaults keep the
existing behaviour for current deployments (a deployment that already sets `TOKEN` needs no change).

| # | Finding | Resolution |
|---|---|---|
| 1 | No concurrency cap on `/api/preview` and `/api/cover` (each starts a Navidrome transcode/resize). | `PREVIEW_MAX_CONCURRENT` (default 6) and `COVER_MAX_CONCURRENT` (default 8), per session, `429` + `Retry-After` above the cap, slots released on finish, upstream error and client abort. `0` = unlimited. The cover relay now aborts the upstream request when the client leaves. |
| 2 | Plain HTTP on the bind address; `Secure` cookie only when TLS is detected. | Documented in README "Deploying securely": bind to a private interface or use an HTTPS proxy with `TRUST_PROXY=1` (the only case in which `X-Forwarded-Proto`/`-For` are believed; covered by a test). |
| 3 | `/api/users`, `/api/health`, `/api/users/:user/periods`, `/api/snapshots` are unauthenticated and expose usernames, per-user minutes and top artist. | Intentional for a household dashboard, now optional: `PUBLIC_STATS=0` returns nothing useful signed out (`{ok:true}`, empty list, `401`) and only the caller's own snapshots when signed in. |
| 4 | Subsonic salt+token kept in memory for the whole session. | `SUBSONIC_TOKEN_TTL_HOURS` (idle limit, default = session TTL) drops it early; `SESSION_TTL_HOURS` shortens the session; `PREVIEWS=0` never stores it. |

Also changed: **ingest now fails closed.** An empty `TOKEN` used to start with open ingest (N-1 above, warn only); the service now exits
with a clear error unless `ALLOW_OPEN_INGEST=1` (development). Statements elsewhere in this file about "open ingest when `TOKEN` is
empty" describe the earlier behaviour.

**Blend page model.** `/api/blend` requires a session; the viewer must be one of the two users (otherwise `403`; signed out `401`).
Each participant sees the other's aggregate counts (artist and track play counts, genre shares) for the compared period, never raw
records, timestamps or a third user's data. Preview buttons only appear for tracks in the viewer's own history.

**Intended threat model.** Trusted household/friends on a private network, behind Navidrome's own credentials. Not designed to be
exposed to the open internet without a TLS reverse proxy; do not publish the port directly.


---

# Appendix A. First automated audit run


## A.Report

## Security Audit Report — navidrome-wrapped

**Run:** navidrome-wrapped-run-1 · **Profile:** quick · **Date:** 2026-12-09
**Target:** the working tree (no git history)
**Coverage:** all 4 trust boundaries covered by 2 hunters + 1 coverage critic. Quick profile = partial coverage; the critic found 1 accepted discovery (snapshot-envelope-mismatch) recorded here and 1 minor needs_validation (SSRF) deferred.

### Verdict

**13 confirmed findings** (1 high, 5 medium, 5 low, 2 informational), 3 needs_validation, 3 rejected. The most consequential: a **stored XSS** in the client UI (unescaped numeric fields rendered into innerHTML) and a **cross-component envelope mismatch** that makes every snapshot render empty. Neither blocks install, but both should be fixed before the UI is trusted.

### Confirmed findings (by severity)

#### HIGH
| fingerprint | result | fix |
|---|---|---|
| client-xss-unescaped-numeric-fields | `item.plays` + histogram `count` interpolated raw into innerHTML at 5 sites (app.js:187,205,225; story.js:193,204). Unauthenticated POST /api/snapshot stores HTML that executes in every viewer's browser. | Apply esc() to plays/count at all 5 sinks, or coerce Number() at render. |

#### MEDIUM
| fingerprint | result | fix |
|---|---|---|
| server-unbounded-memory-growth | readBody buffers entire POST with no cap; events Map grows without eviction. Unauthenticated actor consumes unbounded heap. | Add max body size (e.g. 1 MB, 413 if exceeded); cap events per user or ring-buffer. |
| genre-lookup-unescaped-query | SubsonicAPI query built without url.QueryEscape; `?`,`&`,`#`,` ` in trackID/username truncate or split the query. | QueryEscape id + username in capture.go:130 and backfill/host.go:116,125. |
| kv-key-colon-ambiguity-username | prune() splits KV key at first `:`; username containing `:` parses wrong field → records never pruned or pruned early. | Escape colons in components, or use a delimiter that can't appear (e.g. \x00), or structured Map. |
| scrobble-playback-double-write | Both scrobble + playback_report fire per play → two KVStore entries, stats double/over-count. No dedup in current source. | De-dup in capture.go (key on username+trackId+timestamp window) or mark-as-update rather than append. |
| snapshot-envelope-mismatch | push.Snapshot + seed script wrap WrappedReport in {json:<report>}; client renderAll reads top-level fields → all snapshots render empty. | Unwrap server-side: GET /api/stats returns result[kind] = snap.json. |

#### LOW
| fingerprint | result | fix |
|---|---|---|
| server-snapshot-key-colon-split | Snapshot key colon-joined; username/period containing ':' shifts split indices → wrong period/kind served. | Escape colons or use structured Map. |
| server-proto-kind-orphan | kind "__proto__" on plain {} sets prototype not own prop → snapshot written but unreachable via /api/stats (404). | Object.create(null) or Map for the accumulator. |
| push-event-custom-quoteJSON-incomplete | quoteJSON() misses \b, \f, other <0x20 control chars → invalid JSON payload to service. | Use encoding/json marshalling instead of custom quoter. |
| push-fire-and-forget-no-retry | push.Snapshot has no retry; one failed push drops the snapshot until next cron. (Event path IS retried by host scrobbler.) | Queue failed snapshots for retry on next scheduler callback, or accept the gap. |
| genre-cache-unbounded | globalGenreCache map has no size cap; grows for plugin lifetime (~1MB per 10k tracks). | Cap the cache (LRU or max-entries) or use ndhost.CacheSetString. |

#### INFORMATIONAL
| fingerprint | result |
|---|---|
| server-object-username-orphan | Non-string username becomes Map object key; string lookup never finds it (write-succeeds-read-fails). |
| now-playing-timestamp-hardcoded-zero | session.timestamp always 0; no source-visible consumer yet, so impact is hypothetical. |

### Needs validation (3)
1. **server-info-disclosure-host-widen** — HOST env widens bind beyond loopback; no auth on any endpoint. Missing fact: deployed HOST value. Deployer check: inspect run command / env.
2. **kvstore-maxsize-no-overflow-handling** — manifest declares maxSize:16MB but no code checks KVStoreGetStorageUsed or handles full-store error. Plan: fill KVStore past 16MB in dev-navidrome.sh, observe error propagation.
3. **plugin-host-ssrf-serviceurl** — push.post() sends to config-set serviceUrl; manifest declares requiredHosts but PDK enforcement not source-visible. Plan: set serviceUrl to non-allowlisted host, observe whether HTTPSend rejects it.

### Rejected (3, sound)
1. **server-path-traversal-startswith-guard** — WHATWG URL normalizes dot segments + decodes %2e%2e before join(); guard never bypassed. Local check: /../web/server.mjs → 404.
2. **push-snapshot-pct-q-escaping** — Go %q produces valid JSON for practical user/period/kind strings; the \xNN gap is theoretical.
3. **configget-no-schema-defaults** — ConfigGet calls all have manual default fallbacks; maintenance duplication, not a boundary violation.

### Coverage statement
Quick profile: 2 hunters covered all 4 trust boundaries (service-http, client-xss, plugin-host, scripts-dev). 1 coverage critic verified completeness, calibrated severities (1 adjustment: now-playing low→informational), and found 1 accepted discovery (snapshot-envelope-mismatch, now confirmed medium above) + 1 deferred needs_validation (SSRF). No follow-up hunter wave (quick profile). This run does not exhaust the target; a deep profile would split units per subsystem + lifecycle mode.

### Scripts boundary (all clean)
build.sh + dev-navidrome.sh: all vars quoted, set -euo pipefail, no shell injection. seed-test-data.js: writes fixtures only. pack.js: zip correctness verified locally via Python zipfile (testzip() CRC passes, both entries decompress byte-identical). No defects.


## A.Findings detail

## Findings Detail

Full evidence + fix for each confirmed finding.

### [HIGH] client-xss-unescaped-numeric-fields
**Surface:** web/public/app.js + story.js
**Boundary:** browser DOM — server JSON rendered into innerHTML
**Principal:** unauthenticated network actor POSTing /api/snapshot (any actor reaching :8787)
**Input:** snapshot JSON fields topTracks/topArtists/topAlbums/topGenres[].plays and hourHistogram/weekdayHistogram[] — fully actor-controlled via POST /api/snapshot
**Control:** esc() applied to name/subtitle/username but NOT to plays/count fields before innerHTML interpolation
**Result:** stored HTML/script from the snapshot POST executes in every viewer's browser session (cross-session via shared in-memory Map persistence)
**Fix:** Apply esc() to item.plays and count at all five interpolation sites, or coerce to Number() at render time (Number(item.plays) || 0).
**Evidence:**
- web/public/app.js:187 — `<span class="text-xs text-muted tabular-nums">${item.plays} play${...}</span>` (raw interpolation into innerHTML)
- web/public/app.js:205 — `title="${h}:00 — ${count} plays"` (count raw in attribute context)
- web/public/app.js:225 — `<div class="text-xs tabular-nums" ...>${count}</div>` (count raw in innerHTML)
- web/public/story.js:193 — `<span class="slide-plays">${plays} play${...}</span>` (raw)
- web/public/story.js:204 — `title="${h}:00 — ${count} plays"` (count raw in attribute)
- web/public/app.js:363-368 — esc() escapes & < > " but is NOT applied to plays/count at the five sinks above

### [MEDIUM] genre-lookup-unescaped-query
**Surface:** capture.go:130, backfill/host.go:116,125
**Boundary:** plugin → SubsonicAPI query-string builder
**Principal:** trackID/username/mediaFileID from Navidrome library metadata
**Input:** trackID or username containing '?', '&', '=', '#', or space (legal in artist/album/title)
**Control:** fmt.Sprintf("getSong?id=%s&u=%s", ...) without url.QueryEscape
**Result:** Query string truncated at '?' or ' ' in ID; '&' in username splits param; '#' truncates; wrong metadata or silent empty genre returned
**Fix:** Wrap trackID, username, mediaFileID with url.QueryEscape before Sprintf
**Evidence:**
- c
- a
- p
- t
- u
- r
- e
- .
- g
- o
- :
- 1
- 3
- 0
-  
- (
- l
- o
- o
- k
- u
- p
- G
- e
- n
- r
- e
- )
- ,
-  
- b
- a
- c
- k
- f
- i
- l
- l
- /
- h
- o
- s
- t
- .
- g
- o
- :
- 1
- 1
- 6
-  
- (
- R
- e
- s
- o
- l
- v
- e
-  
- g
- e
- t
- S
- o
- n
- g
- )
- ,
-  
- b
- a
- c
- k
- f
- i
- l
- l
- /
- h
- o
- s
- t
- .
- g
- o
- :
- 1
- 2
- 5
-  
- (
- s
- e
- a
- r
- c
- h
- 3
- )

### [MEDIUM] kv-key-colon-ambiguity-username
**Surface:** scrobble/types.go:50, main.go:284-288
**Boundary:** KVStore key format ↔ prune() parser
**Principal:** username containing ':' (Navidrome allows any non-empty string)
**Input:** username="alice:beta" → key "play:alice:beta:1234:trackId"
**Control:** prune() splits at first ':' to extract timestamp; PlayPrefix matches prefix
**Result:** Prune parses "alice" instead of "1234" → wrong cutoff test; records may never be pruned or pruned too early. KVStoreList(prefix) works but parsing breaks
**Fix:** Use a delimiter guaranteed not in username/trackID (e.g., '\x1f' unit separator) or percent-encode username in key
**Evidence:**
- t
- y
- p
- e
- s
- .
- g
- o
- :
- 5
- 0
-  
- P
- l
- a
- y
- K
- e
- y
-  
- b
- u
- i
- l
- d
- s
-  
- k
- e
- y
- ;
-  
- m
- a
- i
- n
- .
- g
- o
- :
- 2
- 8
- 4
- -
- 2
- 8
- 8
-  
- p
- r
- u
- n
- e
- (
- )
-  
- s
- p
- l
- i
- t
- s
-  
- r
- e
- s
- t
- [
- i
- ]
-  
- !
- =
-  
- '
- :
- '
-  
- t
- o
-  
- f
- i
- n
- d
-  
- t
- i
- m
- e
- s
- t
- a
- m
- p

### [MEDIUM] scrobble-playback-double-write
**Surface:** capture.go:33-70 CaptureScrobble + CapturePlaybackReport
**Boundary:** Navidrome event dispatch → KVStore play:* records
**Principal:** one track playback generating both events
**Input:** Navidrome dispatches Scrobble (counted=true) AND PlaybackReport(stopped) for the same play
**Control:** Both handlers call c.capture() which writes to KVStore with PlayKey(user, playedAt, trackID)
**Result:** Both events fire for every play. Scrobble has counted=true+PlayedMs=nil; report has correct verdict+PlayedMs. If timestamps differ (they do — threshold crossing vs stop), two KVStore entries. Stats double-counts or overcounts depending on report's counted verdict.
**Fix:** Deduplicate: use only PlaybackReport(stopped) for the counted record (it has the real playedMs + verdict), or bucket by (user,trackID,floor(ts/60)) and prefer the report's verdict.
**Evidence:**
- c
- a
- p
- t
- u
- r
- e
- .
- g
- o
- :
- 3
- 3
- -
- 7
- 0
-  
- b
- o
- t
- h
-  
- h
- a
- n
- d
- l
- e
- r
- s
-  
- w
- r
- i
- t
- e
-  
- u
- n
- c
- o
- n
- d
- i
- t
- i
- o
- n
- a
- l
- l
- y
- ;
-  
- t
- y
- p
- e
- s
- .
- g
- o
- :
- 5
- 0
-  
- P
- l
- a
- y
- K
- e
- y
-  
- u
- s
- e
- s
-  
- p
- l
- a
- y
- e
- d
- A
- t
-  
- i
- n
-  
- k
- e
- y
- ;
-  
- P
- L
- A
- N
- .
- m
- d
- :
- 6
- 8
-  
- +
-  
- R
- E
- S
- E
- A
- R
- C
- H
- .
- m
- d
- :
- 1
- 9
- 6
-  
- c
- o
- n
- f
- i
- r
- m
-  
- N
- a
- v
- i
- d
- r
- o
- m
- e
-  
- d
- i
- s
- p
- a
- t
- c
- h
- e
- s
-  
- b
- o
- t
- h
-  
- s
- c
- r
- o
- b
- b
- l
- e
-  
- A
- N
- D
-  
- p
- l
- a
- y
- b
- a
- c
- k
- _
- r
- e
- p
- o
- r
- t
-  
- f
- o
- r
-  
- e
- v
- e
- r
- y
-  
- p
- l
- a
- y

### [MEDIUM] server-unbounded-memory-growth
**Surface:** web/server.mjs
**Boundary:** network — POST /api/event and POST /api/snapshot (no size or count cap)
**Principal:** unauthenticated actor reaching :8787
**Input:** arbitrarily large POST body (readBody concatenates all chunks, no max) + unbounded events Map growth (push per event, no eviction)
**Control:** none — no Content-Length check, no max buffer, no Map size limit
**Result:** single large POST consumes proportional heap; cumulative events push grows the in-memory Map without bound → memory pressure on the shared service
**Fix:** Add a max body size (e.g. 1 MB) checked before buffering (respond 413 if Content-Length exceeds); cap events per user or use a ring buffer.
**Evidence:**
- web/server.mjs:90-97 — readBody: `req.on("data", c => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks)...))` — no size cap
- web/server.mjs:199 — `events.get(key).push(rec)` — no eviction or max-length check
- Source fact: node:http imposes no default body size limit

### [MEDIUM] snapshot-envelope-mismatch
**Surface:** web/server.mjs + web/public/app.js + plugin/internal/push/push.go
**Boundary:** cross-component trust gap (producer envelope vs consumer top-level fields)
**Principal:** any viewer of the dashboard or Wrapped story
**Input:** snapshot pushed by plugin (push.Snapshot) or seed script wraps WrappedReport in {json:<report>}
**Control:** GET /api/stats returns result[kind] = whole envelope; client renderAll reads data.topTracks etc. at top level
**Result:** every snapshot renders empty/undefined for all viewers (dashboard + story show no data)
**Fix:** Unwrap server-side: in GET /api/stats return result[kind] = snap.json (the inner WrappedReport) so the API contract matches what the client expects.
**Evidence:**
- plugin/internal/push/push.go:61-64 — Snapshot posts {user,period,kind,json:<WrappedReport>}
- scripts/seed-test-data.js:299-300 — same envelope shape
- web/server.mjs:214-215 — snapshots.set(key, snap) stores whole envelope
- web/server.mjs:234 — result[kind] = snap returns whole envelope
- web/public/app.js:331-335 — renderAll(data) reads data.topTracks (undefined; lives under data.json)

### [LOW] genre-cache-unbounded
**Surface:** capture.go:121 globalGenreCache
**Boundary:** plugin in-memory map ↔ wasm heap
**Principal:** one Navidrome instance's plugin lifetime
**Input:** 1000+ unique trackIDs played over instance lifetime
**Control:** map[string]string with no size cap or eviction
**Result:** Cache grows unbounded within one plugin load. Each entry ~100 bytes (trackID + genre). 10k tracks → ~1MB. Wasm heap may be limited (Navidrome config). Low risk unless Navidrome restarts rarely and library is huge
**Fix:** Add LRU eviction or size cap (e.g., 1000 entries); or clear cache on plugin restart (already happens — wasm instance lifecycle)
**Evidence:**
- c
- a
- p
- t
- u
- r
- e
- .
- g
- o
- :
- 1
- 2
- 1
-  
- g
- l
- o
- b
- a
- l
- G
- e
- n
- r
- e
- C
- a
- c
- h
- e
-  
- =
-  
- &
- g
- e
- n
- r
- e
- C
- a
- c
- h
- e
- {
- m
- :
-  
- m
- a
- k
- e
- (
- m
- a
- p
- [
- s
- t
- r
- i
- n
- g
- ]
- s
- t
- r
- i
- n
- g
- )
- }

### [LOW] push-event-custom-quoteJSON-incomplete
**Surface:** push/push.go:36-56 quoteJSON()
**Boundary:** plugin → companion service JSON payload
**Principal:** user string
**Input:** user containing \b, \f, or other control chars (\x08, \x0c)
**Control:** quoteJSON() only handles ", \, \n, \r, \t; all other chars pass through raw
**Result:** Invalid JSON: \x08 or \x0c inside a JSON string is a control char that must be escaped. JSON parser (service) rejects payload or silently drops event
**Fix:** Replace quoteJSON with json.Marshal([]string{s}) or use encoding/json string escaping; or add cases for \b, \f, and other <0x20 chars
**Evidence:**
- p
- u
- s
- h
- .
- g
- o
- :
- 3
- 6
- -
- 5
- 6
-  
- q
- u
- o
- t
- e
- J
- S
- O
- N
-  
- s
- w
- i
- t
- c
- h
-  
- b
- l
- o
- c
- k
-  
- c
- o
- v
- e
- r
- s
-  
- o
- n
- l
- y
-  
- "
- \
- \
- \
- n
- \
- r
- \
- t
- ;
-  
- d
- e
- f
- a
- u
- l
- t
-  
- a
- p
- p
- e
- n
- d
- s
-  
- r
- a
- w
-  
- b
- y
- t
- e

### [LOW] push-fire-and-forget-no-retry
**Surface:** push/push.go:23-33 Event(), main.go:187,203 push.Snapshot
**Boundary:** plugin → companion service HTTP POST
**Principal:** play event or stats snapshot
**Input:** service temporarily down or 5xx response
**Control:** post() returns error; Event() caller (capture.go:81) returns error; Snapshot() caller (main.go:187,203) returns error
**Result:** Caller returns error → Navidrome scrobbler retries with backoff. But push.Snapshot (main.go:187) has no retry path visible in source; one failed push drops that snapshot until next scheduled rebuild
**Fix:** Document that snapshot push is best-effort; or add a retry queue; or accept that next cron rebuild (17 4 * * *) will succeed
**Evidence:**
- p
- u
- s
- h
- .
- g
- o
- :
- 6
- 7
- -
- 8
- 7
-  
- p
- o
- s
- t
- (
- )
-  
- r
- e
- t
- u
- r
- n
- s
-  
- e
- r
- r
- o
- r
-  
- o
- n
-  
- n
- o
- n
- -
- 2
- x
- x
-  
- o
- r
-  
- t
- r
- a
- n
- s
- p
- o
- r
- t
-  
- f
- a
- i
- l
- ;
-  
- m
- a
- i
- n
- .
- g
- o
- :
- 1
- 8
- 7
- ,
- 2
- 0
- 3
-  
- r
- e
- t
- u
- r
- n
-  
- e
- r
- r
- o
- r
-  
- b
- u
- t
-  
- n
- o
-  
- r
- e
- t
- r
- y
-  
- l
- o
- g
- i
- c
-  
- v
- i
- s
- i
- b
- l
- e

### [LOW] server-proto-kind-orphan
**Surface:** web/server.mjs
**Boundary:** network — POST /api/snapshot (write) then GET /api/stats/:user/:period (read)
**Principal:** unauthenticated actor POSTing a snapshot with kind "__proto__"
**Input:** {"user":"p","period":"2026","kind":"__proto__"} → stored in snapshots Map → GET /api/stats/p/2026
**Control:** result[kind] = snap on a plain object {} — assignment to key "__proto__" sets the prototype, not an own property
**Result:** Object.keys(result) is empty → 404 Not Found. Snapshot is written and listed in /api/snapshots but unreachable via the primary stats read path.
**Fix:** Use `const result = Object.create(null)` or a Map for the stats response accumulator, or reject/normalize kind values that collide with Object.prototype keys.
**Evidence:**
- web/server.mjs:230-234 — `const result = {}; ... result[kind] = snap;` then `if (Object.keys(result).length === 0) return notFound(res);`
- Local check: POST {user:"p",period:"2026",kind:"__proto__"} → 200 {ok:true}; GET /api/stats/p/2026 → 404 Not Found

### [LOW] server-snapshot-key-colon-split
**Surface:** web/server.mjs
**Boundary:** network — POST /api/snapshot + GET /api/users/:user/periods + GET /api/stats/:user/:period
**Principal:** unauthenticated actor POSTing an event/snapshot with a username or period containing ':'
**Input:** username "a:b" → snapshot key "a:b:2026:wrapped"; split(":") indices shift
**Control:** none — key is colon-joined but components are not escaped or delimiter-checked
**Result:** periods route returns ["b"] instead of ["2026"]; stats route returns result["2026"] instead of result["wrapped"] — wrong period/kind labels served to the client
**Fix:** Use a delimiter that cannot appear in components (e.g. \x00 or a structured Map<user, Map<period, Map<kind, snap>>>), or escape colons in components before joining.
**Evidence:**
- web/server.mjs:214 — `const key = `${snap.user}:${snap.period}:${snap.kind}`;`
- web/server.mjs:185 — `.map(([key]) => key.split(":")[1])` (periods route)
- web/server.mjs:233 — `const kind = key.split(":")[2];` (stats route)
- Local check: POST {user:"a:b",period:"2026",kind:"wrapped"} → GET /api/users/a:b/periods returns {"periods":["b"]}; GET /api/stats/a:b/2026 returns {"2026":{...}} not {"wrapped":{...}}

### [INFORMATIONAL] now-playing-timestamp-hardcoded-zero
**Surface:** main.go:53
**Boundary:** NowPlaying handler → Cache session state
**Principal:** companion service reading now-playing state
**Input:** req.Timestamp not in PDK struct; session.timestamp hardcoded 0
**Control:** json.Marshal(session) serializes timestamp:0
**Result:** Now-playing cache entry always has timestamp:0. Companion service cannot compute session duration or detect stale sessions
**Fix:** If PDK lacks Timestamp field, document limitation or use time.Now().Unix() as fallback
**Evidence:**
- m
- a
- i
- n
- .
- g
- o
- :
- 5
- 3
-  
- "
- t
- i
- m
- e
- s
- t
- a
- m
- p
- "
- :
-  
- 0
- ,
-  
- /
- /
-  
- n
- o
- t
-  
- i
- n
-  
- t
- h
- e
-  
- P
- D
- K
-  
- s
- t
- r
- u
- c
- t
- ;
-  
- f
- i
- l
- l
- e
- d
-  
- b
- e
- l
- o
- w

### [INFORMATIONAL] server-object-username-orphan
**Surface:** web/server.mjs
**Boundary:** network — POST /api/event with non-string username
**Principal:** unauthenticated actor POSTing {"username": {"x":1}, "trackId": "t"}
**Input:** rec.username is an object → Map key is an object reference
**Control:** no type check on rec.username before `events.set(key, [])`
**Result:** event stored under an object key; GET /api/events/:user (string lookup) never finds it — orphaned data, same write-succeeds-read-fails pattern as proto-kind-orphan but different root cause (type vs delimiter)
**Fix:** Coerce rec.username to String() or reject non-string usernames with 400.
**Evidence:**
- web/server.mjs:196-199 — `if (!rec.username || !rec.trackId) return badRequest(...); const key = rec.username; events.set(key, [])` — no String() coercion or type check
- Local check: POST {username:{x:1},trackId:"t"} → 200 {ok:true}; subsequent GET /api/events/{x:1} (string) → []



## A.Needs validation

## Needs Validation

Records blocked on a fact outside source. Each has a precise blocker + deployer-resolvable plan.

### server-info-disclosure-host-widen
**Surface:** web/server.mjs
**Boundary:** network — bind address controlled by HOST env (default 127.0.0.1)
**Missing fact:** if HOST widens the bind, /api/users exposes every username, play count, listening minutes, and top artist to all network actors with no auth
**Plan:** Document the HOST env contract; if non-loopback binding is intended, add a shared-secret or token check, or restrict /api/users to loopback.

### kvstore-maxsize-no-overflow-handling
**Surface:** main.go KVStoreSet calls, manifest.json maxSize
**Boundary:** plugin KVStore ↔ 16MB limit
**Missing fact:** KVStoreSet returns error when full. capture.go:77-78 returns error but no retry/prune fallback. Backfill and rebuild may fail with opaque KVStore-full error
**Plan:** Check KVStoreGetStorageUsed before bulk writes; trigger prune or compact; or document behavior when full

### plugin-host-ssrf-serviceurl
**Surface:** plugin/internal/push/push.go:67-87 + manifest.json permissions.http.requiredHosts
**Boundary:** plugin -> companion service HTTP POST (serviceUrl from config)
**Missing fact:** if unenforced, SSRF to arbitrary hosts possible
**Plan:** Set serviceUrl to a non-allowlisted host in dev-navidrome.sh; observe whether HTTPSend rejects it. If yes, requiredHosts enforced. If no, add plugin-side host check.


