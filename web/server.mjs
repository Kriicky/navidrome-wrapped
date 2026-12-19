// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * navidrome-wrapped — companion service (node:http, no framework)
 *
 * Endpoints:
 *   GET  /                  → dashboard HTML
 *   GET  /wrapped[/:user]   → Wrapped story slides HTML (bare /wrapped → sign-in overlay)
 *   GET  /api/health        → { ok, events, lastPush, users }
 *   GET  /api/stats/:user/:period → {wrapped: …} for a year/month/week/all (or {stats: …} for "all-time"), computed from the records
 *                           (events.jsonl is the single source of truth; a legacy pushed snapshot is served only for a period with no records)
 *   GET  /api/summary/:user/:period → the same report, any period incl. "all"
 *   GET  /api/highlights/:user/:period → dashboard card numbers computed server-side (session user only, ETag)
 *   GET  /api/periods/:user → years/months/weeks with records or snapshots (session user only, ETag)
 *   GET  /api/snapshots     → the periods the dashboard/story can load: one "wrapped" entry per year with plays (+ legacy pushed snapshots)
 *   POST /api/login        → {username,password} verified against Navidrome (Subsonic ping) → session cookie
 *   POST /api/logout       → destroy session
 *   GET  /api/session      → { user, loginRequired } for the current cookie
 *   POST /api/users-list    → full Navidrome user list (so 0-play users show)
 *   GET  /api/artist/:name?user=&period=  → artist detail (session user only)
 *   GET  /api/genre/:name?user=&period=   → genre detail: totals, top tracks/artists, monthly (session user only)
 *   GET  /api/album/:id?user=&period=     → album detail  (session user only)
 *   GET  /api/track/:id?user=&period=     → track detail  (session user only)
 *   GET  /api/artwork/:id   → cached ≤64px thumbnail, or an SVG placeholder (public, no tokens)
 *   POST /api/event         → ingest one PlayRecord (optional artworkThumb → DATA_DIR/artwork/)
 *   POST /api/artwork/wanted → ids the UI shows that still lack art (plugin resolves them); POST /api/artwork stores them
 *   POST /api/events        → batch ingest {events:[…≤MAX_BATCH_EVENTS]} → {accepted, duplicates, rejected}; idempotent, no artworkThumb
 *   POST /api/snapshot      → legacy: ingest a precomputed WrappedReport/StatsSummary (the plugin no longer pushes these)
 *
 * Static: everything under web/public/
 *
 * Run: node server.mjs
 * Env: PORT (default 8787), DATA_DIR (default ./data), HOST (default 127.0.0.1),
 *      TOKEN (shared bearer token for POST ingest endpoints; REQUIRED: the service refuses to start without it
 *             unless ALLOW_OPEN_INGEST=1, which is for local development only),
 *      REQUIRE_TOKEN=1 (accepted for compatibility; an empty TOKEN is now always fatal unless ALLOW_OPEN_INGEST=1),
 *      HOSTS (extra allowed Host hostnames, comma-separated; wrapped.local is always allowed.
 *             Entries may be "name" (any port) or "name:port"),
 *      MAX_USERS (100), MAX_SNAPSHOTS (200), MAX_EVENTS_PER_USER (50000; ≈0.7 KB of heap per record), MAX_BATCH_EVENTS (500),
 *      MAX_ARTWORK_FILES (5000; stored thumbnails, each <= 64 KiB),
 *      NAVIDROME_URL (default http://navidrome:4533; used only to verify logins via Subsonic ping),
 *      SESSION_SECRET (HMAC key for session cookies; random per start if unset),
 *      REQUIRE_LOGIN (default 1; 0 = personal stats are open again — NOT recommended),
 *      TRUST_PROXY=1 (use X-Forwarded-For / X-Forwarded-Proto for rate-limit IP and Secure cookie),
 *      PUBLIC_STATS (default 1; 0 = /api/users, /api/snapshots, /api/users/:u/periods and the detail in /api/health need a session),
 *      SESSION_TTL_HOURS (default 168), SUBSONIC_TOKEN_TTL_HOURS (default = session TTL; idle limit for preview/cover credentials),
 *      PREVIEW_MAX_CONCURRENT (6) / COVER_MAX_CONCURRENT (8): per-session in-flight caps, 0 = unlimited
 */
import { createServer, get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, linkSync } from "node:fs";
import { readFile, stat, writeFile, appendFile, mkdir, rename, link } from "node:fs/promises";
import { join, extname, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual, randomBytes, createHmac, createHash } from "node:crypto";
import { isIP } from "node:net";
import { gzip, deflate } from "node:zlib";
import { promisify } from "node:util";
import { buildCalendar, dayDetail, validDayKey } from "./calendar.mjs";
import { summarize as blendSummarize, computeBlend } from "./blend.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, "public");
const BIND_HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const TOKEN = process.env.TOKEN || "";
// Allowed Host *hostnames* (IP literals and localhost are always allowed). Always includes
// "wrapped.local", the Docker network alias the plugin posts to ("wrapped.local:8787");
// HOSTS adds more (entries may be "name" for any port, or "name:port").
const ALLOWED_HOSTS = ["wrapped.local", ...(process.env.HOSTS || "").split(",")]
  .map((h) => h.trim().toLowerCase()).filter(Boolean);
const ALLOW_OPEN_INGEST = ["1", "true", "yes"].includes((process.env.ALLOW_OPEN_INGEST || "").toLowerCase());
const IS_LOOPBACK = ["127.0.0.1", "::1", "localhost", "[::1]"].includes(BIND_HOST.toLowerCase()) || /^127\./.test(BIND_HOST);

// ── Authentication config ────────────────────────────────────────────────────
/** Positive integer from an env var; a missing/garbage/zero/negative value falls back (NaN would disable limits and expiry). */
function posInt(name, dflt) {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
const NAVIDROME_URL = (process.env.NAVIDROME_URL || "http://navidrome:4533").replace(/\/+$/, "");
const REQUIRE_LOGIN = !["0", "false", "no"].includes((process.env.REQUIRE_LOGIN || "1").toLowerCase());
const TRUST_PROXY = ["1", "true", "yes"].includes((process.env.TRUST_PROXY || "").toLowerCase());
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString("hex");
/** Positive number (decimals allowed) from an env var, else `dflt`. */
function posNum(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
/** Non-negative integer from an env var (0 is meaningful, e.g. "unlimited"), else `dflt`. */
function nonNegInt(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}
// SESSION_TTL_HOURS wins over the older SESSION_TTL_MS; default 7 days.
const SESSION_TTL_MS = Math.round(process.env.SESSION_TTL_HOURS
  ? posNum("SESSION_TTL_HOURS", 168) * 3600 * 1000
  : posInt("SESSION_TTL_MS", 7 * 24 * 3600 * 1000));
// Idle limit for the Subsonic credentials kept for previews/covers. Default = the session TTL, i.e. they live
// exactly as long as the session (a session is never idle longer than its own TTL).
const SUB_TTL_MS = Math.round(posNum("SUBSONIC_TOKEN_TTL_HOURS", SESSION_TTL_MS / 3600000) * 3600 * 1000);
// 0 = unlimited. Per signed-in session; each in-flight request is one Navidrome transcode / resize.
const PREVIEW_MAX_CONCURRENT = nonNegInt("PREVIEW_MAX_CONCURRENT", 6);
const COVER_MAX_CONCURRENT = nonNegInt("COVER_MAX_CONCURRENT", 8);
// 1 (default) = the overview endpoints are public, as always. 0 = they need a signed-in session.
const PUBLIC_STATS = !["0", "false", "no"].includes((process.env.PUBLIC_STATS || "1").toLowerCase());
// Wrapped soundtrack: short previews streamed from Navidrome with the signed-in user's own Subsonic token
// (md5(password+salt), the same pair Navidrome's web UI keeps). Held in memory with the session only.
const PREVIEWS = !["0", "false", "no"].includes((process.env.PREVIEWS || "1").toLowerCase());
const MAX_SESSIONS = 1000;
const MAX_SESSIONS_PER_USER = 20; // one valid account must not be able to evict everyone else's sessions
const LOGIN_MAX_FAILS = posInt("LOGIN_MAX_FAILS", 5);
const LOGIN_WINDOW_MS = posInt("LOGIN_WINDOW_MS", 15 * 60 * 1000);
const MAX_RATE_ENTRIES = 10000;
const COOKIE_NAME = "nw_session";

// N-1: ingest fails closed. Without TOKEN anyone who can reach the port could write play history, so the
// service refuses to start. ALLOW_OPEN_INGEST=1 is the explicit (development-only) opt-out.
if (!TOKEN) {
  if (!ALLOW_OPEN_INGEST) {
    console.error("[navidrome-wrapped] FATAL: TOKEN is not set. Set TOKEN to a long random secret and the same value as the plugin's serviceToken (e.g. `openssl rand -hex 24`). For local development only, ALLOW_OPEN_INGEST=1 starts without one.");
    process.exit(1);
  }
  console.error("*** WARNING: ALLOW_OPEN_INGEST=1 and TOKEN is empty — POST ingest endpoints are unauthenticated. Development only. ***");
}

if (!PUBLIC_STATS && !REQUIRE_LOGIN) {
  console.error("*** WARNING: PUBLIC_STATS=0 has no effect while REQUIRE_LOGIN=0 (there are no sessions to check) ***");
}
if (!REQUIRE_LOGIN) {
  console.error("*** WARNING: REQUIRE_LOGIN=0 — per-user stats and events are readable by anyone who can reach the port. ***");
}

/**
 * Find the first free port starting from `preferred` (inclusive).
 * Returns a Promise<number>.
 */
function findFreePort(preferred) {
  return new Promise((resolve) => {
    const tryPort = (port) => {
      const s = createServer();
      s.once("error", () => {
        s.close();
        if (port === preferred) {
          console.error(`*** WARNING: port ${preferred} taken, trying the next free port — update the plugin serviceUrl config to match ***`);
        }
        tryPort(port + 1);
      });
      s.once("listening", () => s.close(() => resolve(port)));
      s.listen(port, BIND_HOST);
    };
    tryPort(preferred);
  });
}

// ── In-memory store ──────────────────────────────────────────────────────────
// In production, events/snapshots persist to disk (JSONL). For this throwaway
// service we keep everything in memory and optionally flush to disk.

/** @type {Map<string, any[]>} user → PlayRecord[] */
const events = new Map();
/** Bumped on every change to records or snapshots: keys the per-user aggregate cache and the ETags of derived responses. */
let dataVersion = 0;
const BOOT_ID = randomBytes(4).toString("hex"); // versions restart at 0 on boot, so ETags carry the boot too
const aggCache = new Map(); // "kind\0user\0period" → JSON string for the current dataVersion
const touchData = () => { dataVersion++; aggCache.clear(); };
/**
 * Snapshot envelopes, keyed by user\0period\0kind. NUL cannot be confused with
 * any component content in practice, and lookups always use the envelope's own
 * user/period/kind fields rather than splitting the key.
 * @type {Map<string, any>}
 */
const snapshots = new Map();
const SEP = "\x00";
const snapKey = (user, period, kind) => [user, period, kind].join(SEP);
/** Human-readable key exposed over the API (display only — never parsed). */
const displayKey = (snap) => `${snap.user}:${snap.period}:${snap.kind}`;

const MAX_BODY_BYTES = posInt("MAX_BODY_BYTES", 1024 * 1024);
// ~0.7 KB of V8 heap per record (object + strings + dedupe index entry, measured on a realistic
// 15-field record, ~450 B as JSON), so the default costs ≈35 MB per user at the cap. It also
// matches what the plugin can ever hold: its 16 MB KVStore fits roughly 35-40k records.
const MAX_EVENTS_PER_USER = posInt("MAX_EVENTS_PER_USER", 50000);
// Batch ingest cap: 500 × ~0.5 KB ≈ 250 KB typical, far under MAX_BODY_BYTES (1 MiB); the body limit
// still applies on top, so a batch of unusually long strings is rejected with 413 rather than truncated.
const MAX_BATCH_EVENTS = posInt("MAX_BATCH_EVENTS", 500);

const MAX_USERS = posInt("MAX_USERS", 100);
const MAX_SNAPSHOTS = posInt("MAX_SNAPSHOTS", 200);

const EVENT_FIELDS = ["username", "trackId", "title", "album", "artist", "artists", "genre",
  "durationSec", "playedMs", "counted", "playedAt", "playerName", "source",
  "albumId", "albumTrackCount", "albumYear"];
const MAX_STR = 512;
const MAX_ARTISTS = 32;

/** N-5/P-9: keep only known fields with sane types/sizes. Returns null if invalid. */
const wf = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);
/** Truncate to MAX_STR code units without leaving a lone surrogate (encodeURIComponent throws on one). */
const clip = (s) => wf(String(s).slice(0, MAX_STR));

function sanitizeEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.username !== "string" || !raw.username || raw.username.length > 256) return null;
  raw = { ...raw, username: wf(raw.username) };
  if (raw.trackId === undefined || raw.trackId === null || raw.trackId === "" || raw.trackId === false) return null;
  const out = {};
  for (const k of EVENT_FIELDS) {
    const v = raw[k];
    if (v === undefined) continue;
    if (k === "artists") {
      if (!Array.isArray(v)) continue;
      out.artists = v.slice(0, MAX_ARTISTS).filter((a) => a && typeof a === "object").map((a) => ({
        ...(a.id != null ? { id: clip(a.id) } : {}),
        name: clip(a.name ?? ""),
        mbid: a.mbid == null ? null : clip(a.mbid),
      }));
    } else if (typeof v === "string") out[k] = clip(v);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
    else if (v === null) out[k] = null;
    // other types (objects/arrays) for scalar fields are dropped
  }
  if (typeof out.trackId === "number") out.trackId = String(out.trackId);
  if (typeof out.trackId !== "string" || !out.trackId) return null; // object/array/boolean ids are not ids
  return out;
}

const dedupeKey = (r) => typeof r.playedAt === "number"
  ? `${r.username}|${r.trackId}|${Math.floor(r.playedAt / 60)}` : null;

/** Per-user dedupe index: dedupeKey → the stored record object (same objects as in `events`). @type {Map<string, Map<string, any>>} */
const eventIndex = new Map();
/** Users whose list may be out of playedAt order (a backdated record was appended). */
const unsortedUsers = new Set();

const playedAtOf = (r) => (typeof r.playedAt === "number" ? r.playedAt : Infinity); // no timestamp = treat as newest

/** Restore playedAt order (stable) and prune oldest-first down to MAX_EVENTS_PER_USER. */
function settleUser(username) {
  const list = events.get(username);
  if (!list) return;
  touchData();
  if (unsortedUsers.delete(username)) list.sort((a, b) => playedAtOf(a) - playedAtOf(b));
  if (list.length > MAX_EVENTS_PER_USER) {
    const idx = eventIndex.get(username);
    for (const r of list.splice(0, list.length - MAX_EVENTS_PER_USER)) {
      const k = dedupeKey(r);
      if (k && idx.get(k) === r) idx.delete(k);
    }
  }
}

