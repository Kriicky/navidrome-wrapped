# Navidrome Plugin System — Research for `navidrome-wrapped`

Researched 2026-12-09 against **navidrome/navidrome master** (shallow clone, HEAD `2026-12-09`, latest release **v0.65.0** published 2026-11-29) and the official docs at navidrome.org. Every claim below is cited to a docs page or a source file.

Key timeline facts (from GitHub release notes + commit history):
- Plugin system landed **experimental in v0.57.0** (PR #3998, June 2025).
- **v0.60.0** (Feb 2026): "major rewrite of the experimental Plugin System" — multi-language PDKs (Go/Rust/Python/JS), JSONForms config UI.
- **v0.59.0** (Dec 2025): native scrobble/listen history (`scrobbles` table) — the docs explicitly say this data "will be used in future features such as statistics and analytics (**'Navidrome Wrapped' style reports**)".
- **v0.64.0** (Sep 2026): `scrobbleRetriever` host service added to PDK (PR #5795, Aug 2026); HTTP host allowlist now checks resolved IP, not just hostname.

---

## 1. Plugin architecture

### What a plugin is

A plugin is an **`.ndp` package** — a zip archive containing exactly two files (`plugins/package.go`):

| File | Purpose |
|---|---|
| `manifest.json` | metadata, permissions, config schema |
| `plugin.wasm` | the compiled WebAssembly module |

The **plugin ID is the filename** without `.ndp` (`plugins/package.go: pluginIDFromPath`). The manifest `name` is only the display name. This lets users install multiple instances by renaming files. The ID also names the plugin's data directories: `${DataFolder}/plugins/${pluginID}/…` (`plugins/host_kvstore.go:58`, `plugins/host_storage.go:21`).

Plugins run in a **WebAssembly sandbox** built on **Extism** (the cross-language plugin framework) with the **Wazero** runtime (in-process, `plugins/manager.go:15,27,165-179`). There is a compilation cache (`Plugins.CacheSize`, default 200MB).

> Source: `plugins/README.md` (whole file), `plugins/package.go`, `plugins/manager.go`, docs: https://www.navidrome.org/docs/usage/features/plugins/

### Manifest format

Official JSON Schema: `plugins/manifest-schema.json` (`$id: https://navidrome.org/schemas/Manifest.json`).

**Required fields:** `name`, `author`, `version`.
**Optional:** `description`, `website`, `config`, `permissions`.

```json
{
  "$schema": "https://raw.githubusercontent.com/navidrome/navidrome/refs/heads/master/plugins/manifest-schema.json",
  "name": "NaviBeat Mixes",
  "author": "Nenad Jokic",
  "version": "0.9.35",
  "description": "Listening-aware playlists…",
  "website": "https://navibeat.app",
  "permissions": {
    "scheduler":       { "reason": "Required to refresh your mixes on a daily schedule." },
    "subsonicapi":     { "reason": "Required to read your library and create the playlists." },
    "users":           { "reason": "Required to build mixes per user…" },
    "kvstore":         { "reason": "Required to remember when you listen to what…", "maxSize": "1MB" },
    "http":            { "reason": "Only used if Wrapped sharing is on…", "requiredHosts": ["navibeat.app"] },
    "scrobbleRetriever": { "reason": "Reads Navidrome's own play history…" }
  },
  "config": {
    "schema":    { "type": "object", "properties": { "…": {} } },
    "uiSchema":  { "type": "VerticalLayout", "elements": [ … ] }
  }
}
```

Notes verified in source:
- **No `id` and no `minNavidromeVersion` field in the schema.** Identity comes from the filename. (Community plugins sometimes add an `id` field — e.g. AudioMuse-AI — tolerated because `ParseManifest` uses plain `json.Unmarshal`, which ignores unknown keys; the schema's `additionalProperties: false` is not enforced at parse time, only cross-field rules are.)
- **Cross-field validation** (`plugins/manifest.go:55-83`): `subsonicapi` requires `users`; `scrobbleRetriever` requires `users`; `matcher` requires `library`; Scrobbler capability requires `users` permission; `scheduler` permission requires exporting `nd_scheduler_callback`; `taskqueue` permission requires exporting `nd_task_execute`.
- **Config** is a JSON Schema (draft-07) + optional JSONForms `uiSchema` rendered in the web UI (`plugins/README.md` "Config Definition"; Discord Rich Presence example manifest shows a full nested config + uiSchema).
- **Version compatibility** is handled by shipping different builds/build tags, not a manifest field (NaviBeat ships `navibeat-mixes.ndp` for ≥0.64 and `navibeat-mixes-navidrome-0.63.ndp` for 0.63.x — a server older than 0.64 refuses to load a plugin importing `scrobbleretriever_getscrobbles`).

### Languages / runtime

Any language with an **Extism PDK**: **Go** (TinyGo recommended), **Rust**, **Python** (experimental, `extism-py`), **JavaScript/TypeScript** (experimental, `extism-js`). Go and Rust have first-party **Navidrome PDKs** in-repo (`plugins/pdk/go/`, `plugins/pdk/rust/nd-pdk`) that generate type-safe capability + host-service wrappers. Other languages use XTP YAML schemas (`plugins/capabilities/*.yaml`) and raw `extism:host/user` imports.

Community plugin language mix (GitHub topic `navidrome-plugin`, ~30 repos): Go 22, Rust 5, Vue 1, JavaScript 1, Python 1.

### Build, install, enable, configure

**Build** (from `plugins/README.md` + `plugins/examples/Makefile`):

```bash
# Go — TinyGo preferred (smaller binaries; NaviBeat measured TinyGo 2.0 MB vs Go 4.2 MB)
tinygo build -o plugin.wasm -target wasip1 -buildmode=c-shared .
# plain Go also works (examples Makefile fallback):
GOOS=wasip1 GOARCH=wasm go build -buildmode=c-shared -o plugin.wasm .

# Rust
cargo build --release --target wasm32-wasip1

# Python
extism-py plugin/__init__.py -o plugin.wasm

# Package (zip, flat)
zip -j my-plugin.ndp manifest.json plugin.wasm
```

All Go PDK files carry `//go:build wasip1` — the build target is mandatory.

**Install:** copy `.ndp` into `<DataFolder>/plugins` (default) or `Plugins.Folder`; rescan via UI button or `navidrome plugin rescan`; or `AutoReload = true` watches the folder. Plugin state (enabled, config, users, libraries) persists in the DB (`model/plugin.go`; `plugins/manager_sync.go`).

**Enable/configure:** web UI (Settings → Plugins) or CLI (`navidrome plugin list|info|validate|enable|disable|edit|rescan`; `edit` flags: `--config`, `--users`, `--all-users`, `--libraries`, `--write-access`). Docs: https://www.navidrome.org/docs/usage/admin/cli/plugin/

**Server config** (`navidrome.toml` / env):

```toml
[Plugins]
Enabled = true            # ND_PLUGINS_ENABLED
Folder = "/path/plugins"  # ND_PLUGINS_FOLDER, default <DataFolder>/plugins
AutoReload = true         # ND_PLUGINS_AUTORELOAD (dev)
LogLevel = "debug"        # ND_PLUGINS_LOGLEVEL
CacheSize = "200MB"       # ND_PLUGINS_CACHESIZE
MaxTaskDuration = "1h"    # ND_PLUGINS_MAXTASKDURATION
```

Docs: https://www.navidrome.org/docs/usage/features/plugins/ and https://www.navidrome.org/docs/usage/configuration/options/

### Real example plugins (all in `navidrome/navidrome` `plugins/examples/`, all cited)

| Example | Language | Capabilities / host services | What it shows |
|---|---|---|---|
| `examples/minimal` | Go | MetadataAgent | Minimal structure: `metadata.Register(&p{})`, `func main(){}` |
| `examples/wikimedia` | Go | MetadataAgent + HTTP | Real-world agent with host allowlisting |
| `examples/webhook-rs` | Rust | Scrobbler + HTTP | `nd_pdk::register_scrobbler!`, `impl Scrobbler`, HTTP POST on scrobble |
| `examples/discord-rich-presence-rs` | Rust | Scrobbler, Scheduler, WebSocket, Cache, Artwork | Multi-capability plugin; full manifest with config schema + JSONForms uiSchema |
| `examples/nowplaying-py` | Python | Lifecycle, SchedulerCallback + Scheduler, SubsonicAPI | Raw `extism:host/user` imports from Python; polls `getNowPlaying` |
| `examples/crypto-ticker` | Go | Lifecycle, SchedulerCallback, WebSocketCallback | WebSocket + scheduler + config |
| `examples/library-inspector-rs` | Rust | Lifecycle, SchedulerCallback + Library, Scheduler | Periodic library stats |

Community plugins worth citing (GitHub topic `navidrome-plugin`):
- **Spindle** (xmorose/spindle, 112★) — Rust scrobbler plugin POSTing every play to a Fastify+SQLite backend with a Vue dashboard, incl. a Wrapped-style year in review. **The closest precedent to our feature.** Plugin manifest uses `http` + `users` permissions only; all UI/stats live outside the plugin.
- **NaviBeat Mixes** (nenadjokic/navibeat-mixes, 153★) — Go plugin using `scheduler`, `subsonicapi`, `users`, `kvstore`, `http`, `scrobbleRetriever`; builds Wrapped recaps and mixes from Navidrome's own play history; sharing goes to an external website (navibeat.app).
- **AudioMuse-AI** (NeptuneHub, 583★) — sonic-similarity + metadata agent; UI integrates into Navidrome's existing frontend via Subsonic API extensions.
- **navidrome-automatic-rating-plugin** (JLS1996) — **JavaScript** plugin built with `extism-js` (Node ≥22), using `Host.getFunctions()` to call host services; proves JS plugins can use Navidrome host functions.

---

## 2. Hooks / capabilities (full verified surface)

Capabilities are **detected by exported wasm functions** (`plugins/capabilities.go: detectCapabilities`). A plugin gets a capability if it exports ≥1 of that capability's functions.

### Capability exports (plugin → called by Navidrome)

| Capability | Exported function(s) | Source |
|---|---|---|
| **Scrobbler** (play events) | `nd_scrobbler_is_authorized`, `nd_scrobbler_now_playing`, `nd_scrobbler_scrobble`, `nd_scrobbler_playback_report` | `plugins/scrobbler_adapter.go:20-25` |
| **MetadataAgent** | `nd_get_artist_mbid`, `nd_get_artist_url`, `nd_get_artist_biography`, `nd_get_similar_artists`, `nd_get_artist_images`, `nd_get_artist_top_songs`, `nd_get_album_info`, `nd_get_album_images`, `nd_get_similar_songs_by_track`, `nd_get_similar_songs_by_album`, `nd_get_similar_songs_by_artist` | `plugins/metadata_agent.go:22-33` |
| **Lyrics** | `nd_lyrics_get_lyrics` | `plugins/lyrics_adapter.go:14` |
| **SonicSimilarity** | `nd_get_sonic_similar_tracks`, `nd_find_sonic_path` | `plugins/sonic_similarity_adapter.go:15-16` |
| **TaskWorker** | `nd_task_execute` | `plugins/host_taskqueue.go:48` |
| **Lifecycle** | `nd_on_init` (once after load) | `plugins/capability_lifecycle.go:13` |
| **SchedulerCallback** | `nd_scheduler_callback` | `plugins/host_scheduler.go:21` |
| **WebSocketCallback** | `nd_websocket_on_text_message`, `nd_websocket_on_binary_message`, `nd_websocket_on_error`, `nd_websocket_on_close` | `plugins/host_websocket.go:32-35` |

### Host services (plugin → calls into Navidrome; each needs a manifest permission)

| Service | Permission | Functions | Notes |
|---|---|---|---|
| **HTTP** (outbound only) | `http` (+`requiredHosts`) | `http_send`, `http_execute` (streaming) | Extism's built-in HTTP disabled; allowlist enforced on resolved IP (≥0.64); 10MB cap on `http_send`; 10s default timeout |
| **Scheduler** | `scheduler` | `scheduler_scheduleonetime`, `scheduler_schedulerecurring` (cron), `scheduler_cancelschedule` | Requires `nd_scheduler_callback` export |
| **Cache** | `cache` | `cache_set/get*` (string/int/float/bytes), `cache_has`, `cache_remove` | In-memory TTL, per-plugin namespace, cleared on restart |
| **KVStore** | `kvstore` (+`maxSize`, default 1MB) | `kvstore_set/setwithttl/get/getmany/has/list/delete/deletebyprefix/getstorageused` | **Persistent SQLite** at `${DataFolder}/plugins/${pluginID}/kvstore.db` (WAL mode, `host_kvstore.go:64-65`); keys ≤256 bytes UTF-8 |
| **Storage** | `storage` | `storage_getstoragepath`, `storage_open`, `storage_create` | Private RW dir at `${DataFolder}/plugins/${pluginID}/storage`, mounted at `/storage` in the sandbox; **no size limit**; plain WASI `os` file calls work inside the mount |
| **Streams** | (none extra) | `stream_read/write/copy/close/error` | Handles for large/endpointless byte flows; max 64 open per plugin; `stream_read` ≤1 MiB per call |
| **Task queue** | `taskqueue` (+`maxConcurrency`, `maxTaskDuration`) | `task_createqueue`, `task_enqueue`, `task_get`, `task_cancel`, `task_clearqueue` | SQLite-persisted tasks survive restarts; requires `nd_task_execute` export; payload ≤1MB |
| **WebSocket** (outbound) | `websocket` (+`requiredHosts`, mandatory) | `websocket_connect`, `websocket_sendtext`, `websocket_sendbinary`, `websocket_closeconnection` | Callbacks have 30s timeout each |
| **Library** | `library` (+`filesystem` bool) | `library_getlibrary`, `library_getalllibraries` | Metadata always; file reads at `/libraries/<id>` only with `filesystem: true` (read-only unless admin grants write) |
| **Matcher** | `matcher` (requires `library`) | `matcher_matchsongs` | Resolves external songs → library tracks (ID > MBID > ISRC > fuzzy title); user-scoped matches carry annotations (ratings, playCount) |
| **Artwork** | `artwork` | `artwork_getartisturl/getalbumurl/gettrackurl/getplaylisturl` | Public URLs for cover art |
| **SubsonicAPI** | `subsonicapi` (requires `users`) | `subsonicapi_call` (JSON), `subsonicapi_callraw` (binary) | **Internal call into Navidrome's Subsonic router, no network round-trip** (`host_subsonicapi.go:112-127`) |
| **Config** | none (always available) | `config_get`, `config_getint`, `config_keys` | Plus `pdk.GetConfig(key)` / `Config.get(key)` in PDKs |
| **Users** | `users` | `users_getusers`, `users_getadmins` | Returns only `userName`, `name`, `isAdmin` — passwords/emails never exposed. Admin must grant users/all-users before enabling |
| **ScrobbleRetriever** | `scrobbleRetriever` (requires `users`) | `scrobbleretriever_getfirsttimestamp`, `getlasttimestamp`, `getscrobbles`, `getscrobblecount` | **Reads Navidrome's native play history** (the `scrobbles` table); pages of ≤5000 items; each scrobble = `{id, mediaFileId, submissionTime}`; resolve IDs to metadata via Matcher |

### What a plugin CANNOT do (verified constraints)

- **No inbound HTTP routes / no UI pages.** Plugins cannot bind ports or register routes ("No Network Listeners", `plugins/README.md` Security section). There is no mechanism in `server/server.go` for plugin-mounted paths — only `WebUI` at `/app`, Native API at `/api`, Subsonic at `/rest`, plus fixed mounts. The UI has exactly one custom-route hook (`ui/src/routes.jsx` → `/personal`), hardcoded, not plugin-extensible.
- **No generic event bus.** The "Event Handlers" the docs mention = Scrobbler callbacks (playback events) + WebSocket callbacks. Internal events (`ScanStatus`, `RefreshResource`, `NowPlayingCount` — `server/events/events.go`) go to the UI's SSE broker, not to plugins.
- **No direct DB access.** Everything goes through host services (SubsonicAPI, ScrobbleRetriever, Matcher, Library).
- **30s timeout per plugin call** (`plugins/manager.go:32 defaultTimeout`), except task execution (up to `maxTaskDuration`, server-capped by `Plugins.MaxTaskDuration`).
- **Host allowlisting** for HTTP/WebSocket, enforced on resolved IP since 0.64.0 (docs: "Network Access to Local Services").

---

## 3. Scrobbling

### Built-in flow (source: `core/scrobbler/play_tracker.go`, `server/subsonic/media_annotation.go`)

1. Client calls **`/rest/scrobble`** (Subsonic). Params (verified in `media_annotation.go:173-203`): `id` (one or more, repeated), `time` (repeated, optional — original play time for offline plays), **`submission`** (bool, default `true`; `false` = now-playing mode), `position` (seconds, used when `submission=false`).
   - `submission=true` → `Submit()` → for each track: `incPlay()` (increments play_count + play_date on media_file, album, and each credited artist; **and records a row in `scrobbles` when `EnableScrobbleHistory` is true**), then `dispatchScrobble()` to every active scrobbler (built-in + plugin).
   - `submission=false` → `scrobblerNowPlaying()` → `ReportPlayback(state=playing, positionMs)`.
2. Clients may also call **`/rest/reportPlayback`** (`media_annotation.go:249-308`): params `mediaId`, `mediaType` ("song"), `positionMs`, `state` (`starting|playing|paused|stopped`), `playbackRate`, `ignoreScrobble` (bool). On `state=stopped`, the **scrobble rule lives here**: `threshold := min(trackDurationMs*50/100, 240_000)` — i.e. **played ≥50% of length OR 4 minutes, whichever comes first** (`play_tracker.go:377`). Exactly our rule.
3. **Now playing:** `getNowPlaying` Subsonic endpoint returns all users' active sessions (`album_lists.go:204-229`); sessions are TTL-cached (`remainingTTL` = time to track end + 5s; paused = 30 min). UI shows them via SSE `NowPlayingCount` events + `NowPlayingPanel.jsx`.
4. **Scrobble filter** (v0.64.0): per-user JSON rules (smart-playlist syntax) — filtered tracks still count locally (play counts + scrobble history stay complete) but are not sent to Last.fm/ListenBrainz/plugin scrobblers (`play_tracker.go:538-554`).
5. **Dispatch:** `dispatchScrobble` iterates *all* active scrobblers = builtin (lastfm, listenbrainz) + plugin scrobblers, each gated by `IsAuthorized` (server-side user assignment first, then plugin-side check). Failed scrobbles go through a **buffered scrobbler** with SQLite-persisted retry queue (`core/scrobbler/buffered_scrobbler.go`, `scrobble_buffer` table) and exponential backoff (5s→4min).

### How a plugin intercepts play events

A plugin implements the **Scrobbler capability** (all four functions required) and declares the `users` permission; an admin assigns users to the plugin. Then:
- `nd_scrobbler_now_playing` fires on starting/playing reports (gated by `player.ScrobbleEnabled`).
- `nd_scrobbler_scrobble` fires on every counted play (`{username, track: TrackInfo, timestamp}` — `capabilities/scrobbler.go:86-93`). TrackInfo carries id, title, album, artist, albumArtist, artists[] (refs with MBIDs), duration, track/disc numbers, MBZ IDs, and library path when filesystem access is granted.
- `nd_scrobbler_playback_report` fires on every playback state report (`{username, track, state, positionMs, playbackRate, playerId, playerName, timestamp}`) — **this is how a plugin gets duration-played and now-playing**: `positionMs` + `state` on `stopped` tells you exactly how much was played and whether it passed the 50%/4min threshold.
- Error protocol: return `scrobbler(not_authorized)` / `scrobbler(retry_later[:secs])` / `scrobbler(unrecoverable)`.

### Play history exposure

- **DB:** `scrobbles` table (migration `20251206013022_create_scrobbles_table.sql`, later `20260712211040_…` added `id INTEGER PRIMARY KEY` + index `(user_id, submission_time)`): `id`, `media_file_id` FK, `user_id` FK, `submission_time` (unix seconds). Model: `model/scrobble.go`.
- **Plugin access:** `scrobbleRetriever` host service (≥0.64): `getscrobbles(username, {fromTimestamp,toTimestamp,descending,maxItems≤5000,offset})` returns pages of `{id, mediaFileId, submissionTime}` + next-page options. NaviBeat uses exactly this for Wrapped/On-Repeat/time-of-day mixes.
- **annotation table** (play counts, not history): `annotation(ann_id PK, user_id, item_id, item_type, play_count, play_date, rating, rated_at, starred, starred_at, average_rating)` with `unique(user_id,item_id,item_type)` (migration `20200130083147_create_schema.go:52-77`; model `model/annotation.go`). `IncPlayCount` = `play_count+1, play_date=max(play_date,ts)` (`persistence/sql_annotations.go:172-173`). **Play history (per-play timestamps) only exists in `scrobbles`, from v0.59.0 onward.**
- **Native API:** `/api/scrobble` route exists (`server/nativeapi/native_api.go:80`) — the UI could list history, though no UI page renders it yet.

---

## 4. Existing integrations (Last.fm / ListenBrainz)

- Both are **built-in adapters** in `adapters/lastfm/` and `adapters/listenbrainz/`, each registering a metadata agent *and* a scrobbler via `scrobbler.Register(name, constructor)` (`adapters/lastfm/agent.go:462`, `adapters/listenbrainz/agent.go:235`).
- **Last.fm:** needs `LastFM.ApiKey` + `LastFM.Secret`; per-user OAuth link flow via `auth_router.go`; session key stored per user (`LastFMSessionKey` property). Docs: https://www.navidrome.org/docs/usage/integration/external-services/ (note: from Dec 1 2026, metadata needs Last.fm Pro; scrobbling stays free). Last.fm client skips tracks ≤30s by default.
- **ListenBrainz:** enabled by default for metadata; scrobbling needs per-user token (paste in Personal Settings); `ListenBrainz.BaseURL` configurable (self-hosted Maloja etc.).
- Both respect the per-user **Scrobble filter** and the per-player `ScrobbleEnabled` toggle (`model/player.go:23`).
- **Plugin scrobblers sit alongside these** — `playTracker.getActiveScrobblers()` merges builtin + plugin scrobblers and dispatches to all authorized ones (`core/scrobbler/play_tracker.go:252-259, 556-580`). So our plugin scrobbles *in addition to* Last.fm/ListenBrainz, with full track metadata in hand.

---

## 5. Serving a UI

**The constraint, precisely:** a plugin is wasm inside Wazero with (a) no listening sockets, (b) no route registration, (c) no access to Navidrome's embedded UI assets. It can only *call out* (HTTP/WS) and *call in* (host services). Navidrome's own React UI is served from embedded assets at `/app` (`server/server.go:63-64, 238-242`), and plugins cannot add pages to it.

**Verified workarounds (all used by real plugins):**

1. **External web app** (Spindle, NaviBeat, all "wrapped" community projects): plugin POSTs scrobbles to a separate backend+frontend (Docker service); the UI lives at its own URL. Spindle: "thin scrobble plugin → TS backend → Vue dashboard", reads `navidrome.db` read-only for metadata, proxies cover art/audio from Navidrome. NaviBeat: sharing generates links on navibeat.app.
2. **Plugin-generated content inside existing UI flows**: AudioMuse-AI replaces the Instant Mix button results via Subsonic API extensions — no new pages, data flows through endpoints clients already call. NaviBeat creates *playlists* through the Subsonic API so they appear in every client.
3. **Subsonic API as the data channel**: any UI (including a future standalone Wrapped app) can read play history via `scrobble`/`getNowPlaying`/`getAlbumList2 type=frequent` etc. A plugin with `subsonicapi` permission can call the whole API internally without network.
4. **Storage + Artwork host services** can produce files/URLs a plugin writes for external consumption (e.g. generated share cards), but nothing serves them as HTTP itself.

**Implication for us:** the Wrapped slide experience cannot be served *by* the plugin. Either (a) ship a small web app alongside (Spindle pattern), or (b) render slides client-side in a separate frontend that pulls data via Subsonic API / a backend that reads `navidrome.db`. The plugin's job is capture (scrobbles + playback reports) and aggregation.

---

## 6. Build tooling

- **No dedicated plugin build CLI** in Navidrome itself. The build is: compile wasm → `zip -j my-plugin.ndp manifest.json plugin.wasm`. The examples' `Makefile` automates per-language builds (`make minimal.ndp`, `make all`).
- **XTP CLI** (Extism's tool) scaffolds plugins from capability YAML schemas: `xtp plugin init --schema-file plugins/capabilities/scrobbler.yaml --template go --path ./my-plugin`, then `xtp plugin build`.
- **Extism CLI** can test a wasm without Navidrome: `extism call plugin.wasm nd_scrobbler_scrobble --wasi --input '{...}' --allow-host example.com`.
  - **JS path needs no Go at all**: `extism-js` (install script + Binaryen on PATH) compiles JS/TS → wasm. The JLS1996 plugin builds with Node ≥22 + `@extism/extism` npm package and `extism-js src/plugin.js -i src/plugin.d.ts -o dist/plugin.wasm`. But Navidrome's PDKs are Go/Rust only; JS plugins call host services via raw `Host.getFunctions()[name](offset)` (verified in JLS1996 `src/plugin.js`).
  - Rust needs rustup + `wasm32-wasip1` target.
- **Recommendation for us:** Go (or TinyGo) plugin for the server-side capture/scrobbler logic — best PDK support, matches all official examples — plus a Node/TS web app for the Wrapped UI. `zip` is needed for `.ndp` packaging (install via apt or use Node's archiver / `zip` npm package).

---

## Implications for our design

1. **Plugin = capture layer, not UI layer.** Implement the **Scrobbler capability** (`nd_scrobbler_scrobble`, `nd_scrobbler_now_playing`, `nd_scrobbler_playback_report`, `nd_scrobbler_is_authorized`) with `users` permission. Playback reports give us duration-played (`positionMs`) and the 50%/4min verdict (`state=stopped` + position ≥ `min(duration*50%, 240s)`), so we can record *whether it counted* exactly like Navidrome does. Now-playing comes free via `nd_scrobbler_now_playing`.
2. **Don't duplicate Navidrome's history — mirror it.** Navidrome ≥0.59 already records every play in `scrobbles` (per-user, timestamped) and counts play_count in `annotation`. Our plugin should (a) capture events *additionally* for stats/enrichment (e.g. hour-of-day, sessions, "counted" flag at the moment of play), and/or (b) use the **ScrobbleRetriever** host service (≥0.64) to read history back for Wrapped generation, like NaviBeat does. Backfill consideration: history starts at v0.59.0 upgrade; older tracks only have play counts.
3. **Storage:** KVStore (SQLite, default 1MB — raise `maxSize` for a play log) for indexed play records; Storage (unlimited, RW dir) for generated artifacts (share cards, JSON exports). Cache for hot aggregations. All per-plugin, surviving restarts.
4. **Wrapped UI must live outside the plugin.** Precedent (Spindle) = plugin POSTs to a small backend; frontend renders story slides. Alternative: a static JS app reading Navidrome's Subsonic API + our backend's aggregated stats. The plugin can also serve artwork URLs (Artwork host service) for slide covers.
5. **Stats views (top artists/albums/tracks by week/month/year/all-time):** computable from `scrobbles` (timestamps) + `annotation` (play counts) via SubsonicAPI internal calls (`subsonicapi_call`) or via ScrobbleRetriever pages; or precomputed in the plugin's KVStore on a scheduler cron (SchedulerCallback) and exported as JSON. The docs themselves promise "'Navidrome Wrapped' style reports" as a future native feature — our plugin delivers it now.
6. **New artists discovered:** derivable from play history (first-play timestamps per artist within the chosen range) — no extra hooks needed.
7. **Version targeting:** target Navidrome **≥0.64.0** (scrobbleRetriever + IP-aware allowlist) and note that pre-0.64 servers refuse to load a plugin importing `scrobbleretriever_*` — ship a fallback build or degrade gracefully (NaviBeat ships two .ndp files).
8. **Language choice:** Go for the plugin (best PDK, all examples), Node for the companion service.
9. **Permissions our manifest will need:** `users` (required by scrobbler), `http` (if POSTing to our own backend — list its host/IP or `*`), `kvstore` (+maxSize), possibly `scheduler` (nightly aggregation), `scrobbleRetriever` (read history), `artwork` (slide covers), `subsonicapi`+`users` (internal API reads).
10. **Install UX:** one `.ndp` (zip of manifest.json + plugin.wasm) dropped in `<DataFolder>/plugins`, enabled via UI/CLI, configured via JSONForms in the admin UI. Dev loop: `AutoReload = true` + scratch Navidrome (NaviBeat's dev tips: a discovered plugin starts `enabled=0` until permissions are approved).

---

## Source index

**Docs (navidrome.org):**
- Plugins: https://www.navidrome.org/docs/usage/features/plugins/
- Scrobbling: https://www.navidrome.org/docs/usage/features/scrobbling/
- External services (agents): https://www.navidrome.org/docs/usage/integration/external-services/
- Subsonic API: https://www.navidrome.org/docs/developers/subsonic-api/
- CLI plugin commands: https://www.navidrome.org/docs/usage/admin/cli/plugin/
- Configuration options: https://www.navidrome.org/docs/usage/configuration/options/

**Source (github.com/navidrome/navidrome, master @ 2026-12-09):**
- `plugins/README.md` — full plugin system reference
- `plugins/manifest-schema.json`, `plugins/manifest.go` — manifest format + validation
- `plugins/package.go` — .ndp = zip{manifest.json, plugin.wasm}; ID from filename
- `plugins/capabilities.go`, `plugins/scrobbler_adapter.go`, `plugins/metadata_agent.go`, `plugins/capabilities/*.go` — capability detection + export names
- `plugins/host_*.go`, `plugins/host/*.go` — host services (kvstore SQLite path, storage mount, subsonic internal call, users, scrobbleretriever pagination)
- `plugins/manager.go` — Extism/Wazero runtime, 30s call timeout, compilation cache
- `plugins/examples/` — minimal, wikimedia, webhook-rs, discord-rich-presence-rs, nowplaying-py, crypto-ticker, library-inspector-rs (+ `Makefile` build rules)
- `core/scrobbler/play_tracker.go` — play tracking, 50%/240s threshold (line 377), scrobble filter, dispatch to builtin+plugin scrobblers, `EnableScrobbleHistory` → `RecordScrobble`
- `core/scrobbler/interfaces.go`, `buffered_scrobbler.go` — Scrobbler interface, retry buffering
- `server/subsonic/media_annotation.go` — `/rest/scrobble` params (`id`, `time`, `submission`, `position`), `reportPlayback` params
- `server/subsonic/album_lists.go` — `getNowPlaying`
- `adapters/lastfm/`, `adapters/listenbrainz/` — builtin scrobbler+agent registration
- `model/scrobble.go`, `model/annotation.go`, `model/plugin.go`, `model/user.go`, `model/player.go`
- `db/migrations/20200130083147_create_schema.go` (annotation table), `20251206013022_create_scrobbles_table.sql`, `20260712211040_add_primary_key_and_update_index_for_scrobbles.sql`
- `server/server.go` — UI at `/app`, native API `/api`, Subsonic `/rest` (no plugin routes)
- `ui/src/routes.jsx`, `ui/src/plugin/PluginList.jsx` — UI structure (no plugin-contributed pages)

**Community plugins:**
- Spindle: https://github.com/xmorose/spindle (Rust scrobbler → Fastify+SQLite → Vue dashboard, Wrapped)
- NaviBeat Mixes: https://github.com/nenadjokic/navibeat-mixes (Go; scheduler/subsonicapi/users/kvstore/http/scrobbleRetriever; Wrapped recaps)
- AudioMuse-AI: https://github.com/NeptuneHub/AudioMuse-AI-NV-plugin
- navidrome-automatic-rating-plugin: https://github.com/JLS1996/navidrome-automatic-rating-plugin (JS via extism-js)
- Topic listing: https://github.com/topics/navidrome-plugin