/**
 * Add an event. Returns "added" | "replaced" | "ignored" | "full".
 * Dedupes per (user, track, minute bucket): the live path and the plugin's scrobble/report pair
 * stamp the same play a few seconds apart, so the bucket (not the exact second) is the identity.
 * A source:"report" record wins over a scrobble; "replaced" updates the stored object in place.
 * The list is kept in playedAt order and pruned oldest-first, so backfilled old plays pushed after
 * newer live ones are the first to go when the cap is hit. `defer` skips the sort/prune (bulk loads
 * call settleUser once at the end).
 */
function addEvent(username, rec, defer = false) {
  let list = events.get(username);
  if (!list) {
    if (events.size >= MAX_USERS) return "full";
    list = [];
    events.set(username, list);
    eventIndex.set(username, new Map());
  }
  const idx = eventIndex.get(username);
  const key = dedupeKey(rec);
  if (key) {
    const old = idx.get(key);
    if (old) {
      if (old.source === "report" && rec.source !== "report") return "ignored";
      if (playedAtOf(old) !== playedAtOf(rec)) unsortedUsers.add(username); // same minute, but keep the order honest
      for (const k of Object.keys(old)) delete old[k];
      Object.assign(old, rec);
      touchData();
      if (!defer) settleUser(username);
      return "replaced";
    }
  }
  if (list.length && playedAtOf(rec) < playedAtOf(list[list.length - 1])) unsortedUsers.add(username);
  list.push(rec);
  touchData();
  if (key) idx.set(key, rec);
  if (!defer) settleUser(username);
  return "added";
}

/**
 * Batch add (one settle per user). Existing (user, track, minute) keys are duplicates and are
 * never replaced (except a "report" over a non-report record), so re-sending a batch is a no-op and a
 * backfilled copy can't clobber a richer live record.
 * Returns the records that were newly stored plus counts.
 */
function addEventBatch(recs) {
  const stored = [];
  let duplicates = 0, rejected = 0;
  const touched = new Set();
  for (const rec of recs) {
    const idx = eventIndex.get(rec.username);
    const key = dedupeKey(rec);
    // A report (it knows playedMs) upgrades a stored scrobble of the same minute, like POST /api/event does: the plugin
    // outbox may replay a report after the scrobble half of the same play already got through.
    const have = key && idx ? idx.get(key) : null;
    if (have && !(rec.source === "report" && have.source !== "report")) { duplicates++; continue; }
    const r = addEvent(rec.username, rec, true);
    if (r === "full") { rejected++; continue; }
    stored.push(rec);
    touched.add(rec.username);
  }
  for (const u of touched) settleUser(u);
  return { stored, duplicates, rejected };
}
/** Authoritative list of users known to Navidrome (pushed by the plugin). @type {Map<string, any>} */
const knownUsers = new Map();
let lastPush = null;
let eventCount = 0;

const USERS_FILE = () => join(DATA_DIR, "users.json");

/** Validate one user entry the same way the live endpoint does. Returns info or null. */
function sanitizeUser(u) {
  const username = typeof u === "string" ? u : u?.username;
  if (typeof username !== "string" || !username) return null;
  // Whitelist: only these fields are kept (memory, users.json and /api/users never carry anything else).
  const info = { username: clip(username).slice(0, 256) };
  if (u && typeof u === "object") {
    if (typeof u.name === "string" && u.name) info.name = clip(u.name);
    if (typeof u.isAdmin === "boolean") info.isAdmin = u.isAdmin;
  }
  return info.username ? info : null;
}

/** Atomic write: temp file then rename over users.json. Best effort (logs on failure). */
function saveKnownUsers() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = USERS_FILE() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ users: [...knownUsers.values()] }, null, 2) + "\n", { mode: 0o644 });
    renameSync(tmp, USERS_FILE());
  } catch (e) {
    console.error("[navidrome-wrapped] WARNING: could not persist users.json:", e.message);
  }
}

function loadKnownUsers() {
  let raw;
  try { raw = readFileSync(USERS_FILE(), "utf8"); }
  catch (e) {
    if (e.code !== "ENOENT") console.error("[navidrome-wrapped] WARNING: cannot read users.json, starting empty:", e.message);
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.users;
    if (!Array.isArray(list)) throw new Error("expected {users:[…]}");
    for (const u of list) {
      const info = sanitizeUser(u);
      if (!info || knownUsers.has(info.username)) continue;
      if (knownUsers.size >= MAX_USERS) break;
      knownUsers.set(info.username, info);
    }
  } catch (e) {
    knownUsers.clear();
    console.error("[navidrome-wrapped] WARNING: users.json is corrupt, starting with an empty user list:", e.message);
  }
}

// ── Snapshot persistence ─────────────────────────────────────────────────────
// One snapshots.json (ordered array, oldest first, so MAX_SNAPSHOTS eviction order survives a
// restart). A single file keeps the write atomic across all snapshots; the set is capped at
// MAX_SNAPSHOTS and pushed once a night, so rewriting it (debounced) is cheap.
const SNAPSHOTS_FILE = () => join(DATA_DIR, "snapshots.json");
const SNAPSHOT_SAVE_DELAY_MS = 500;
let snapshotsTimer = null;

/** Validate one envelope exactly as POST /api/snapshot does. Returns the clean envelope, "need" or "json". */
function sanitizeSnapshot(raw) {
  const snap = raw && typeof raw === "object" && !Array.isArray(raw)
    ? { user: raw.user, period: raw.period, kind: raw.kind, generatedAt: raw.generatedAt, json: raw.json }
    : null;
  if (!snap || typeof snap.user !== "string" || typeof snap.period !== "string" ||
      typeof snap.kind !== "string" || !snap.user || !snap.period || !snap.kind) return "need";
  if (snap.json !== undefined && (snap.json === null || typeof snap.json !== "object" || Array.isArray(snap.json))) return "json";
  if (typeof snap.generatedAt !== "string" && typeof snap.generatedAt !== "number") delete snap.generatedAt;
  return snap;
}

/** Atomic write (temp + rename), best effort. Synchronous: only called from the debounce timer / shutdown. */
function saveSnapshots() {
  if (snapshotsTimer) { clearTimeout(snapshotsTimer); snapshotsTimer = null; }
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = SNAPSHOTS_FILE() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ snapshots: [...snapshots.values()] }) + "\n", { mode: 0o644 });
    renameSync(tmp, SNAPSHOTS_FILE());
  } catch (e) {
    console.error("[navidrome-wrapped] WARNING: could not persist snapshots.json:", e.message);
  }
}

/** Coalesce bursts of pushes into one write shortly after the last one. */
function scheduleSnapshotsSave() {
  if (snapshotsTimer) clearTimeout(snapshotsTimer);
  snapshotsTimer = setTimeout(saveSnapshots, SNAPSHOT_SAVE_DELAY_MS);
}

function loadSnapshots() {
  let raw;
  try { raw = readFileSync(SNAPSHOTS_FILE(), "utf8"); }
  catch (e) {
    if (e.code !== "ENOENT") console.error("[navidrome-wrapped] WARNING: cannot read snapshots.json, starting empty:", e.message);
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.snapshots;
    if (!Array.isArray(list)) throw new Error("expected {snapshots:[…]}");
    let dropped = 0;
    for (const item of list) {
      const snap = sanitizeSnapshot(item);
      if (typeof snap === "string" || JSON.stringify(snap).length > MAX_BODY_BYTES) { dropped++; continue; }
      const sk = snapKey(snap.user, snap.period, snap.kind);
      snapshots.delete(sk); // duplicate: later entry wins and counts as newer
      snapshots.set(sk, snap);
    }
    // Same eviction rule as the live endpoint: keep the newest MAX_SNAPSHOTS.
    while (snapshots.size > MAX_SNAPSHOTS) { snapshots.delete(snapshots.keys().next().value); dropped++; }
    if (dropped) console.error(`[navidrome-wrapped] WARNING: snapshots.json: dropped ${dropped} invalid/oversized/excess snapshot(s)`);
  } catch (e) {
    snapshots.clear();
    console.error("[navidrome-wrapped] WARNING: snapshots.json is corrupt, starting with no snapshots:", e.message);
  }
}

/** Flush pending snapshot writes, then exit (graceful stop under docker). */
function shutdown() {
  if (snapshotsTimer) saveSnapshots();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

/** Listening ms of one play: counted only; playedMs if present, else full durationSec. */
function listenedMs(r) {
  if (r.counted === false) return 0;
  if (typeof r.playedMs === "number" && r.playedMs >= 0) return r.playedMs;
  return typeof r.durationSec === "number" && r.durationSec > 0 ? r.durationSec * 1000 : 0;
}


// ── Period filter + detail aggregation (computed on demand from records) ──────

/**
 * [startSec, endSec) in UTC unix seconds for "2026", "2026-12" or "2026-W49"; null if the
 * string is not a valid period. "all" is handled by the caller.
 */
// Periods follow the listener's calendar: local time of the process TZ (e.g. TZ=America/New_York; UTC if unset).
// Boundaries are local midnights, so a DST week or month is simply an hour shorter or longer.
const localMidnight = (y, mo, d) => new Date(y, mo, d).getTime() / 1000;
/** Local calendar day "YYYY-MM-DD" of a unix-seconds timestamp. */
function localDayKey(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function periodRange(period) {
  let m;
  if ((m = /^(\d{4})$/.exec(period))) {
    return [localMidnight(+m[1], 0, 1), localMidnight(+m[1] + 1, 0, 1)];
  }
  if ((m = /^(\d{4})-(\d{2})$/.exec(period))) {
    const mo = +m[2];
    if (mo < 1 || mo > 12) return null;
    return [localMidnight(+m[1], mo - 1, 1), localMidnight(+m[1], mo, 1)];
  }
  if ((m = /^(\d{4})-W(\d{2})$/.exec(period))) {
    const w = +m[2];
    if (w < 1 || w > 53) return null;
    // ISO 8601: week 1 contains Jan 4; weeks start on Monday. Calendar maths in UTC, boundaries at local midnight.
    const jan4 = Date.UTC(+m[1], 0, 4);
    const dow = new Date(jan4).getUTCDay() || 7;
    const mon = new Date(jan4 - (dow - 1) * 86400000 + (w - 1) * 7 * 86400000);
    const [y, mo, d] = [mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate()];
    return [localMidnight(y, mo, d), localMidnight(y, mo, d + 7)];
  }
  return null;
}

/** Records within the period ("all" | "2026" | "2026-12" | "2026-W49"), or null if the period is invalid. */
function filterByPeriod(records, period) {
  if (period === "all") return records;
  const range = periodRange(period);
  if (!range) return null;
  return records.filter((r) => typeof r.playedAt === "number" && r.playedAt >= range[0] && r.playedAt < range[1]);
}

const MAX_DETAIL_TRACKS = 50;
const MAX_DETAIL_ALBUMS = 20;
const MAX_DETAIL_MONTHS = 12;
const toMin = (ms) => Math.round(ms / 600) / 100;
const isPlay = (r) => r.counted !== false;
const byMinutesThenPlays = (a, b) => b.ms - a.ms || b.plays - a.plays;

/** Resolve user + period for a detail route and enforce the session gate. Returns {user, recs} or null (already responded). */
function detailScope(req, res, url) {
  const period = url.searchParams.get("period") || "all";
  if (period !== "all" && !periodRange(period)) { badRequest(res, "Bad period (all | YYYY | YYYY-MM | YYYY-Www)"); return null; }
  const user = url.searchParams.get("user") || (REQUIRE_LOGIN ? sessionUser(req) : null);
  if (!user) { badRequest(res, "Need ?user="); return null; }
  if (!requireSessionFor(req, res, user)) return null;
  res.setHeader("Cache-Control", "no-store");
  return { user, all: filterByPeriod(events.get(user) || [], period) };
}

/** First/last playedAt (epoch seconds) of counted plays, or nulls. Same rule as trackDetail. */
function playSpan(recs) {
  let first = null, last = null;
  for (const r of recs) {
    if (typeof r.playedAt !== "number") continue;
    if (first === null || r.playedAt < first) first = r.playedAt;
    if (last === null || r.playedAt > last) last = r.playedAt;
  }
  return { firstPlay: first, lastPlay: last };
}

// ── On-demand period report (mirrors plugin/internal/stats Aggregate) ─────────

const REPORT_TOP_N = 10;
const NEW_ARTIST_BASELINE_DAYS = 3, NEW_ARTIST_BASELINE_MIN_DAYS = 30, NEW_ARTIST_BASELINE_MIN_ARTISTS = 10;
/** Sort {name|title, plays} entries by plays desc, then `tie` asc (same order as the plugin's top lists). */
function topBy(map, tie, n = REPORT_TOP_N) {
  return [...map.values()].sort((a, b) => b.plays - a.plays || (a[tie] < b[tie] ? -1 : a[tie] > b[tie] ? 1 : 0)).slice(0, n);
}

/** Genre names of a record: a string or array, split on ";" and "|" (not "," or "/": "R&B/Soul" is one genre), whitespace-collapsed, empties dropped. */
const splitGenres = (g) => !g ? [] : (Array.isArray(g) ? g : [g]).flatMap((x) => (typeof x === "string" ? x.split(/[;|]/) : []))
  .map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
/** lower-case genre → its most frequent spelling among `plays` (ties: first seen), so "Hip-Hop" and "hip-hop" are one genre. */
function genreCanon(plays) {
  const raw = new Map(); // raw tag string → plays: split each distinct string once, not each play
  for (const r of plays) if (typeof r.genre === "string" && r.genre) raw.set(r.genre, (raw.get(r.genre) || 0) + 1);
  const seen = new Map();
  for (const [str, n] of raw) for (const g of splitGenres(str)) {
    const k = g.toLowerCase();
    const m = seen.get(k) || seen.set(k, new Map()).get(k);
    m.set(g, (m.get(g) || 0) + n);
  }
  const out = new Map();
  for (const [k, m] of seen) { let best = "", n = 0; for (const [g, c] of m) if (c > n) { best = g; n = c; } out.set(k, best); }
  return out;
}
/** Grouping keys of a record's genres under `canon` (one entry per distinct genre, even if the record repeats it). */
const NO_KEYS = [];
function genreKeysFor(canon) {
  const memo = new Map();
  return (r) => {
    const g = r.genre;
    if (!g) return NO_KEYS;
    let keys = memo.get(g);
    if (!keys) memo.set(g, keys = [...new Set(splitGenres(g).map((x) => x.toLowerCase()))].map((k) => ({ key: k, name: canon.get(k) })));
    return keys;
  };
}

// ── Artist names: one canonical artist per spelling / credit ─────────────────
// Rules (README "Artist names"):
//  1. Grouping key = fold(name): NFKC, lower-case, apostrophes/quotes dropped, every other run of non-letters/digits
//     (spaces, dashes of any kind, dots, slashes, ...) collapsed to one space. "LIL UZI VERT", "Lil  Uzi Vert" and
//     "Jay-Z"/"JAY Z" are one artist. Names that fold to nothing ("!!!") keep their trimmed lower-case text.
//  2. Display name = the most frequent original spelling of that key in the user's whole record list (ties: mixed
//     case over all-lower over ALL CAPS, then first seen). Same name for every period.
//  3. Joint credits: a record whose artists[] has more than one entry credits each entry. Otherwise the raw `artist`
//     string is split on ", ", " & ", " x ", " feat. ", " ft. ", " featuring ", " with " (and "(feat. ", "[ft. ").
//     Every credited artist gets the play (a play by "A, B" counts for A and for B; a repeated name counts once).
//  4. Kept whole (not split): the full string is an artists[] name in any of the user's records, OR it appears as the
//     raw artist in >= ARTIST_WHOLE_MIN records (default 3; case-insensitively) -- AND in both cases none of its split
//     parts is an artist on its own elsewhere (a solo raw string or an artists[] name). So "Tyler, The Creator",
//     "Earth, Wind & Fire", "Simon & Garfunkel" stay whole, while "Playboi Carti, Lil Uzi Vert" splits even if a
//     scrobble's artists[] carried it as one entry, because "Playboi Carti" is a solo artist too. Credits with
//     "feat./ft./featuring" are never kept whole.
// The map is built once per user per dataVersion (touchData invalidates it) and every lookup after that is O(1).
const ARTIST_WHOLE_MIN = Math.max(1, Number(process.env.ARTIST_WHOLE_MIN) || 3);
const foldArtist = (s) => {
  const f = String(s).normalize("NFKC").toLowerCase().replace(/['‘’‛′`´]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return f || String(s).trim().toLowerCase();
};
const CREDIT_SPLIT = /\s*[(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+|,\s+|\s+&\s+|\s+x\s+|\s+(?:feat\.?|ft\.?|featuring|with)\s+/i;
// A closing ")" / "]" left over from "(feat. X)" is dropped only when the part has no opener of its own ("[Unknown Artist]" stays).
const FEAT_RE = /(?:^|[\s(\[])(?:feat\.?|ft\.?|featuring)\s/i; // "feat." credits always split: no allowlist
const unclose = (x) => (/\)\s*$/.test(x) && !x.includes("(") ? x.replace(/\)\s*$/, "") : /\]\s*$/.test(x) && !x.includes("[") ? x.replace(/\]\s*$/, "") : x).trim();
const splitCredit = (raw) => raw.split(CREDIT_SPLIT).map(unclose).filter((x) => x && !/^[^\p{L}\p{N}]+$/u.test(x));
const caseRank = (s) => (s === s.toUpperCase() && s !== s.toLowerCase() ? 0 : s === s.toLowerCase() && s !== s.toUpperCase() ? 1 : 2);
const NO_CREDITS = [];
function buildArtistCanon(recs) {
  const known = new Set(), standalone = new Set(), wholeCount = new Map();
  for (const r of recs) {
    if (Array.isArray(r.artists)) for (const a of r.artists) if (a && typeof a.name === "string" && a.name.trim()) { const f = foldArtist(a.name); known.add(f); standalone.add(f); }
    if (typeof r.artist === "string" && r.artist.trim()) {
      const f = foldArtist(r.artist);
      wholeCount.set(f, (wholeCount.get(f) || 0) + 1);
      if (splitCredit(r.artist).length <= 1) standalone.add(f);
    }
  }
  const rawParts = new Map(); // raw artist string → spellings credited
  const partsOfRaw = (raw) => {
    let p = rawParts.get(raw);
    if (p) return p;
    p = splitCredit(raw);
    if (p.length > 1 && !FEAT_RE.test(raw)) {
      const f = foldArtist(raw);
      if ((known.has(f) || (wholeCount.get(f) || 0) >= ARTIST_WHOLE_MIN) && !p.some((x) => standalone.has(foldArtist(x)))) p = [raw.trim()];
    } else if (p.length === 0) p = raw.trim() ? [raw.trim()] : [];
    rawParts.set(raw, p);
    return p;
  };
  const multiParts = new Map(); // "name\0name" of an artists[] list → spellings
  const partsOf = (r) => {
    const a = r.artists;
    if (Array.isArray(a) && a.length > 1) {
      const names = a.map((x) => (x && typeof x.name === "string" ? x.name.trim() : "")).filter(Boolean);
      if (new Set(names.map(foldArtist)).size > 1) {
        const mk = names.join("\0");
        let p = multiParts.get(mk);
        if (!p) multiParts.set(mk, (p = names));
        return p;
      }
    }
    return typeof r.artist === "string" && r.artist.trim() ? partsOfRaw(r.artist) : NO_CREDITS;
  };
  const spell = new Map(); // key → Map(spelling → records)
  for (const r of recs) {
    const seen = new Set();
    for (const name of partsOf(r)) {
      const k = foldArtist(name);
      if (seen.has(k)) continue;
      seen.add(k);
      const m = spell.get(k) || spell.set(k, new Map()).get(k);
      m.set(name, (m.get(name) || 0) + 1);
    }
  }
  const display = new Map();
  for (const [k, m] of spell) {
    let best = null, n = 0;
    for (const [name, c] of m) if (best === null || c > n || (c === n && caseRank(name) > caseRank(best))) { best = name; n = c; }
    display.set(k, best);
  }
  const memo = new Map();
  /** [{key, name}] credited for a record (shared array: do not mutate); [] when it has no artist. */
  const credits = (r) => {
    const parts = partsOf(r);
    if (parts.length === 0) return NO_CREDITS;
    const mk = parts.length === 1 ? parts[0] : parts.join("\0");
    let c = memo.get(mk);
    if (!c) {
      const seen = new Set();
      c = [];
      for (const name of parts) { const k = foldArtist(name); if (!seen.has(k)) { seen.add(k); c.push({ key: k, name: display.get(k) ?? name }); } }
      memo.set(mk, c);
    }
    return c;
  };
  credits.display = display;
  return credits;
}
const artistCanonMemo = new Map(); // user → { v: dataVersion, credits }
/** artistCredits(r) for `user`: [{key, name}] with canonical names; rebuilt when the records change. */
function artistCreditsFor(user) {
  let m = artistCanonMemo.get(user);
  if (!m || m.v !== dataVersion) {
    if (artistCanonMemo.size > 200) artistCanonMemo.clear();
    artistCanonMemo.set(user, (m = { v: dataVersion, credits: buildArtistCanon(events.get(user) || []) }));
  }
  return m.credits;
}

/**
 * WrappedReport-shaped summary for `period`, computed from the user's stored records with the same rules
 * as the plugin: only counted plays; minutes from listenedMs (round-half-up per play for the monthly
 * timeline); streaks in local calendar days; new artists from ALL records (counted or not). Returns null for
 * an invalid period. `all` is the user's whole record list, so the report can also say how far back it reaches.
 */
function computeReport(user, period, all) {
  const inPeriod = filterByPeriod(all, period);
  if (!inPeriod) return null;
  const plays = inPeriod.filter((r) => isPlay(r) && typeof r.playedAt === "number");
  const rep = {
    user, period, generatedAt: Math.floor(Date.now() / 1000), computed: true,
    totalPlays: plays.length, totalMinutes: 0, totalListeningMs: 0, genrePlays: 0,
    topTracks: [], topArtists: [], topAlbums: [], topGenres: [],
    hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0),
    busiestDay: -1, busiestHour: -1, newArtists: [],
    longestStreakDays: 0, currentStreakDays: 0, minutesByMonth: new Array(12).fill(0),
  };
  const span = playSpan(all);
  rep.recordCount = all.length;
  rep.firstRecordAt = span.firstPlay;
  rep.lastRecordAt = span.lastPlay;
  rep.recordsCapped = all.length >= MAX_EVENTS_PER_USER; // older history was pruned: "all" is "all we still hold"
  if (plays.length === 0) return rep;

  const tracks = new Map(), artists = new Map(), albums = new Map(), genres = new Map(), days = new Set();
  const genreKeys = genreKeysFor(genreCanon(plays));
  const credits = artistCreditsFor(user);
  // genrePlays: plays that carry a genre tag: most libraries tag only some tracks, the UI says so
  let totalMs = 0, first = plays[0];
  for (const r of plays) {
    const ms = listenedMs(r);
    totalMs += ms;
    const d = new Date(r.playedAt * 1000);
    // Local time (process TZ, e.g. TZ=America/New_York): "when do I listen" means the listener's clock, not UTC.
    rep.hourHistogram[d.getHours()]++;
    rep.weekdayHistogram[d.getDay()]++;
    rep.minutesByMonth[d.getMonth()] += Math.floor((ms + 30000) / 60000);
    days.add(Date.parse(localDayKey(r.playedAt)) / 86400000); // local calendar day as a day number (streak maths)
    if (r.playedAt < first.playedAt) first = r;
    const t = tracks.get(r.trackId) || tracks.set(r.trackId, { trackId: r.trackId, title: r.title ?? "", album: r.album ?? "", artist: r.artist ?? "", plays: 0 }).get(r.trackId);
    t.plays++;
    for (const c of credits(r)) (artists.get(c.key) || artists.set(c.key, { name: c.name, plays: 0 }).get(c.key)).plays++;
    if (r.album) {
      const k = r.album + "\0" + (r.artist ?? "");
      (albums.get(k) || albums.set(k, { name: r.album, artist: r.artist ?? "", plays: 0 }).get(k)).plays++;
    }
    const gk = genreKeys(r);
    if (gk.length) rep.genrePlays++;
    for (const g of gk) (genres.get(g.key) || genres.set(g.key, { name: g.name, plays: 0 }).get(g.key)).plays++;
  }
  rep.totalListeningMs = totalMs;
  rep.totalMinutes = Math.floor((totalMs + 30000) / 60000);
  rep.topTracks = topBy(tracks, "title");
  rep.topArtists = topBy(artists, "name");
  rep.topAlbums = topBy(albums, "name");
  rep.topGenres = topBy(genres, "name");
  rep.busiestHour = rep.hourHistogram.indexOf(Math.max(...rep.hourHistogram));
  rep.busiestDay = rep.weekdayHistogram.indexOf(Math.max(...rep.weekdayHistogram));
  rep.firstPlayOfPeriod = { trackId: first.trackId, title: first.title ?? "", artist: first.artist ?? "", playedAt: first.playedAt };

  const sorted = [...days].sort((a, b) => a - b);
  let run = 1, longest = 1;
  for (let i = 1; i < sorted.length; i++) { run = sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1; if (run > longest) longest = run; }
  let cur = 1;
  for (let i = sorted.length - 2; i >= 0 && sorted[i] + 1 === sorted[i + 1]; i--) cur++;
  rep.longestStreakDays = longest; rep.currentStreakDays = cur;

  // New artists: first-ever play over ALL records (counted or not); for a bounded period it must fall inside it.
  const range = period === "all" ? null : periodRange(period);
  // Artists already in the library on the first days of tracking were not "discovered": when the history spans at
  // least NEW_ARTIST_BASELINE_MIN_DAYS and a bulk of NEW_ARTIST_BASELINE_MIN_ARTISTS+ artists first appears within its first
  // NEW_ARTIST_BASELINE_DAYS (a library backfill, not taste), that first batch is the starting point.
  // Artists are canonical (artistCreditsFor): case variants merge and every credit of a joint credit is its own artist.
  const firstSeen = new Map();
  let histStart = Infinity, histEnd = -Infinity;
  for (const r of all) {
    if (typeof r.playedAt !== "number" || !r.artist) continue;
    if (r.playedAt < histStart) histStart = r.playedAt;
    if (r.playedAt > histEnd) histEnd = r.playedAt;
    for (const c of credits(r)) {
      const cur = firstSeen.get(c.key);
      if (!cur) firstSeen.set(c.key, { name: c.name, firstPlayAt: r.playedAt });
      else if (r.playedAt < cur.firstPlayAt) cur.firstPlayAt = r.playedAt;
    }
  }
  const cutoff = histStart + NEW_ARTIST_BASELINE_DAYS * 86400;
  const cohort = [...firstSeen.values()].filter((a) => a.firstPlayAt < cutoff).length;
  const baseline = histEnd - histStart >= NEW_ARTIST_BASELINE_MIN_DAYS * 86400 && cohort >= NEW_ARTIST_BASELINE_MIN_ARTISTS ? cutoff : -Infinity;
  rep.newArtists = [...firstSeen.values()].filter((a) => a.firstPlayAt >= baseline && (!range || (a.firstPlayAt >= range[0] && a.firstPlayAt < range[1])))
    .sort((a, b) => a.firstPlayAt - b.firstPlayAt);
  return rep;
}


// ── Dashboard highlights (everything extras.js shows, aggregated server-side) ──

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthKeyOf = (sec) => localDayKey(sec).slice(0, 7);
function isoWeekKey(sec) {
  const d = new Date(sec * 1000);
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); // local calendar day
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); // the Thursday decides the ISO year
  const y = t.getUTCFullYear();
  return `${y}-W${String(Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7)).padStart(2, "0")}`;
}

/** The period right before `p` with a "vs …" label; null for "all". */
function previousPeriod(p) {
  let m;
  if ((m = /^(\d{4})$/.exec(p))) return { period: String(+m[1] - 1), label: String(+m[1] - 1) };
  if ((m = /^(\d{4})-(\d{2})$/.exec(p))) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 2, 1));
    return { period: d.toISOString().slice(0, 7), label: MONTH_NAMES[d.getUTCMonth()] + (d.getUTCFullYear() !== +m[1] ? ` ${d.getUTCFullYear()}` : "") };
  }
  if (/^\d{4}-W\d{2}$/.test(p)) {
    const key = isoWeekKey(periodRange(p)[0] - 86400);
    return { period: key, label: `week ${+key.slice(-2)}` };
  }
  return null;
}

const HL_TOP_N = 10;
/** Group counted plays by the keys `keysOf` yields: [{...first-seen fields, plays, ms}] in first-seen order. */
function groupPlays(plays, keysOf) {
  const map = new Map();
  for (const r of plays) {
    for (const g of keysOf(r)) {
      if (!g.key) continue;
      let e = map.get(g.key);
      if (!e) map.set(g.key, (e = { ...g, plays: 0, ms: 0 }));
      e.plays++; e.ms += listenedMs(r);
    }
  }
  return [...map.values()];
}
const HL_KINDS = {
  artists: null, // built per call from artistCreditsFor(user) (canonical names, joint credits)
  albums: (r) => (r.album ? [{ key: r.albumId || r.album, name: r.album, sub: r.artist, id: r.albumId || r.album }] : []),
  tracks: (r) => (r.trackId ? [{ key: r.trackId, name: r.title, sub: r.artist, id: r.trackId }] : []),
  genres: null, // built per call from genreCanon (spelling depends on the period's plays)
};
const hlItem = ({ key, ...rest }) => rest; // drop the grouping key; name/sub/id/plays/ms are what the client renders

/**
 * What the dashboard cards need for one period, from the same records and rules as computeReport:
 * counted plays with a timestamp; minutes from listenedMs. The four top lists come twice, ordered by minutes and by
 * plays (the page's sort toggle), 10 each; the rest is the artist-of-the-period card, the obsession, the previous
 * period's totals and, for a month or week, minutes per active day. Returns null for an invalid period.
 */
function computeHighlights(user, period, all) {
  const rep = computeReport(user, period, all);
  if (!rep) return null;
  const out = { user, period, total: { plays: rep.totalPlays, ms: rep.totalListeningMs }, lists: null, artist: null, obsession: null, previous: null, days: null };
  const prev = previousPeriod(period);
  if (prev) {
    const pr = computeReport(user, prev.period, all);
    out.previous = { period: prev.period, label: prev.label, plays: pr.totalPlays, ms: pr.totalListeningMs };
  }
  if (!rep.totalPlays) return out;
  const plays = filterByPeriod(all, period).filter((r) => isPlay(r) && typeof r.playedAt === "number");

  const sortBy = (metric) => (a, b) => metric(b) - metric(a) || b.plays - a.plays;
  const byMs = sortBy((e) => e.ms), byPlays = sortBy((e) => e.plays);
  out.lists = {};
  const grouped = {};
  const genreKeys = genreKeysFor(genreCanon(plays));
  out.genreCoverage = { plays: plays.filter((r) => genreKeys(r).length).length, of: plays.length };
  const kinds = { ...HL_KINDS, artists: artistCreditsFor(user) };
  for (const [kind, kindKeys] of Object.entries(kinds)) {
    const keysOf = kindKeys || genreKeys;
    const g = grouped[kind] = groupPlays(plays, keysOf);
    out.lists[kind] = { minutes: [...g].sort(byMs).slice(0, HL_TOP_N).map(hlItem), plays: [...g].sort(byPlays).slice(0, HL_TOP_N).map(hlItem) };
  }

  const a = [...grouped.artists].sort(byMs)[0];
  if (a) {
    const own = plays.filter((r) => kinds.artists(r).some((c) => c.key === a.key));
    const song = groupPlays(own, HL_KINDS.tracks).sort(byMs)[0];
    const album = groupPlays(own, HL_KINDS.albums).sort(byMs)[0];
    out.artist = { name: a.name, plays: a.plays, ms: a.ms,
      song: song ? { id: song.id, name: song.name, plays: song.plays } : null,
      album: album ? { id: album.id, name: album.name, ms: album.ms } : null };
  }

  // Obsession: the track with the most plays within one local day (ties: the later day); only when it was played at least twice.
  const perDay = new Map();
  for (const r of plays) {
    if (!r.trackId) continue;
    const day = localDayKey(r.playedAt), k = r.trackId + "|" + day;
    const e = perDay.get(k) || { id: r.trackId, title: r.title, artist: r.artist, day, n: 0 };
    e.n++; perDay.set(k, e);
  }
  const ob = [...perDay.values()].sort((x, y) => y.n - x.n || (x.day < y.day ? 1 : -1))[0];
  if (ob && ob.n >= 2) out.obsession = ob;

  if (/^\d{4}-(\d{2}|W\d{2})$/.test(period)) { // day-grained periods get a daily timeline; active days only
    const days = {};
    for (const r of plays) {
      const day = localDayKey(r.playedAt);
      days[day] = (days[day] || 0) + listenedMs(r) / 60000;
    }
    for (const d of Object.keys(days)) days[d] = Math.round(days[d] * 100) / 100;
    out.days = days;
  }
  return out;
}

/** Years (local calendar, newest first) in which `user` has counted plays; memoised per dataVersion. */
const playYearsMemo = new Map(); // user → { v, years }
function yearsWithPlays(user) {
  const m = playYearsMemo.get(user);
  if (m && m.v === dataVersion) return m.years;
  const years = new Set();
  for (const r of events.get(user) || []) if (isPlay(r) && typeof r.playedAt === "number") years.add(localDayKey(r.playedAt).slice(0, 4));
  const list = [...years].sort().reverse();
  if (playYearsMemo.size > 200) playYearsMemo.clear();
  playYearsMemo.set(user, { v: dataVersion, years: list });
  return list;
}

/**
 * The snapshot list the dashboard and story use to find a user's periods. Plays live in events.jsonl and every
 * report is computed from them, so each year with counted plays is listed as a "wrapped" entry (served by
 * GET /api/stats). Legacy pushed snapshots are listed too, except where a computed entry replaces them.
 */
function snapshotList() {
  const out = new Map();
  for (const snap of snapshots.values()) out.set(snapKey(snap.user, snap.period, snap.kind), { key: displayKey(snap), user: snap.user, period: snap.period, kind: snap.kind, generatedAt: snap.generatedAt });
  const now = Math.floor(Date.now() / 1000);
  for (const user of events.keys()) {
    for (const year of yearsWithPlays(user)) {
      const e = { key: `${user}:${year}:wrapped`, user, period: year, kind: "wrapped", generatedAt: now };
      out.set(snapKey(user, year, "wrapped"), e);
    }
  }
  return [...out.values()];
}

/** Every year, month and ISO week (newest first) that has records or a snapshot for `user`. */
function computePeriods(user, all) {
  const dayKeys = new Map(); // local day → one timestamp on it
  for (const r of all) if (typeof r.playedAt === "number") { const k = localDayKey(r.playedAt); if (!dayKeys.has(k)) dayKeys.set(k, r.playedAt); }
  const years = new Set(), months = new Set(), weeks = new Set();
  for (const [day, sec] of dayKeys) {
    years.add(day.slice(0, 4)); months.add(day.slice(0, 7)); weeks.add(isoWeekKey(sec));
  }
  for (const snap of snapshots.values()) { // snapshot periods count too, even if their records were pruned
    if (snap.user !== user) continue;
    const p = snap.period;
    if (/^\d{4}$/.test(p)) years.add(p);
    else if (/^\d{4}-\d{2}$/.test(p) && periodRange(p)) { months.add(p); years.add(p.slice(0, 4)); }
    else if (/^\d{4}-W\d{2}$/.test(p) && periodRange(p)) { weeks.add(p); years.add(p.slice(0, 4)); }
  }
  const desc = (set) => [...set].sort().reverse();
  return { user, years: desc(years), months: desc(months), weeks: desc(weeks) };
}

/**
 * 1-based rank of `key` among groups of counted plays, ordered like the plugin's topArtists:
 * plays desc, then name asc (deterministic). rank is null when the key has no counted plays.
 */
function rankOf(all, keyFn, key, tie = (k) => k) {
  const counts = new Map();
  for (const r of all) {
    if (!isPlay(r)) continue;
    const k = keyFn(r);
    if (!k) continue;
    for (const kk of Array.isArray(k) ? k : [k]) counts.set(kk, (counts.get(kk) || 0) + 1);
  }
  const mine = counts.get(key);
  if (!mine) return { rank: null, count: counts.size };
  let rank = 1;
  for (const [k, n] of counts) if (n > mine || (n === mine && tie(k) < tie(key))) rank++;
  return { rank, count: counts.size };
}

/** Contiguous month range (so the mini timeline has no gaps) from a "YYYY-MM" → ms map, capped to the most recent 12. */
function monthlySeries(months) {
  const monthly = [];
  if (months.size) {
    const keys = [...months.keys()].sort();
    let [y, m] = keys[0].split("-").map(Number);
    const [ly, lm] = keys[keys.length - 1].split("-").map(Number);
    while (y < ly || (y === ly && m <= lm)) {
      const k = `${y}-${String(m).padStart(2, "0")}`;
      monthly.push({ month: k, minutes: toMin(months.get(k) || 0) });
      if (++m > 12) { m = 1; y++; }
    }
  }
  return monthly.slice(-MAX_DETAIL_MONTHS);
}

const MAX_DETAIL_ARTISTS = 10;
/**
 * Genre detail. `name` is matched case-insensitively against each counted play's split genre list (same
 * splitGenres / genreCanon as the dashboard lists, so a record tagged "Rock; Indie" counts under both).
 * Returns null for a name that is not a single genre (empty, or only separators / several genres).
 */
function genreDetail(name, all, user) {
  const parts = splitGenres(name);
  if (parts.length !== 1) return null;
  const key = parts[0].toLowerCase();
  const plays = all.filter(isPlay);
  const canon = genreCanon(plays), keysOf = genreKeysFor(canon), credits = artistCreditsFor(user);
  let ms = 0, n = 0, totalMs = 0;
  const tracks = new Map(), artists = new Map(), months = new Map(), perGenre = new Map(), recs = [];
  for (const r of plays) {
    const rms = listenedMs(r);
    totalMs += rms;
    const ks = keysOf(r);
    for (const k of ks) perGenre.set(k.key, (perGenre.get(k.key) || 0) + 1);
    if (!ks.some((k) => k.key === key)) continue;
    recs.push(r);
    ms += rms; n++;
    let t = tracks.get(r.trackId);
    if (!t) tracks.set(r.trackId, (t = { trackId: r.trackId, title: r.title ?? "", artist: r.artist ?? "", album: r.album ?? "", albumId: r.albumId ?? null, plays: 0, ms: 0 }));
    t.plays++; t.ms += rms;
    for (const c of credits(r)) {
      let a = artists.get(c.key);
      if (!a) artists.set(c.key, (a = { name: c.name, plays: 0, ms: 0 }));
      a.plays++; a.ms += rms;
    }
    if (typeof r.playedAt === "number") {
      const d = new Date(r.playedAt * 1000);
      const mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; // local time (process TZ)
      months.set(mk, (months.get(mk) || 0) + rms);
    }
  }
  let rank = null;
  const mine = perGenre.get(key);
  if (mine) { rank = 1; for (const [k, c] of perGenre) if (c > mine || (c === mine && k < key)) rank++; }
  return {
    genre: canon.get(key) || parts[0],
    totals: { minutes: toMin(ms), plays: n, share: totalMs > 0 ? Math.round((ms / totalMs) * 10000) / 10000 : 0 },
    tracks: [...tracks.values()].sort(byMinutesThenPlays).slice(0, MAX_DETAIL_TRACKS)
      .map((t) => ({ trackId: t.trackId, title: t.title, artist: t.artist, album: t.album, albumId: t.albumId, plays: t.plays, minutes: toMin(t.ms) })),
    artists: [...artists.values()].sort(byMinutesThenPlays).slice(0, MAX_DETAIL_ARTISTS)
      .map((a) => ({ name: a.name, plays: a.plays, minutes: toMin(a.ms) })),
    monthly: monthlySeries(months),
    ...playSpan(recs),
    rank, genreCount: perGenre.size,
  };
}

/** `name` may be any spelling of the artist; records match when any credit of the play has the same canonical key. */
function artistDetail(name, all, user) {
  const credits = artistCreditsFor(user), key = foldArtist(name);
  name = credits.display.get(key) ?? name;
  const recs = all.filter((r) => credits(r).some((c) => c.key === key));
  let totalMs = 0;
  for (const r of all) totalMs += listenedMs(r);
  let ms = 0, plays = 0;
  const tracks = new Map(), albums = new Map(), months = new Map();
  const hourPattern = new Array(24).fill(0), weekdayPattern = new Array(7).fill(0);
  for (const r of recs) {
    const rms = listenedMs(r);
    ms += rms;
    if (isPlay(r)) plays++;
    let t = tracks.get(r.trackId);
    if (!t) tracks.set(r.trackId, (t = { trackId: r.trackId, title: r.title ?? "", album: r.album ?? "", albumId: r.albumId ?? null, plays: 0, ms: 0 }));
    t.ms += rms; if (isPlay(r)) t.plays++;
    if (r.albumId || r.album) {
      const k = r.albumId ? "id:" + r.albumId : "n:" + r.album;
      let a = albums.get(k);
      if (!a) albums.set(k, (a = { albumId: r.albumId ?? null, title: r.album ?? "", year: null, set: new Set(), total: null, plays: 0, ms: 0 }));
      if (typeof r.albumYear === "number" && a.year === null) a.year = r.albumYear;
      if (typeof r.albumTrackCount === "number" && r.albumTrackCount > 0) a.total = r.albumTrackCount;
      a.set.add(r.trackId); a.ms += rms; if (isPlay(r)) a.plays++;
    }
    if (typeof r.playedAt === "number") {
      const d = new Date(r.playedAt * 1000);
      const mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; // local time (process TZ)
      months.set(mk, (months.get(mk) || 0) + rms);
      hourPattern[d.getHours()] += rms;
      weekdayPattern[d.getDay()] += rms;
    }
  }
  const rk = rankOf(all, (r) => credits(r).map((c) => c.key), key, (k) => credits.display.get(k) ?? k);
  return {
    artist: name,
    totals: { minutes: toMin(ms), plays, share: totalMs > 0 ? Math.round((ms / totalMs) * 10000) / 10000 : 0 },
    tracks: [...tracks.values()].sort(byMinutesThenPlays).slice(0, MAX_DETAIL_TRACKS)
      .map((t) => ({ trackId: t.trackId, title: t.title, album: t.album, albumId: t.albumId, plays: t.plays, minutes: toMin(t.ms) })),
    albums: [...albums.values()].sort(byMinutesThenPlays).slice(0, MAX_DETAIL_ALBUMS)
      .map((a) => ({ albumId: a.albumId, title: a.title, year: a.year, tracksPlayed: a.set.size, tracksTotal: a.total, plays: a.plays, minutes: toMin(a.ms) })),
    monthly: monthlySeries(months),
    hourPattern: hourPattern.map(toMin),
    weekdayPattern: weekdayPattern.map(toMin),
    ...playSpan(recs.filter(isPlay)),
    rank: rk.rank, artistCount: rk.count,
  };
}

function albumDetail(id, all) {
  // albumId wins; records without one are grouped by album name.
  const recs = all.filter((r) => (r.albumId ? r.albumId === id : r.album === id));
  const tracks = new Map(), artists = new Map();
  let ms = 0, plays = 0, title = "", year = null, total = null;
  for (const r of recs) {
    const rms = listenedMs(r);
    ms += rms; if (isPlay(r)) plays++;
    title = r.album || title;
    if (typeof r.albumYear === "number" && year === null) year = r.albumYear;
    if (typeof r.albumTrackCount === "number" && r.albumTrackCount > 0) total = r.albumTrackCount;
    if (r.artist) artists.set(r.artist, (artists.get(r.artist) || 0) + rms);
    let t = tracks.get(r.trackId);
    if (!t) tracks.set(r.trackId, (t = { trackId: r.trackId, title: r.title ?? "", plays: 0, ms: 0 }));
    t.ms += rms; if (isPlay(r)) t.plays++;
  }
  const artist = [...artists.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const albumKey = (r) => r.albumId || r.album;
  const rk = rankOf(all, albumKey, id);
  return {
    album: { title: recs.length ? title : null, year, artist, tracksPlayed: tracks.size, tracksTotal: total },
    tracks: [...tracks.values()].sort(byMinutesThenPlays).slice(0, MAX_DETAIL_TRACKS)
      .map((t) => ({ trackId: t.trackId, title: t.title, plays: t.plays, minutes: toMin(t.ms) })),
    minutes: toMin(ms),
    plays,
    ...playSpan(recs.filter(isPlay)),
    rank: rk.rank, albumCount: rk.count,
  };
}

function trackDetail(id, all) {
  const recs = all.filter((r) => r.trackId === id);
  let ms = 0, plays = 0, first = null, last = null;
  for (const r of recs) {
    ms += listenedMs(r); if (isPlay(r)) plays++;
    if (typeof r.playedAt === "number") {
      if (first === null || r.playedAt < first) first = r.playedAt;
      if (last === null || r.playedAt > last) last = r.playedAt;
    }
  }
  const l = recs[recs.length - 1];
  return {
    track: l ? { title: l.title ?? "", album: l.album ?? "", artist: l.artist ?? "" } : null,
    plays, minutes: toMin(ms), firstPlay: first, lastPlay: last,
  };
}

// ── Artwork (thumbnails pushed by the plugin; never fetched from Navidrome) ───

const ARTWORK_DIR = () => join(DATA_DIR, "artwork");
// 160px covers: JPEGs are ~10 KB, PNG covers (about half of a typical library) average ~40 KB at this size.
const MAX_THUMB_BYTES = 96 * 1024;
// Disk-fill bound: artwork files outlive the (capped) events that created them, so cap them too.
// Files, not bytes: ids sharing one cover (an album and its tracks) are hard links to a single copy.
const MAX_ARTWORK_FILES = posInt("MAX_ARTWORK_FILES", 50000);
let artworkFiles = -1; // lazily seeded from the directory listing
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** File stem for an id: the id itself if it is plainly safe, else a hash. Never contains a path separator. */
const artworkStem = (id) => (SAFE_ID.test(id) ? id : "h-" + createHash("sha256").update(id).digest("hex").slice(0, 32));
const artworkPath = (id) => join(ARTWORK_DIR(), artworkStem(id) + ".jpg");

/** Decode a base64 (optionally data-URL) JPEG/PNG. Returns a Buffer or null. */
function decodeThumb(v) {
  if (typeof v !== "string" || !v || v.length > Math.ceil(MAX_THUMB_BYTES * 4 / 3) + 64) return null;
  const b64 = v.replace(/^data:image\/(?:jpeg|jpg|png);base64,/i, "");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  if (!buf.length || buf.length > MAX_THUMB_BYTES) return null;
  return thumbType(buf) ? buf : null;
}
const thumbType = (b) =>
  b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? "image/jpeg"
  : b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? "image/png" : null;

let artSeq = 0;
/** Atomic write (temp + rename), best effort. Skips ids whose art is already stored; the first new id gets
 *  the bytes, the others are hard links to it (one copy on disk per cover). */
async function storeArtwork(ids, buf) {
  try {
    await mkdir(ARTWORK_DIR(), { recursive: true });
    if (artworkFiles < 0) { try { artworkFiles = readdirSync(ARTWORK_DIR()).filter((f) => f.endsWith(".jpg")).length; } catch { artworkFiles = 0; } }
    let written = null;
    for (const id of new Set(ids)) {
      const dest = artworkPath(id);
      try { await stat(dest); continue; } catch { /* not stored yet */ }
      if (artworkFiles >= MAX_ARTWORK_FILES) { console.error("[navidrome-wrapped] WARNING: artwork cap reached, not storing more"); return; }
      artworkFiles++;
      if (written) {
        try { await link(written, dest); continue; } catch { /* fall back to a copy */ }
      }
      const tmp = `${dest}.${process.pid}.${artSeq++}.tmp`;
      try { await writeFile(tmp, buf, { mode: 0o644 }); await rename(tmp, dest); written = dest; }
      catch (e) { artworkFiles--; throw e; }
    }
  } catch (e) {
    console.error("[navidrome-wrapped] WARNING: could not store artwork:", e.message);
  }
}

// ── Artwork backfill: the plugin asks which ids still lack art, resolves them via Navidrome, posts them back ──
// History-imported records carry no art (and no albumId), and artists never get art from a scrobble, so the
// UI's ids (artist name, albumId || album title, trackId) are reported here with one sample track each.
// Ids Navidrome had no art for are remembered as misses and not asked for again for ARTWORK_MISS_TTL_DAYS.
const ARTWORK_MISS_TTL = posInt("ARTWORK_MISS_TTL_DAYS", 30) * 86400;
const MAX_ARTWORK_MISSES = 20000;
const MISSES_FILE = () => join(DATA_DIR, "artwork-misses.json");
// A miss is only final once several different sample tracks failed: history holds tracks that were since
// deleted or re-imported under new ids, and Navidrome answers "not found" for those even when the album
// (via its current tracks) has a cover. Each miss remembers the sample tracks already tried.
const MAX_SAMPLE_TRIES = 5;
let artworkMisses = null; // stem → { t: unix seconds, tried: [trackId…] }
const offeredSample = new Map(); // stem → trackId last offered by /api/artwork/wanted (credited on a miss)
function loadMisses() {
  if (artworkMisses) return artworkMisses;
  artworkMisses = new Map();
  try {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(MISSES_FILE(), "utf8")))) {
      if (typeof v === "number") artworkMisses.set(k, { t: v, tried: [] }); // v1 file: no sample history
      else if (v && typeof v.t === "number") artworkMisses.set(k, { t: v.t, tried: Array.isArray(v.tried) ? v.tried.filter((x) => typeof x === "string").slice(0, MAX_SAMPLE_TRIES) : [] });
    }
  } catch { /* none yet */ }
  return artworkMisses;
}
async function saveMisses() {
  try { await mkdir(DATA_DIR, { recursive: true }); const tmp = MISSES_FILE() + ".tmp"; await writeFile(tmp, JSON.stringify(Object.fromEntries(artworkMisses))); await rename(tmp, MISSES_FILE()); }
  catch (e) { console.error("[navidrome-wrapped] WARNING: could not save artwork misses:", e.message); }
}
function storedArtStems() {
  try { return new Set(readdirSync(ARTWORK_DIR()).filter((f) => f.endsWith(".jpg")).map((f) => f.slice(0, -4))); }
  catch { return new Set(); }
}
/** Ids the UI will request for `user` that have neither stored art nor a recent miss, most played first. */
function artworkWanted(user, limit) {
  const recs = events.get(user) || [], credits = artistCreditsFor(user);
  const groups = new Map(); // "kind\0artId" → { artId, kind, samples: Map(trackId → last playedAt), albumKey, plays }
  const bump = (kind, artId, trackId, albumKey, at) => {
    if (!artId || !trackId || artId.length > 512) return;
    const k = kind + "\0" + artId;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { artId, kind, samples: new Map(), albumKey, plays: 0 }));
    g.plays++;
    if ((g.samples.get(trackId) ?? -Infinity) < at) g.samples.set(trackId, at);
  };
  for (const r of recs) {
    if (!r.trackId) continue;
    const albumKey = r.album ? r.albumId || r.album : null, at = r.playedAt ?? 0;
    bump("track", r.trackId, r.trackId, albumKey, at);
    if (albumKey) bump("album", albumKey, r.trackId, null, at);
    for (const c of credits(r)) bump("artist", c.name, r.trackId, null, at);
  }
  const have = storedArtStems(), misses = loadMisses(), now = Date.now() / 1000;
  const out = [];
  // Albums outrank their own tracks by play count, so album art is resolved first and tracks then reuse it.
  for (const g of [...groups.values()].sort((a, b) => b.plays - a.plays)) {
    const stem = artworkStem(g.artId);
    if (have.has(stem)) continue;
    if (g.kind === "track" && g.albumKey && have.has(artworkStem(g.albumKey)) && artworkFiles < MAX_ARTWORK_FILES) {
      try { linkSync(artworkPath(g.albumKey), artworkPath(g.artId)); have.add(stem); if (artworkFiles >= 0) artworkFiles++; continue; }
      catch { /* fall through: ask the plugin */ }
    }
    // Most recently played sample first (likeliest to still be in the library), skipping ones that already failed.
    const m = misses.get(stem);
    const fresh = m && now - m.t < ARTWORK_MISS_TTL;
    if (fresh && m.tried.length >= MAX_SAMPLE_TRIES) continue;
    const tried = fresh ? new Set(m.tried) : new Set();
    const sample = [...g.samples].sort((a, b) => b[1] - a[1]).map(([id]) => id).find((id) => !tried.has(id));
    if (!sample) continue;
    if (offeredSample.size > 50000) offeredSample.clear();
    offeredSample.set(stem, sample);
    out.push({ artId: g.artId, kind: g.kind, trackId: sample });
    if (out.length >= limit) break;
  }
  return out;
}

// ── Wrapped soundtrack ───────────────────────────────────────────────────────
const SOUNDTRACK_TOP_N = 10, SOUNDTRACK_CANDIDATES = 12;
// Tracks whose preview failed upstream (deleted / file gone from disk): remembered a week, persisted, and left
// out of later soundtracks so an artist whose most-played tracks were deleted still gets a playable candidate.
const DEAD_TTL_MS = 7 * 864e5;
const DEAD_FILE = () => join(DATA_DIR, "dead-tracks.json");
const deadTracks = new Map();
try { for (const [id, ts] of Object.entries(JSON.parse(readFileSync(DEAD_FILE(), "utf8")))) if (typeof ts === "number") deadTracks.set(id, ts); } catch {}
const isDead = (id) => { const ts = deadTracks.get(id); if (ts === undefined) return false; if (Date.now() - ts > DEAD_TTL_MS) { deadTracks.delete(id); return false; } return true; };
let deadSaveTimer = null;
function markDead(id) {
  deadTracks.set(id, Date.now());
  if (deadTracks.size > 20000) deadTracks.delete(deadTracks.keys().next().value);
  clearTimeout(deadSaveTimer);
  deadSaveTimer = setTimeout(async () => {
    try { await ensureDataDir(); const tmp = DEAD_FILE() + ".tmp"; await writeFile(tmp, JSON.stringify(Object.fromEntries(deadTracks))); await rename(tmp, DEAD_FILE()); } catch {}
  }, 500);
  deadSaveTimer.unref?.();
}
/** Candidate previews for a period: by track id, artist name, album name and genre (lower-cased key). */
function computeSoundtrack(user, period) {
  const inPeriod = filterByPeriod(events.get(user) || [], period);
  if (!inPeriod) return null;
  const plays = inPeriod.filter((r) => isPlay(r) && r.trackId && !isDead(r.trackId));
  const canon = genreCanon(plays), gk = genreKeysFor(canon), credits = artistCreditsFor(user);
  const groups = { tracks: new Map(), byArtist: new Map(), byAlbum: new Map(), byGenre: new Map() };
  const add = (m, key, r) => {
    if (!key) return;
    const g = m.get(key) || m.set(key, { plays: 0, tracks: new Map() }).get(key);
    g.plays++;
    const t = g.tracks.get(r.trackId) || g.tracks.set(r.trackId, { id: r.trackId, title: r.title || "", artist: r.artist || "", n: 0, last: 0 }).get(r.trackId);
    t.n++; if ((r.playedAt || 0) > t.last) t.last = r.playedAt || 0;
  };
  for (const r of plays) {
    add(groups.tracks, r.trackId, r);
    for (const c of credits(r)) add(groups.byArtist, c.name, r);
    add(groups.byAlbum, r.album, r);
    for (const { name } of gk(r)) add(groups.byGenre, name && name.toLowerCase(), r);
  }
  const pick = (m, n = SOUNDTRACK_TOP_N) => Object.fromEntries([...m].sort((a, b) => b[1].plays - a[1].plays).slice(0, n)
    .map(([k, g]) => [k, [...g.tracks.values()].sort((a, b) => b.n - a.n || b.last - a.last).slice(0, SOUNDTRACK_CANDIDATES).map(({ id, title, artist }) => ({ id, title, artist }))]));
  // Artists also cover this period's new artists (the discovery slide plays one), so keep more of them.
  return { tracks: pick(groups.tracks, 25), byArtist: pick(groups.byArtist, 60), byAlbum: pick(groups.byAlbum), byGenre: pick(groups.byGenre) };
}

const PREVIEW_SECONDS = 40, PREVIEW_MAX_BYTES = Math.ceil((128000 / 8) * (PREVIEW_SECONDS + 5));
/** Start a third of the way in (past most intros), leaving room for the whole preview. */
function previewOffset(durationSec) {
  const d = typeof durationSec === "number" && durationSec > 0 ? durationSec : 0;
  if (d < PREVIEW_SECONDS + 20) return 0;
  return Math.max(0, Math.min(Math.round(d / 3), Math.floor(d - PREVIEW_SECONDS - 5)));
}
async function streamPreview(req, res, sub, id, durationSec) {
  const q = new URLSearchParams({ v: "1.16.1", c: "navidrome-wrapped", f: "json", u: sub.u, s: sub.s, t: sub.t,
    id, format: "mp3", maxBitRate: "128", timeOffset: String(previewOffset(durationSec)) });
  // node:http, not fetch: destroying the request must really close the upstream socket so Navidrome stops
  // transcoding the moment the browser drops the preview (fetch's abort keeps draining the connection).
  const target = `${NAVIDROME_URL}/rest/stream?${q}`;
  const get = target.startsWith("https:") ? httpsGet : httpGet;
  let gone = false, upReq = null;
  res.once("close", () => { gone = true; upReq?.destroy(); });
  upReq = get(target, { timeout: 20000 }, (up) => {
    const ct = String(up.headers["content-type"] || "");
    if (gone) { upReq.destroy(); return; }
    if (up.statusCode !== 200 || !/^audio\//i.test(ct)) {
      upReq.destroy();
      if (/json|xml/i.test(ct) || up.statusCode === 404 || up.statusCode === 500) markDead(id);
      // Subsonic errors come back as 200 + JSON (e.g. a track deleted from the library): not audio → 404.
      return text(res, "Preview unavailable", /json|xml/i.test(ct) || up.statusCode === 404 ? 404 : 502);
    }
    upReq.setTimeout(0);
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    let sent = 0;
    up.on("data", (chunk) => {
      const room = PREVIEW_MAX_BYTES - sent;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      sent += part.length;
      if (part.length && !res.write(part)) { up.pause(); res.once("drain", () => up.resume()); }
      if (sent >= PREVIEW_MAX_BYTES) { upReq.destroy(); res.end(); }
    });
    up.on("end", () => { if (!gone) res.end(); });
    up.on("error", () => { if (!gone) res.end(); });
  });
  upReq.on("timeout", () => upReq.destroy(new Error("timeout")));
  upReq.on("error", () => { if (!gone && !res.headersSent) text(res, "Could not reach Navidrome", 502); else if (!gone) res.end(); });
}

/** Large cover for the story's hero images: getSong → getCoverArt(size) with the session's own token.
 *  kind "artist" → the artist image (ar-<artistId>), else the album cover. Only JPEG/PNG/WebP/GIF are relayed. */
const COVER_TYPES = /^image\/(jpeg|png|webp|gif)$/i;
async function streamCover(res, sub, trackId, kind, size) {
  const ac = new AbortController(); // client gone → stop the Navidrome resize
  res.once("close", () => ac.abort());
  const base = { v: "1.16.1", c: "navidrome-wrapped", f: "json", u: sub.u, s: sub.s, t: sub.t };
  const call = (path, extra) => fetch(`${NAVIDROME_URL}/rest/${path}?${new URLSearchParams({ ...base, ...extra })}`, { redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(10000), ac.signal]) });
  try {
    const song = (await (await call("getSong", { id: trackId })).json())?.["subsonic-response"]?.song;
    if (!song) return text(res, "Not found", 404);
    const artId = kind === "artist" ? (song.artistId ? "ar-" + song.artistId : null) : song.albumId || song.coverArt;
    if (!artId) return text(res, "Not found", 404);
    const r = await call("getCoverArt", { id: artId, size: String(size) });
    const ct = (r.headers.get("content-type") || "").split(";")[0].trim();
    if (r.status !== 200 || !COVER_TYPES.test(ct)) return text(res, "Not found", 404);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024) return text(res, "Too large", 502);
    res.writeHead(200, { "Content-Type": ct, "Content-Length": buf.length, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
    return res.end(buf);
  } catch {
    if (!res.headersSent) return text(res, "Could not reach Navidrome", 502);
  }
}

const escXml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Muted hues that sit with theme.css (warm paper / ink): clay, ochre, olive, sage, teal, slate, plum, rose.
const ART_HUES = [18, 40, 78, 140, 185, 215, 275, 335];
function placeholderSvg(id, name) {
  const hue = ART_HUES[createHash("sha256").update(id).digest()[0] % ART_HUES.length];
  const first = Array.from(name || "")[0] || "";
  // A char outside the XML Char production (controls, U+FFFE/F, lone surrogate) would make the SVG ill-formed.
  const letter = escXml((/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff\ud800-\udfff]/.test(first) || !first ? "♪" : first).toUpperCase());
  // Flat: a tinted paper tile, an ink-toned hairline frame and a serif initial. No gradients, no filters.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">` +
    `<rect width="64" height="64" fill="hsl(${hue},28%,84%)"/>` +
    `<rect x="2" y="2" width="60" height="60" fill="none" stroke="hsl(${hue},32%,26%)" stroke-opacity=".45" stroke-width="1"/>` +
    `<text x="32" y="43" text-anchor="middle" font-family="'Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif" font-size="30" font-weight="700" fill="hsl(${hue},38%,22%)">${letter}</text></svg>`;
}

function ensureDataDir() {
  return mkdir(DATA_DIR, { recursive: true });
}

const EVENTS_FILE = () => join(DATA_DIR, "events.jsonl");
const recount = () => { eventCount = 0; for (const recs of events.values()) eventCount += recs.length; };

/** Reload events.jsonl into the events Map; compact the file if it has redundant lines. */
function loadFromDisk() {
  let raw;
  try { raw = readFileSync(EVENTS_FILE(), "utf8"); }
  catch { return; } // no file yet
  let lines = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    lines++;
    try {
      const rec = sanitizeEvent(JSON.parse(line));
      if (rec) addEvent(rec.username, rec, true);
    } catch { /* skip corrupt line */ }
  }
  for (const u of [...events.keys()]) settleUser(u); // dedupe index is rebuilt by addEvent; sort + prune once
  recount();
  if (lines !== eventCount) {
    // Startup-only full rewrite (compaction): duplicates, dropped/oversized lines.
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const out = [];
      for (const recs of events.values()) for (const r of recs) out.push(JSON.stringify(r));
      writeFileSync(EVENTS_FILE(), out.length ? out.join("\n") + "\n" : "");
    } catch { /* best effort */ }
  }
}

// P-9: append-only JSONL, serialized through a promise chain so writes never interleave.
let flushChain = Promise.resolve();
function flushToDisk(rec) {
  if (!rec || (Array.isArray(rec) && !rec.length)) return flushChain;
  // One appendFile per call: a batch is a single write of N lines.
  const line = Array.isArray(rec) ? rec.map((r) => JSON.stringify(r)).join("\n") + "\n" : JSON.stringify(rec) + "\n";
  flushChain = flushChain
    .then(() => ensureDataDir())
    .then(() => appendFile(EVENTS_FILE(), line))
    .catch(() => {});
  return flushChain;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".mjs":  "application/javascript; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".svg":  "image/svg+xml",
  ".wav":  "audio/wav",
  ".ico":  "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

function contentType(path) {
  return MIME[extname(path).toLowerCase()] || "application/octet-stream";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = parseInt(req.headers["content-length"] || "0", 10);
    if (declared > MAX_BODY_BYTES) {
      req.resume();
      return reject(Object.assign(new Error("Payload too large"), { status: 413 }));
    }
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        req.removeAllListeners("data");
        req.resume(); // drain and discard
        return reject(Object.assign(new Error("Payload too large"), { status: 413 }));
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ── Response compression (node:zlib only) ────────────────────────────────────

const COMPRESS_MIN_BYTES = 1024;
const gzipAsync = promisify(gzip), deflateAsync = promisify(deflate);
const compressible = (type) => /^(text\/|application\/(json|javascript)|image\/svg\+xml)/i.test(type || "");

/** Best encoding the client accepts ("gzip" | "deflate" | null); honours q=0 and "*". */
function pickEncoding(header) {
  if (!header) return null;
  const q = new Map();
  for (const part of String(header).split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const m = /^\s*q\s*=\s*([\d.]+)\s*$/.exec(params.find((x) => /^\s*q\s*=/.test(x)) || "");
    q.set(name.trim(), m ? parseFloat(m[1]) : 1);
  }
  const ok = (e) => (q.has(e) ? q.get(e) : q.get("*") ?? 0) > 0;
  return ok("gzip") ? "gzip" : ok("deflate") ? "deflate" : null;
}

/**
 * Send a complete body. Compressible types of >= COMPRESS_MIN_BYTES are gzip/deflate-encoded when the client
 * sends Accept-Encoding; Vary: Accept-Encoding is set for every compressible type so caches never mix variants.
 * `pre` may hold already-compressed variants ({gzip, deflate}) for static files. HEAD gets headers only.
 */
async function sendBody(res, status, headers, body, pre) {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  const req = res.req;
  let out = buf, encoding = null;
  if (compressible(headers["Content-Type"])) {
    const vary = String(res.getHeader("Vary") || "");
    if (!/accept-encoding/i.test(vary)) res.setHeader("Vary", vary ? vary + ", Accept-Encoding" : "Accept-Encoding");
    if (buf.length >= COMPRESS_MIN_BYTES) {
      encoding = pickEncoding(req?.headers["accept-encoding"]);
      if (encoding) {
        out = pre?.[encoding] || await (encoding === "gzip" ? gzipAsync : deflateAsync)(buf);
        if (pre && !pre[encoding]) pre[encoding] = out;
      }
    }
  }
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { ...headers, ...(encoding ? { "Content-Encoding": encoding } : {}), "Content-Length": out.length });
  res.end(req?.method === "HEAD" ? undefined : out);
}

function json(res, data, status = 200) {
  return sendBody(res, status, { "Content-Type": MIME[".json"] }, JSON.stringify(data));
}

/** If-None-Match (weak comparison) / If-Modified-Since → true when the client's copy is current. */
function notModified(req, etag, mtimeMs) {
  const inm = req.headers["if-none-match"];
  if (inm) return inm.trim() === "*" || inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
  const ims = Date.parse(req.headers["if-modified-since"] || "");
  return mtimeMs !== undefined && Number.isFinite(ims) && Math.floor(mtimeMs / 1000) * 1000 <= ims;
}

/** Cached JSON for per-user aggregates: computed once per dataVersion, validated with a weak ETag, 304 on match. */
function jsonCached(req, res, cacheKey, compute) {
  const etag = `W/"${BOOT_ID}-${dataVersion}"`;
  res.setHeader("Cache-Control", "private, no-cache");
  res.setHeader("ETag", etag);
  res.setHeader("Vary", "Accept-Encoding, Cookie");
  if (notModified(req, etag)) { res.writeHead(304); return res.end(); }
  let body = aggCache.get(cacheKey);
  if (body === undefined) {
    body = JSON.stringify(compute());
    if (aggCache.size >= 500) aggCache.clear();
    aggCache.set(cacheKey, body);
  }
  return sendBody(res, 200, { "Content-Type": MIME[".json"] }, body);
}

function text(res, str, status = 200) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(str);
}

function notFound(res) {
  text(res, "Not found", 404);
}

function badRequest(res, msg = "Bad request") {
  text(res, msg, 400);
}

/** Respond to a readBody/parse failure: 413 for oversize, else 400. */
function bodyError(res, e) {
  if (e && e.status === 413) {
    res.setHeader("Connection", "close");
    return text(res, "Payload too large", 413);
  }
  return badRequest(res, `Parse error: ${e.message}`);
}

// ── Security: headers, Host allowlist, auth ──────────────────────────────────

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  // Pages use style="…" attributes (hidden overlay, chart bar heights). Without this the
  // browser blocks them and the sign-in overlay can never be hidden. Attributes only —
  // <style> elements stay blocked, scripts stay 'self'.
  "style-src-attr 'unsafe-inline'",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", CSP);
}

/** Split a Host header into { name, hostPort } (IPv6 literals arrive as "[::1]:8787"). */
function parseHost(h) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(h);
  if (!m) return null;
  return { name: m[1], hostPort: m[0] };
}

/**
 * DNS-rebinding defense. An IP-literal Host is always allowed (no DNS lookup can be
 * rebound, and the service is reached by LAN/Tailscale IP on whatever mapped port).
 * A hostname must be localhost or in ALLOWED_HOSTS; anything else is rejected.
 */
function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  const p = parseHost(hostHeader.toLowerCase());
  if (!p) return false;
  const bare = p.name.startsWith("[") ? p.name.slice(1, -1) : p.name;
  if (isIP(bare)) return true;
  if (p.name === "localhost") return true;
  return ALLOWED_HOSTS.includes(p.name) || ALLOWED_HOSTS.includes(p.hostPort);
}

function tokenOk(req) {
  const m = /^Bearer (.+)$/.exec(req.headers["authorization"] || "");
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}


// ── Sessions, login, rate limiting ───────────────────────────────────────────

/** In-memory sessions: id → { username, expires }. Die on restart (household dashboard). */
const sessions = new Map();
/** Failed-login timestamps per client IP. */
const loginFails = new Map();

const sign = (id) => createHmac("sha256", SESSION_SECRET).update(id).digest("base64url");

function safeEq(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseCookies(header) {
  const out = Object.create(null);
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sweepSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) if (s.expires <= now) sessions.delete(id);
}

/** `sub` = { u, s, t }: the Subsonic user/salt/token from this login (memory only, dies with the session). */
function createSession(username, sub = null) {
  sweepSessions();
  // Per-user cap first (drop that user's oldest), so one account logging in repeatedly can't evict others.
  let mine = 0;
  for (const s of sessions.values()) if (s.username === username) mine++;
  for (const [id, s] of sessions) {
    if (mine < MAX_SESSIONS_PER_USER) break;
    if (s.username === username) { sessions.delete(id); mine--; }
  }
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value); // drop oldest
  const id = randomBytes(32).toString("base64url");
  sessions.set(id, { username, expires: Date.now() + SESSION_TTL_MS, inflight: { preview: 0, cover: 0 }, ...(sub ? { sub, subLast: Date.now() } : {}) });
  return `${id}.${sign(id)}`;
}

/** Cookie value → session id (signature verified, constant-time) or null. */
function verifyCookieValue(v) {
  if (!v) return null;
  const i = v.indexOf(".");
  if (i <= 0) return null;
  const id = v.slice(0, i);
  return safeEq(v.slice(i + 1), sign(id)) ? id : null;
}

/** The live session object for this request, or null. Expired sessions are deleted on sight. */
function sessionOf(req) {
  const id = verifyCookieValue(parseCookies(req.headers.cookie)[COOKIE_NAME]);
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  if (s.expires <= Date.now()) { sessions.delete(id); return null; }
  return s;
}
/** The session's Subsonic credentials, or null once they have been idle longer than SUBSONIC_TOKEN_TTL_HOURS
 *  (they are then dropped from memory; previews need a fresh sign-in). `touch` marks them as just used. */
function subOf(sess, touch = false) {
  if (!sess?.sub) return null;
  const now = Date.now();
  if (now - sess.subLast > SUB_TTL_MS) { delete sess.sub; return null; }
  if (touch) sess.subLast = now;
  return sess.sub;
}
/** Take an in-flight slot of `kind` for this session; returns a one-shot release fn, or null when over the cap. */
function takeSlot(sess, kind, max, res) {
  if (max > 0 && sess.inflight[kind] >= max) return null;
  sess.inflight[kind]++;
  let done = false;
  const release = () => { if (!done) { done = true; sess.inflight[kind]--; } };
  res.once("close", release); // fires on normal finish, upstream error and client abort alike
  return release;
}
/** Returns the signed-in username or null. */
function sessionUser(req) {
  return sessionOf(req)?.username ?? null;
}

function isHttps(req) {
  return !!req.socket.encrypted || (TRUST_PROXY && /^https\b/i.test(String(req.headers["x-forwarded-proto"] || "")));
}

function cookieHeader(req, value, maxAgeSec) {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? "; Secure" : ""}`;
}

/** Rate-limit bucket for an address: IPv4 as is; IPv6 collapsed to its /64 (one host controls a whole /64). */
function ipBucket(ip) {
  ip = String(ip).replace(/%.*$/, "").toLowerCase();
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) return v4[1];
  if (isIP(ip) !== 6) return ip.slice(0, 64);
  let [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").pop().trim(); // last hop = added by our proxy
    if (xff) return ipBucket(xff);
  }
  return ipBucket(req.socket.remoteAddress || "unknown");
}

/** Seconds until this IP may try again (0 = allowed). */
function rateLimitedFor(ip) {
  const now = Date.now();
  const list = (loginFails.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length) loginFails.set(ip, list); else loginFails.delete(ip);
  return list.length >= LOGIN_MAX_FAILS ? Math.ceil((list[0] + LOGIN_WINDOW_MS - now) / 1000) : 0;
}

/** Record a failed (or, until it resolves, an in-flight) attempt. Returns its timestamp so it can be released. */
function recordFail(ip) {
  if (!loginFails.has(ip) && loginFails.size >= MAX_RATE_ENTRIES) loginFails.delete(loginFails.keys().next().value);
  const list = loginFails.get(ip) || [];
  const t = Date.now();
  list.push(t);
  loginFails.set(ip, list);
  return t;
}

/** Take back one provisional attempt (it succeeded, or Navidrome was unreachable and no guess was tested). */
function releaseFail(ip, t) {
  const list = loginFails.get(ip);
  if (!list) return;
  const i = list.indexOf(t);
  if (i >= 0) list.splice(i, 1);
  if (!list.length) loginFails.delete(ip);
}

/**
 * Verify credentials with Navidrome's Subsonic API: GET /rest/ping with token auth
 * (t = md5(password + salt)). Navidrome answers HTTP 200 even for bad credentials and puts
 * the verdict in subsonic-response.status, so that is what we check. The password is only
 * ever held in local variables for this call — never stored or logged. What may be kept (in memory, with
 * the session, for the Wrapped soundtrack) is the salt + token pair, never the password.
 * Resolves { ok, s, t }; throws on transport errors (caller maps to 502).
 */
async function subsonicPing(username, password) {
  const salt = randomBytes(8).toString("hex");
  const q = new URLSearchParams({
    v: "1.16.1", c: "navidrome-wrapped", f: "json",
    u: username, s: salt, t: createHash("md5").update(password + salt).digest("hex"),
  });
  const r = await fetch(`${NAVIDROME_URL}/rest/ping?${q}`, {
    redirect: "manual", signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" },
  });
  if (r.status !== 200) {
    if (r.status === 401 || r.status === 403) return { ok: false };
    throw new Error(`Navidrome returned HTTP ${r.status}`);
  }
  const body = await r.json();
  return { ok: body?.["subsonic-response"]?.status === "ok", s: salt, t: q.get("t") };
}

/**
 * Map the typed username onto the exact name the plugin pushes data under. Exact match wins;
 * otherwise a case-insensitive match is used only if it is unambiguous (Navidrome treats
 * usernames case-insensitively). Never guess between two candidates: keep what was typed.
 */
function canonicalUser(typed) {
  const names = new Set([...knownUsers.keys(), ...events.keys(), ...[...snapshots.values()].map((s) => s.user)]);
  if (names.has(typed)) return typed;
  const lc = typed.toLowerCase();
  const matches = [...names].filter((n) => n.toLowerCase() === lc);
  return matches.length === 1 ? matches[0] : typed;
}

/** Gate for personal-data routes. Returns true if allowed; otherwise has already responded. */
function requireSessionFor(req, res, user) {
  if (!REQUIRE_LOGIN) return true;
  const who = sessionUser(req);
  if (!who) { text(res, "Login required", 401); return false; }
  if (who !== user) { text(res, "Forbidden: you can only view your own stats", 403); return false; }
  return true;
}

// ── Request handler ───────────────────────────────────────────────────────────

const PREFERRED_PORT = parseInt(process.env.PORT || "8787", 10);
let boundPort = PREFERRED_PORT; // updated after listen resolves

async function handler(req, res) {
  setSecurityHeaders(res);

  // N-2: Host allowlist on every request (defeats DNS rebinding).
  if (!hostAllowed(req.headers.host)) return text(res, "Forbidden: host not allowed", 403);

  let url;
  try { url = new URL(req.url, `http://localhost:${boundPort}`); }
  catch { return badRequest(res, "Bad URL"); }
  const path = url.pathname;
  const method = req.method;

  // N-1: bearer token on POST ingest endpoints (when TOKEN is set).
  // GETs are deliberately open: this is a household dashboard whose "sign-in" is just a
  // user picker (the user list is public by design), and browsers cannot attach an
  // Authorization header on navigation, so gating GETs only breaks the UI.
  const isPost = method === "POST";
  // Browser-facing POSTs (login/logout) can't carry the ingest bearer token; they are
  // protected by Content-Type, Origin check, SameSite cookie and the rate limiter instead.
  const isBrowserPost = isPost && (path === "/api/login" || path === "/api/logout");
  if (TOKEN && isPost && !isBrowserPost && !tokenOk(req)) {
    res.setHeader("WWW-Authenticate", "Bearer");
    return text(res, "Unauthorized", 401);
  }
  // N-2: CSRF — POSTs must be application/json (forces a CORS preflight cross-origin).
  if (isPost && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] || "")) {
    return text(res, "Content-Type must be application/json", 415);
  }

  // Login CSRF: a browser always sends Origin on cross-origin POSTs; it must match our Host.
  if (isBrowserPost && req.headers.origin) {
    let ok = false;
    try { ok = new URL(req.headers.origin).host.toLowerCase() === String(req.headers.host).toLowerCase(); } catch { /* bad Origin */ }
    if (!ok) return text(res, "Forbidden: cross-origin request", 403);
  }

  // N-10: decode path params safely.
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

  // ── API routes ──────────────────────────────────────────────────────────────

  // ── Auth routes ─────────────────────────────────────────────────────────────

  if (path === "/api/session" && method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    return json(res, { user: sessionUser(req), loginRequired: REQUIRE_LOGIN });
  }

  if (path === "/api/logout" && method === "POST") {
    const id = verifyCookieValue(parseCookies(req.headers.cookie)[COOKIE_NAME]);
    if (id) sessions.delete(id);
    res.setHeader("Set-Cookie", cookieHeader(req, "", 0));
    return json(res, { ok: true });
  }

  if (path === "/api/login" && method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    const ip = clientIp(req);
    const wait = rateLimitedFor(ip);
    if (wait > 0) {
      res.setHeader("Retry-After", String(wait));
      return json(res, { error: "Too many failed attempts. Try again later." }, 429);
    }
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return bodyError(res, e); }
    const { username, password } = body && typeof body === "object" ? body : {};
    if (typeof username !== "string" || typeof password !== "string" || !username || !password ||
        username.length > 128 || password.length > 256 || /[\u0000-\u001f]/.test(username)) {
      recordFail(ip);
      return json(res, { error: "Username and password required" }, 400);
    }
    // Reserve the attempt BEFORE awaiting Navidrome: otherwise a burst of parallel guesses all
    // pass the check above while none has been counted yet. Released again on success / 502.
    const wait2 = rateLimitedFor(ip); // re-check: the body read above yielded, other attempts may have landed
    if (wait2 > 0) {
      res.setHeader("Retry-After", String(wait2));
      return json(res, { error: "Too many failed attempts. Try again later." }, 429);
    }
    const attempt = recordFail(ip);
    let ok, ping;
    try { ping = await subsonicPing(username, password); ok = ping.ok; }
    catch (e) {
      releaseFail(ip, attempt);
      console.error("[navidrome-wrapped] login: Navidrome unreachable:", e.message); // never log credentials
      return json(res, { error: "Could not reach Navidrome to verify the login" }, 502);
    }
    if (!ok) return json(res, { error: "Invalid username or password" }, 401);
    releaseFail(ip, attempt);
    const user = canonicalUser(username);
    const sub = PREVIEWS ? { u: username, s: ping.s, t: ping.t } : null;
    res.setHeader("Set-Cookie", cookieHeader(req, createSession(user, sub), Math.floor(SESSION_TTL_MS / 1000)));
    return json(res, { ok: true, user });
  }

  if (path === "/api/health" && method === "GET") {
    if (!PUBLIC_STATS && REQUIRE_LOGIN && !sessionUser(req)) { res.setHeader("Cache-Control", "no-store"); return json(res, { ok: true }); }
    return json(res, {
      ok: true,
      events: eventCount,
      lastPush,
      users: [...events.keys()],
      snapshots: snapshots.size,
    });
  }

  // GET /api/users → server-wide overview: every user the service has seen,
  // with per-user totals and top artist, plus server-level aggregates.
  // Used by the dashboard (index.html) to render "all users" cards.
  if (path === "/api/users" && method === "GET") {
    if (!PUBLIC_STATS && REQUIRE_LOGIN && !sessionUser(req)) {
      // Signed out: no usernames or numbers. The login form takes a typed username, so it needs nothing from here.
      res.setHeader("Cache-Control", "no-store");
      return json(res, { restricted: true, users: [], totals: { users: 0, plays: 0, minutes: 0 } });
    }
    const users = new Map(); // username → { plays, minutes, artistPlays:Map }
    const bump = (username) => {
      if (!username) return null;
      if (!users.has(username)) users.set(username, { plays: 0, ms: 0, artistPlays: new Map() });
      return users.get(username);
    };
    for (const [username, recs] of events) {
      const u = bump(username);
      if (!u) continue;
      const credits = artistCreditsFor(username);
      for (const r of recs) {
        u.plays++;
        u.ms += listenedMs(r);
        for (const c of credits(r)) { const e = u.artistPlays.get(c.key); if (e) e.n++; else u.artistPlays.set(c.key, { name: c.name, n: 1 }); }
      }
    }
    // Also count users that only have pushed snapshots (no raw events).
    for (const snap of snapshots.values()) bump(snap.user);
    // knownUsers is authoritative: include everyone, even with 0 plays.
    for (const username of knownUsers.keys()) bump(username);
    const userList = [...users.entries()].map(([username, u]) => ({
      username,
      ...(knownUsers.get(username)?.name ? { name: knownUsers.get(username).name } : {}),
      plays: u.plays,
      minutes: Math.round(u.ms / 600) / 100,
      topArtist: [...u.artistPlays.values()].sort((a, b) => b.n - a.n)[0]?.name || null,
    })).sort((a, b) => b.plays - a.plays);
    const totalPlays = userList.reduce((s, u) => s + u.plays, 0);
    const totalMinutes = userList.reduce((s, u) => s + u.minutes, 0);
    return json(res, {
      users: userList,
      totals: { users: userList.length, plays: totalPlays, minutes: totalMinutes },
    });
  }

  // GET /api/users/:user/periods → periods available for a user's Wrapped.
  // Drives the Wrapped sign-in/period picker.
  const userPeriodsMatch = path.match(/^\/api\/users\/([^/]+)\/periods$/);
  if (userPeriodsMatch && method === "GET") {
    const user = dec(userPeriodsMatch[1]);
    if (user === null) return badRequest(res, "Bad percent-encoding");
    if (!PUBLIC_STATS && REQUIRE_LOGIN && !sessionUser(req)) return text(res, "Login required", 401);
    const periods = snapshotList()
      .filter((snap) => snap.user === user)
      .map((snap) => snap.period)
      .filter((p, i, arr) => p !== "all-time" && arr.indexOf(p) === i) // "all-time" is a legacy snapshot key; the UI's "All time" is the synthetic "all"
      .sort((a, b) => b.localeCompare(a));
    return json(res, { user, periods });
  }

  // POST /api/users-list → {"users":[{username,name?,isAdmin?},…]} merged into knownUsers.
  if (path === "/api/users-list" && method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body || !Array.isArray(body.users)) return badRequest(res, "Need {users:[…]}");
      let added = 0;
      for (const u of body.users) {
        const clean = sanitizeUser(u);
        if (!clean) continue;
        const username = clean.username;
        const info = { ...knownUsers.get(username), ...clean };
        if (!knownUsers.has(username)) {
          if (knownUsers.size >= MAX_USERS) continue;
          added++;
        }
        knownUsers.set(username, info);
      }
      saveKnownUsers();
      lastPush = new Date().toISOString();
      return json(res, { ok: true, known: knownUsers.size, added });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  if (path === "/api/event" && method === "POST") {
    try {
      const body = await readBody(req);
      if (process.env.DEBUG_EVENTS) console.log("EVENT BODY:", body.slice(0, 300));
      const raw = JSON.parse(body);
      const rec = sanitizeEvent(raw);
      if (!rec) return badRequest(res, "Need username + trackId");
      // artworkThumb is not a stored record field: decode → DATA_DIR/artwork/<trackId>.jpg (+ albumId).
      const thumb = decodeThumb(raw.artworkThumb);
      if (thumb) await storeArtwork([rec.trackId, ...(rec.albumId ? [rec.albumId] : [])], thumb);
      const result = addEvent(rec.username, rec);
      if (result === "full") return text(res, "Too many users", 429);
      recount();
      lastPush = new Date().toISOString();
      if (result !== "ignored") flushToDisk(rec);
      return json(res, { ok: true, count: eventCount });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  // POST /api/events → {"events":[…]} (≤ MAX_BATCH_EVENTS). Same bearer/CSRF gate as /api/event (above),
  // same sanitizeEvent per entry, no artworkThumb. Idempotent: replays report duplicates.
  if (path === "/api/events" && method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body || typeof body !== "object" || !Array.isArray(body.events)) return badRequest(res, "Need {events:[…]}");
      if (body.events.length > MAX_BATCH_EVENTS) return text(res, `Too many events (max ${MAX_BATCH_EVENTS})`, 413);
      const valid = [];
      let rejected = 0;
      for (const raw of body.events) {
        const rec = raw && typeof raw === "object" && !Array.isArray(raw) && raw.artworkThumb === undefined ? sanitizeEvent(raw) : null;
        // playedAt is part of the dedupe identity, so a batch entry without one can't be made idempotent.
        if (rec && typeof rec.playedAt === "number") valid.push(rec); else rejected++;
      }
      const r = addEventBatch(valid);
      rejected += r.rejected;
      recount();
      lastPush = new Date().toISOString();
      await flushToDisk(r.stored); // the plugin advances its watermark on this 2xx, so make the append durable first
      return json(res, { ok: true, accepted: r.stored.length, duplicates: r.duplicates, rejected });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  // POST /api/artwork/wanted → {"user":…,"limit":≤200} → {items:[{artId, kind: track|album|artist, trackId}]}
  // (bearer-gated like every ingest POST; the plugin resolves each item via getSong + getCoverArt).
  if (path === "/api/artwork/wanted" && method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body || typeof body.user !== "string" || !body.user) return badRequest(res, "Need {user}");
      const limit = Math.min(200, Math.max(1, Number.isInteger(body.limit) ? body.limit : 50));
      return json(res, { items: artworkWanted(body.user, limit) });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  // POST /api/artwork → {"items":[{"ids":[…≤4], "thumb": base64 JPEG/PNG | null}]} (≤ 20 items).
  // thumb null records a miss (Navidrome had no art), so the id is not asked for again for a while.
  if (path === "/api/artwork" && method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body || !Array.isArray(body.items) || body.items.length > 20) return badRequest(res, "Need {items:[…≤20]}");
      let stored = 0, missed = 0, rejected = 0;
      const misses = loadMisses(), now = Math.floor(Date.now() / 1000);
      for (const it of body.items) {
        const ids = Array.isArray(it?.ids) ? it.ids.filter((x) => typeof x === "string" && x && x.length <= 512).slice(0, 4) : [];
        if (!ids.length) { rejected++; continue; }
        if (it.thumb === null) {
          for (const id of ids) {
            const st = artworkStem(id), prev = misses.get(st);
            const tried = prev && now - prev.t < ARTWORK_MISS_TTL ? prev.tried : [];
            const s = offeredSample.get(st);
            if (s && !tried.includes(s)) tried.push(s);
            else if (!s) while (tried.length < MAX_SAMPLE_TRIES) tried.push(""); // no offer on record: final miss
            if (prev || misses.size < MAX_ARTWORK_MISSES) misses.set(st, { t: now, tried: tried.slice(0, MAX_SAMPLE_TRIES) });
          }
          missed++; continue;
        }
        const buf = decodeThumb(it.thumb);
        if (!buf) { rejected++; continue; }
        await storeArtwork(ids, buf);
        for (const id of ids) misses.delete(artworkStem(id));
        stored++;
      }
      if (missed || stored) await saveMisses();
      return json(res, { ok: true, stored, missed, rejected });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  if (path === "/api/snapshot" && method === "POST") {
    try {
      const body = await readBody(req);
      const raw = JSON.parse(body);
      const snap = sanitizeSnapshot(raw);
      if (snap === "need") return badRequest(res, "Need user + period + kind (strings)");
      if (snap === "json") return badRequest(res, "json must be an object");
      const key = displayKey(snap);
      const sk = snapKey(snap.user, snap.period, snap.kind);
      if (!snapshots.has(sk) && snapshots.size >= MAX_SNAPSHOTS) {
        snapshots.delete(snapshots.keys().next().value); // drop oldest
      } else {
        snapshots.delete(sk); // re-insert → becomes newest
      }
      snapshots.set(sk, snap);
      touchData();
      scheduleSnapshotsSave();
      lastPush = new Date().toISOString();
      return json(res, { ok: true, key });
    } catch (e) {
      return bodyError(res, e);
    }
  }

  // GET /api/stats/:user/:period → return the wrapped/stats JSON for that user+period
  // Returns all kinds for that user+period (both "wrapped" and "stats" if present)
  const statsMatch = path.match(/^\/api\/stats\/([^/]+)\/([^/]+)$/);
  if (statsMatch && method === "GET") {
    const user = dec(statsMatch[1]);
    const period = dec(statsMatch[2]);
    if (user === null || period === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    res.setHeader("Cache-Control", "no-store");
    // Null-prototype accumulator so kind "__proto__" is an ordinary own key.
    // Each value is the inner report (envelope.json), not the whole envelope.
    const result = Object.create(null);
    // Legacy pushed snapshots first: they are served only where the records hold no plays for the period.
    for (const snap of snapshots.values()) {
      if (snap.user === user && snap.period === period) {
        result[snap.kind] = snap.json ?? null;
      }
    }
    // events.jsonl is the single source of truth: the report (all the numbers, with canonical artists/genres) is
    // computed from the records whenever the period has plays. "all-time" is the legacy name of the whole history.
    const allTime = period === "all-time";
    const rep = computeReport(user, allTime ? "all" : period, events.get(user) || []);
    if (rep && rep.totalPlays > 0) result[allTime ? "stats" : "wrapped"] = allTime ? { ...rep, period } : rep;
    if (Object.keys(result).length === 0) return notFound(res);
    return json(res, result);
  }

  // GET /api/summary/:user/:period → report computed on demand from the user's records (no snapshot needed).
  // Same session gate as /api/stats. Used for "all", which no snapshot covers.
  const summaryMatch = path.match(/^\/api\/summary\/([^/]+)\/([^/]+)$/);
  if (summaryMatch && method === "GET") {
    const user = dec(summaryMatch[1]);
    const period = dec(summaryMatch[2]);
    if (user === null || period === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    res.setHeader("Cache-Control", "no-store");
    const rep = computeReport(user, period, events.get(user) || []);
    if (!rep) return badRequest(res, "Bad period (all | YYYY | YYYY-MM | YYYY-Www)");
    return json(res, rep);
  }

  // GET /api/highlights/:user/:period → the dashboard cards' numbers (top lists, artist of the period, obsession,
  // previous-period totals, daily minutes), aggregated on the server so the page never downloads the records.
  // Same gate and period grammar as /api/summary; ETag-validated, so an unchanged page costs a 304.
  const highlightsMatch = path.match(/^\/api\/highlights\/([^/]+)\/([^/]+)$/);
  if (highlightsMatch && method === "GET") {
    const user = dec(highlightsMatch[1]);
    const period = dec(highlightsMatch[2]);
    if (user === null || period === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    if (period !== "all" && !periodRange(period)) return badRequest(res, "Bad period (all | YYYY | YYYY-MM | YYYY-Www)");
    return jsonCached(req, res, ["hl", user, period].join(SEP), () => computeHighlights(user, period, events.get(user) || []));
  }

  // GET /api/periods/:user → { years, months, weeks } with records or a snapshot, newest first (builds the dashboard dropdowns).
  const periodsMatch = path.match(/^\/api\/periods\/([^/]+)$/);
  if (periodsMatch && method === "GET") {
    const user = dec(periodsMatch[1]);
    if (user === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    return jsonCached(req, res, ["pd", user].join(SEP), () => computePeriods(user, events.get(user) || []));
  }

  // GET /api/calendar/:user?year=YYYY → per-day plays/minutes for a local year + streak/busiest summary (session user only, ETag)
  // GET /api/day/:user/:date → that local day's top tracks and artists
  const calMatch = path.match(/^\/api\/calendar\/([^/]+)$/);
  if (calMatch && method === "GET") {
    const user = dec(calMatch[1]);
    if (user === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    const yq = new URL(req.url, "http://x").searchParams.get("year");
    const year = yq === null ? new Date().getFullYear() : /^\d{4}$/.test(yq) ? +yq : NaN;
    if (!(year >= 1970 && year <= 2999)) return badRequest(res, "Bad year (YYYY)");
    const today = localDayKey(Date.now() / 1000); // the cache must not outlive midnight (current streak)
    return jsonCached(req, res, ["cal", user, year, today].join(SEP), () => ({ user, ...buildCalendar((events.get(user) || []).filter(isPlay), year, listenedMs) }));
  }
  const dayMatch = path.match(/^\/api\/day\/([^/]+)\/([^/]+)$/);
  if (dayMatch && method === "GET") {
    const user = dec(dayMatch[1]);
    const date = dec(dayMatch[2]);
    if (user === null || date === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    if (!validDayKey(date)) return badRequest(res, "Bad date (YYYY-MM-DD)");
    return jsonCached(req, res, ["day", user, date].join(SEP), () => ({ user, ...dayDetail((events.get(user) || []).filter(isPlay), date, listenedMs, artistCreditsFor(user)) }));
  }

  // GET /api/blend?a=&b=&period= → taste overlap of two listeners (formula: blend.mjs). Same period grammar as /api/summary.
  // Authorization: the signed-in user must be one of the two (never a third party's pair). It does show the OTHER
  // participant's aggregates (artist/track play counts) to that participant; nothing else, no raw records.
  if (path === "/api/blend" && method === "GET") {
    const q = new URL(req.url, "http://x").searchParams;
    const ua = q.get("a"), ub = q.get("b"), period = q.get("period") || "all";
    if (!ua || !ub) return badRequest(res, "a and b are required");
    const a = canonicalUser(ua), b = canonicalUser(ub);
    if (a === b) return badRequest(res, "Pick two different users");
    let viewer = null;
    if (REQUIRE_LOGIN) {
      const who = sessionUser(req);
      if (!who) return text(res, "Login required", 401);
      if (who !== a && who !== b) return text(res, "Forbidden: a blend is only visible to its two participants", 403);
      viewer = who === a ? "a" : "b";
    } else if (sessionUser(req)) viewer = sessionUser(req) === a ? "a" : sessionUser(req) === b ? "b" : null;
    if (period !== "all" && !periodRange(period)) return badRequest(res, "Bad period (all | YYYY | YYYY-MM | YYYY-Www)");
    for (const u of [a, b]) if (!events.has(u) && !knownUsers.has(u)) return text(res, "Unknown user", 404);
    const side = (u) => {
      const plays = filterByPeriod(events.get(u) || [], period).filter((r) => isPlay(r) && typeof r.playedAt === "number");
      return { user: u, summary: blendSummarize(plays, artistCreditsFor(u), genreKeysFor(genreCanon(plays))) };
    };
    return jsonCached(req, res, ["bl", a, b, period, viewer].join(SEP), () => ({ period, ...computeBlend(side(a), side(b), { viewer }) }));
  }

  // GET /api/snapshots → list all snapshot keys
  if (path === "/api/snapshots" && method === "GET") {
    let list = snapshotList();
    if (!PUBLIC_STATS && REQUIRE_LOGIN) { // only the signed-in user's own snapshots (none when signed out)
      const me = sessionUser(req);
      list = me ? list.filter((snap) => snap.user === me) : [];
      res.setHeader("Cache-Control", "no-store");
    }
    return json(res, list.map((snap) => ({
      key: displayKey(snap),
      user: snap.user,
      period: snap.period,
      kind: snap.kind,
      generatedAt: snap.generatedAt,
    })));
  }

  // GET /api/events/:user → all events for a user (for dashboard)
  const eventsMatch = path.match(/^\/api\/events\/([^/]+)$/);
  if (eventsMatch && method === "GET") {
    const user = dec(eventsMatch[1]);
    if (user === null) return badRequest(res, "Bad percent-encoding");
    if (!requireSessionFor(req, res, user)) return;
    res.setHeader("Cache-Control", "no-store");
    const recs = events.get(user) || [];
    return json(res, recs);
  }

  // GET /api/artist|album|track/:id?user=&period= → detail computed from the user's records.
  const detailMatch = path.match(/^\/api\/(artist|album|track|genre)\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    const id = dec(detailMatch[2]);
    if (id === null) return badRequest(res, "Bad percent-encoding");
    if (id.length > 512) return badRequest(res, "Id too long");
    const scope = detailScope(req, res, url);
    if (!scope) return;
    const fn = { artist: artistDetail, album: albumDetail, track: trackDetail, genre: genreDetail }[detailMatch[1]];
    const out = fn(id, scope.all, scope.user);
    if (out === null) return badRequest(res, "Bad genre name");
    return json(res, out);
  }

  // GET /api/soundtrack/:user/:period → what the Wrapped story can play: for the period's top tracks,
  // artists, albums and genres, candidate track ids (most played, then most recent first). The client tries
  // candidates in order (history holds tracks since deleted from the library). Session-gated like stats.
  const stMatch = path.match(/^\/api\/soundtrack\/([^/]+)\/([^/]+)$/);
  if (stMatch && method === "GET") {
    const user = dec(stMatch[1]), period = dec(stMatch[2]);
    if (user === null || period === null) return badRequest(res);
    if (!requireSessionFor(req, res, user)) return;
    res.setHeader("Cache-Control", "no-store");
    const sess = sessionOf(req);
    const enabled = PREVIEWS && !!subOf(sess) && sess.username === user;
    const st = enabled ? computeSoundtrack(user, period === "all-time" ? "all" : period) : null;
    if (enabled && !st) return badRequest(res, "Bad period");
    return json(res, { enabled, reason: enabled ? null : !PREVIEWS ? "disabled" : "signin", ...(st || {}) });
  }

  // GET /api/preview/:trackId → ~40 s of the track as 128k MP3, from about a third of the way in, streamed
  // from Navidrome with the session's own Subsonic token. Only tracks in the signed-in user's own records.
  const pvMatch = path.match(/^\/api\/preview\/([^/]+)$/);
  if (pvMatch && method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    const id = dec(pvMatch[1]);
    if (!id || id.length > 128) return badRequest(res, "Bad id");
    const sess = sessionOf(req);
    if (!sess) return text(res, "Login required", 401);
    const sub = PREVIEWS ? subOf(sess, true) : null;
    if (!sub) return text(res, "Sign in again to enable previews", 409);
    const rec = (events.get(sess.username) || []).findLast((r) => r.trackId === id);
    if (!rec) return text(res, "Not in your listening history", 404);
    if (!takeSlot(sess, "preview", PREVIEW_MAX_CONCURRENT, res)) {
      res.setHeader("Retry-After", "2");
      return text(res, "Too many previews in flight", 429);
    }
    return streamPreview(req, res, sub, id, rec.durationSec);
  }

  // GET /api/cover/:trackId?kind=album|artist → a 600px cover for the story's hero images (session + own records,
  // like /api/preview). The thumbnails in /api/artwork stay the public, token-free path for everything else.
  const cvMatch = path.match(/^\/api\/cover\/([^/]+)$/);
  if (cvMatch && method === "GET") {
    const id = dec(cvMatch[1]);
    if (!id || id.length > 128) return badRequest(res, "Bad id");
    const sess = sessionOf(req);
    if (!sess) return text(res, "Login required", 401);
    const sub = PREVIEWS ? subOf(sess, true) : null;
    if (!sub) return text(res, "Sign in again", 409);
    if (!(events.get(sess.username) || []).some((r) => r.trackId === id)) return text(res, "Not in your listening history", 404);
    if (!takeSlot(sess, "cover", COVER_MAX_CONCURRENT, res)) {
      res.setHeader("Retry-After", "2");
      return text(res, "Too many cover requests in flight", 429);
    }
    return streamCover(res, sub, id, url.searchParams.get("kind") === "artist" ? "artist" : "album", 600);
  }

  // GET /api/artwork/:id → stored thumbnail, else an SVG placeholder. Public: no personal data, no tokens.
  const artMatch = path.match(/^\/api\/artwork\/([^/]+)$/);
  if (artMatch && method === "GET") {
    const id = dec(artMatch[1]);
    if (id === null || !id || id.length > 512) return badRequest(res, "Bad id");
    try {
      const data = await readFile(artworkPath(id));
      res.writeHead(200, { "Content-Type": thumbType(data) || "image/jpeg", "Content-Length": data.length, "Cache-Control": "public, max-age=86400" });
      return res.end(data);
    } catch { /* no art yet → placeholder */ }
    const svg = placeholderSvg(id, (url.searchParams.get("name") || "").slice(0, 8));
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": Buffer.byteLength(svg), "Cache-Control": "public, max-age=300" });
    return res.end(svg);
  }

  // ── Static file serving ──────────────────────────────────────────────────────

  // GET /wrapped or /wrapped/:user → wrapped.html
  // The user segment is optional: bare /wrapped serves the same page and
  // story.js shows the sign-in overlay when no user is in the path.
  // (The old {{USER}} replace was a no-op — no placeholder existed; story.js
  // reads the user from location.pathname client-side.)
  const wrappedMatch = path.match(/^\/wrapped(?:\/([^/]+))?$/);
  if (wrappedMatch && method === "GET") return serveStatic(req, res, join(PUBLIC, "wrapped.html"));

  // Serve files from web/public/
  const filePath = join(PUBLIC, path === "/" ? "index.html" : path.slice(1));
  // Guard against path traversal
  if (filePath !== PUBLIC && !filePath.startsWith(PUBLIC + sep)) return notFound(res);
  return serveStatic(req, res, filePath);
}

/** path → { mtimeMs, size, data, etag, gzip?, deflate? }; revalidated by stat on every request. */
const staticCache = new Map();

/** Serve one file under web/public (a directory serves its index.html): ETag + Last-Modified, 304, gzip/deflate, HEAD. */
async function serveStatic(req, res, filePath) {
  let file = filePath;
  try {
    let s = await stat(file);
    if (s.isDirectory()) { file = join(file, "index.html"); s = await stat(file); }
    let e = staticCache.get(file);
    if (!e || e.mtimeMs !== s.mtimeMs || e.size !== s.size) {
      const data = await readFile(file);
      e = { mtimeMs: s.mtimeMs, size: s.size, data, etag: `W/"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"` };
      staticCache.set(file, e);
    }
    // no-cache = always revalidate (cheap 304), so a redeployed script is never served stale.
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", e.etag);
    res.setHeader("Last-Modified", new Date(e.mtimeMs).toUTCString());
    const type = contentType(file);
    if (compressible(type)) res.setHeader("Vary", "Accept-Encoding");
    if (notModified(req, e.etag, e.mtimeMs)) { res.writeHead(304); return res.end(); }
    return await sendBody(res, 200, { "Content-Type": type }, e.data, e);
  } catch {
    if (res.headersSent) return;
    return notFound(res);
  }
}

// ── Startup ───────────────────────────────────────────────────────────────────

const server = createServer((req, res) => {
  handler(req, res).catch(e => {
    console.error("[navidrome-wrapped] handler error:", e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end("Internal server error");
  });
});

loadFromDisk();
loadKnownUsers();
loadSnapshots();

findFreePort(PREFERRED_PORT).then((port) => {
  boundPort = port;
  server.listen(port, BIND_HOST, () => {
    if (port !== PREFERRED_PORT) {
      console.error(`*** WARNING: port ${PREFERRED_PORT} taken, using ${port} — update the plugin serviceUrl config to match ***`);
    }
    console.log(`navidrome-wrapped service listening on http://127.0.0.1:${port}`);
    console.log(`  Dashboard : http://127.0.0.1:${port}/`);
    console.log(`  Wrapped   : http://127.0.0.1:${port}/wrapped/<username>`);
    console.log(`  Health    : http://127.0.0.1:${port}/api/health`);
  });
});