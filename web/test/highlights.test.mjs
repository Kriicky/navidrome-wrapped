// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * highlights.test.mjs — GET /api/highlights/:user/:period and GET /api/periods/:user (the dashboard cards, aggregated
 * server-side), response compression, ETag/304, and a 15k-record performance budget.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { gunzipSync, inflateSync } from "node:zlib";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const T = (s) => Math.floor(Date.parse(s) / 1000);
const stops = [];
after(() => stops.forEach((f) => { try { f(); } catch { /* already down */ } }));
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

/** Raw GET/HEAD (no automatic decoding), so Content-Encoding is observable. */
function raw(base, path, { headers = {}, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const req = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end();
  });
}

// Hand-built fixture for "hana" (UTC):
//   2026-11: t1 "Song One" (Aurora / Alb1) x3 on Nov 3, 3 min each        = 9 min, 3 plays
//            t2 "Song Two" (Aurora / Alb2) Nov 4, 2 min                    = 2 min
//            t3 "Other"    (Bee / Bee1)    Nov 4, 10 min                   = 10 min
//            t4 "Skip"     (Cee)           Nov 6, counted:false            = ignored
//   2026-10: t1 x2 (Oct 10), 3 min each                                    = 6 min, 2 plays
//   2025-12: t1 x1 (Dec 15), no playedMs, durationSec 200                  = 200 s
const MIN = 60000;
const rec = (trackId, title, artist, album, albumId, when, ms, extra = {}) =>
  ({ username: "hana", trackId, title, artist, album, albumId, genre: extra.genre ?? "rock", durationSec: 400, playedMs: ms, counted: true, playedAt: T(when), ...extra });
const FIXTURE = [
  rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T10:00:00Z", 3 * MIN),
  rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T11:00:00Z", 3 * MIN),
  rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T12:00:00Z", 3 * MIN),
  rec("t2", "Song Two", "Aurora", "Alb2", "al2", "2026-11-04T10:00:00Z", 2 * MIN, { genre: "pop" }),
  rec("t3", "Other", "Bee", "Bee1", "bee1", "2026-11-04T11:00:00Z", 10 * MIN),
  rec("t4", "Skip", "Cee", "Cee1", "cee1", "2026-11-06T09:00:00Z", 5 * MIN, { counted: false }),
  rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-10-10T10:00:00Z", 3 * MIN),
  rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-10-10T11:00:00Z", 3 * MIN),
  { ...rec("t1", "Song One", "Aurora", "Alb1", "al1", "2025-12-15T10:00:00Z", null), playedMs: undefined, durationSec: 200 },
];

let nd, s, hana, ivy, big;
const get = (path, cookie, headers = {}) => fetch(s.base + path, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
const hl = async (period, user = "hana", cookie = hana) => (await get(`/api/highlights/${user}/${period}`, cookie)).json();

before(async () => {
  nd = await fakeNavidrome({ hana: "pw-hana", ivy: "pw-ivy", big: "pw-big" });
  s = await startService({ NAVIDROME_URL: nd.url });
  stops.push(s.stop, nd.close);
  await postJson(s.base, "/api/users-list", { users: [{ username: "hana" }, { username: "ivy" }, { username: "big" }] });
  assert.equal((await postJson(s.base, "/api/events", { events: FIXTURE })).status, 200);
  await postJson(s.base, "/api/snapshot", { user: "hana", period: "2024", kind: "wrapped", json: { period: "2024", totalPlays: 1 } });
  const login = async (u) => cookieOf(await postJson(s.base, "/api/login", { username: u, password: "pw-" + u }));
  hana = await login("hana"); ivy = await login("ivy"); big = await login("big");
});

test("highlights for a month match the hand-computed fixture", async () => {
  const h = await hl("2026-11");
  assert.equal(h.period, "2026-11");
  assert.deepEqual(h.total, { plays: 5, ms: 21 * MIN }, "uncounted play excluded");
  // top lists: by minutes and by plays
  assert.deepEqual(h.lists.artists.minutes.map((a) => [a.name, a.plays, a.ms]), [["Aurora", 4, 11 * MIN], ["Bee", 1, 10 * MIN]]);
  assert.deepEqual(h.lists.artists.plays.map((a) => a.name), ["Aurora", "Bee"]);
  assert.deepEqual(h.lists.tracks.minutes.map((t) => t.id), ["t3", "t1", "t2"]);
  assert.deepEqual(h.lists.tracks.plays.map((t) => t.id), ["t1", "t2", "t3"], "plays desc, ties in first-played order");
  assert.deepEqual(h.lists.tracks.minutes[1], { id: "t1", name: "Song One", sub: "Aurora", plays: 3, ms: 9 * MIN });
  assert.deepEqual(h.lists.albums.minutes.map((a) => [a.id, a.name, a.sub, a.plays, a.ms]),
    [["bee1", "Bee1", "Bee", 1, 10 * MIN], ["al1", "Alb1", "Aurora", 3, 9 * MIN], ["al2", "Alb2", "Aurora", 1, 2 * MIN]]);
  assert.deepEqual(h.lists.genres.minutes.map((g) => [g.name, g.plays, g.ms]), [["rock", 4, 19 * MIN], ["pop", 1, 2 * MIN]]);
  // artist of the period = most minutes (Aurora, 11 > 10), with that artist's own top song and album
  assert.deepEqual(h.artist, { name: "Aurora", plays: 4, ms: 11 * MIN, song: { id: "t1", name: "Song One", plays: 3 }, album: { id: "al1", name: "Alb1", ms: 9 * MIN } });
  assert.deepEqual(h.obsession, { id: "t1", title: "Song One", artist: "Aurora", day: "2026-11-03", n: 3 });
  assert.deepEqual(h.previous, { period: "2026-10", label: "October", plays: 2, ms: 6 * MIN });
  assert.deepEqual(h.days, { "2026-11-03": 9, "2026-11-04": 12 }, "minutes per active day");
});

test("highlights totals equal /api/summary for the same period", async () => {
  for (const p of ["all", "2026", "2026-11", "2026-10", "2026-W45", "2025", "1999"]) {
    const sum = await (await get(`/api/summary/hana/${p}`, hana)).json();
    const h = await hl(p);
    assert.equal(h.total.plays, sum.totalPlays, p);
    assert.equal(h.total.ms, sum.totalListeningMs, p);
    if (sum.totalPlays) {
      assert.equal(h.lists.artists.plays[0].name, sum.topArtists[0].name, p + " top artist by plays");
      assert.equal(h.lists.tracks.plays[0].id, sum.topTracks[0].trackId, p + " top track by plays");
    } else assert.equal(h.lists, null);
  }
  // and the per-artist numbers match /api/artist for the same period
  const d = await (await get("/api/artist/Aurora?period=2026-11", hana)).json();
  const h = await hl("2026-11");
  assert.equal(h.artist.plays, d.totals.plays);
  assert.equal(Math.round(h.artist.ms / 600) / 100, d.totals.minutes);
});

test("highlights: year, week, empty and 'all' periods", async () => {
  const y = await hl("2026");
  assert.deepEqual(y.total, { plays: 7, ms: 27 * MIN });
  assert.deepEqual(y.previous, { period: "2025", label: "2025", plays: 1, ms: 200000 });
  assert.equal(y.days, null, "years have no daily timeline");
  const all = await hl("all");
  assert.equal(all.previous, null); assert.equal(all.days, null);
  assert.equal(all.total.plays, 8);
  const wk = await hl("2026-W45"); // Mon 2 Nov - Sun 8 Nov
  assert.equal(wk.total.plays, 5);
  assert.deepEqual(wk.previous, { period: "2026-W44", label: "week 44", plays: 0, ms: 0 });
  assert.deepEqual(Object.keys(wk.days), ["2026-11-03", "2026-11-04"]);
  const none = await hl("1999-05");
  assert.deepEqual(none.total, { plays: 0, ms: 0 });
  assert.equal(none.lists, null); assert.equal(none.artist, null); assert.equal(none.obsession, null);
  const jan = await hl("2026-01"); // previous month crosses the year: label carries the year
  assert.equal(jan.previous.label, "December 2025");
  assert.equal(jan.previous.period, "2025-12");
  // no obsession when nothing was played twice in one day
  assert.equal((await hl("2025")).obsession, null);
});

test("highlights: a user with no records gets an empty, valid answer", async () => {
  const h = await hl("2026", "ivy", ivy);
  assert.deepEqual(h.total, { plays: 0, ms: 0 });
});

test("highlights gating: 401 signed out, 403 other user, 400 bad period", async () => {
  assert.equal((await get("/api/highlights/hana/2026")).status, 401);
  assert.equal((await get("/api/highlights/hana/2026", ivy)).status, 403);
  assert.equal((await get("/api/periods/hana")).status, 401);
  assert.equal((await get("/api/periods/hana", ivy)).status, 403);
  for (const p of ["nonsense", "2026-13", "2026-W54", "2026-1", "ALL"]) {
    assert.equal((await get(`/api/highlights/hana/${p}`, hana)).status, 400, p);
  }
  assert.equal((await get("/api/highlights/hana/%E0%A4%A", hana)).status, 400);
  assert.equal((await get("/api/periods/%E0%A4%A", hana)).status, 400);
});

test("periods: years, months and weeks from records plus snapshots, newest first", async () => {
  const p = await (await get("/api/periods/hana", hana)).json();
  assert.deepEqual(p.years, ["2026", "2025", "2024"], "2024 comes from a snapshot only");
  assert.deepEqual(p.months, ["2026-11", "2026-10", "2025-12"]);
  assert.deepEqual(p.weeks, ["2026-W45", "2026-W41", "2025-W51"]);
  assert.equal(JSON.stringify(p).includes("Aurora"), false, "no record content");
  const e = await (await get("/api/periods/ivy", ivy)).json();
  assert.deepEqual([e.years, e.months, e.weeks], [[], [], []]);
});

test("ETag: 304 on a match, new tag after new data, gating still first", async () => {
  const r1 = await get("/api/highlights/hana/2026-11", hana);
  const tag = r1.headers.get("etag");
  assert.match(tag, /^W\//);
  assert.match(r1.headers.get("cache-control"), /private/);
  const r2 = await get("/api/highlights/hana/2026-11", hana, { "if-none-match": tag });
  assert.equal(r2.status, 304);
  assert.equal((await r2.text()), "");
  // signed-out / other user never get a 304 from a leaked tag
  assert.equal((await get("/api/highlights/hana/2026-11", null, { "if-none-match": tag })).status, 401);
  assert.equal((await get("/api/highlights/hana/2026-11", ivy, { "if-none-match": tag })).status, 403);
  // same for periods
  const p1 = await get("/api/periods/hana", hana);
  assert.equal((await get("/api/periods/hana", hana, { "if-none-match": p1.headers.get("etag") })).status, 304);
  // a new record changes the tag and the numbers
  await postJson(s.base, "/api/event", rec("t9", "Late", "Bee", "Bee1", "bee1", "2026-11-20T10:00:00Z", MIN));
  const r3 = await get("/api/highlights/hana/2026-11", hana, { "if-none-match": tag });
  assert.equal(r3.status, 200);
  assert.notEqual(r3.headers.get("etag"), tag);
  assert.equal((await r3.json()).total.plays, 6);
  const p3 = await (await get("/api/periods/hana", hana)).json();
  assert.ok(p3.weeks.includes("2026-W47"));
});

test("compression: gzip / deflate above 1 KB, none below, Vary set, identity otherwise", async () => {
  const plain = await raw(s.base, "/api/events/hana", { headers: { cookie: hana } });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.match(plain.headers.vary, /Accept-Encoding/i);
  assert.ok(plain.body.length > 1024);
  const gz = await raw(s.base, "/api/events/hana", { headers: { cookie: hana, "accept-encoding": "gzip, deflate" } });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.ok(gz.body.length < plain.body.length / 2);
  assert.equal(Number(gz.headers["content-length"]), gz.body.length);
  assert.deepEqual(JSON.parse(gunzipSync(gz.body)), JSON.parse(plain.body));
  const df = await raw(s.base, "/api/events/hana", { headers: { cookie: hana, "accept-encoding": "deflate" } });
  assert.equal(df.headers["content-encoding"], "deflate");
  assert.deepEqual(JSON.parse(inflateSync(df.body)), JSON.parse(plain.body));
  // q=0 refuses, * accepts
  assert.equal((await raw(s.base, "/api/events/hana", { headers: { cookie: hana, "accept-encoding": "gzip;q=0, deflate;q=0" } })).headers["content-encoding"], undefined);
  assert.equal((await raw(s.base, "/api/events/hana", { headers: { cookie: hana, "accept-encoding": "br, *" } })).headers["content-encoding"], "gzip");
  assert.equal((await raw(s.base, "/api/events/hana", { headers: { cookie: hana, "accept-encoding": "br" } })).headers["content-encoding"], undefined);
  // small JSON is left alone
  const small = await raw(s.base, "/api/session", { headers: { cookie: hana, "accept-encoding": "gzip" } });
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(JSON.parse(small.body).user, "hana");
  // error paths are plain and intact
  const e401 = await raw(s.base, "/api/events/hana", { headers: { "accept-encoding": "gzip" } });
  assert.equal(e401.status, 401); assert.equal(e401.body.toString(), "Login required");
  const e404 = await raw(s.base, "/nope.txt", { headers: { "accept-encoding": "gzip" } });
  assert.equal(e404.status, 404);
  // the aggregate endpoint decodes to the same JSON either way
  const hz = await raw(s.base, "/api/highlights/hana/all", { headers: { cookie: hana, "accept-encoding": "gzip" } });
  const hp = await raw(s.base, "/api/highlights/hana/all", { headers: { cookie: hana } });
  const body = hz.headers["content-encoding"] === "gzip" ? gunzipSync(hz.body) : hz.body;
  assert.deepEqual(JSON.parse(body), JSON.parse(hp.body));
});

test("static files: compressed text, ETag/Last-Modified 304, HEAD, traversal still 404", async () => {
  const gz = await raw(s.base, "/app.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.match(gz.headers.vary, /Accept-Encoding/i);
  assert.match(gz.headers["content-type"], /javascript/);
  const plain = await raw(s.base, "/app.js");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(gunzipSync(gz.body).toString(), plain.body.toString());
  assert.ok(gz.body.length < plain.body.length);
  const etag = gz.headers.etag, lm = gz.headers["last-modified"];
  assert.ok(etag && lm);
  assert.equal(plain.headers.etag, etag, "one weak tag for every encoding");
  // 304 for If-None-Match and for If-Modified-Since, with no body and security headers intact
  const nm = await raw(s.base, "/app.js", { headers: { "if-none-match": etag, "accept-encoding": "gzip" } });
  assert.equal(nm.status, 304); assert.equal(nm.body.length, 0);
  assert.ok(nm.headers["content-security-policy"]);
  assert.equal((await raw(s.base, "/app.js", { headers: { "if-modified-since": lm } })).status, 304);
  assert.equal((await raw(s.base, "/app.js", { headers: { "if-none-match": 'W/"stale"' } })).status, 200);
  // HEAD: headers only, same length as the GET
  const head = await raw(s.base, "/app.js", { method: "HEAD", headers: { "accept-encoding": "gzip" } });
  assert.equal(head.status, 200); assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers["content-length"]), gz.body.length);
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal((await raw(s.base, "/missing.js", { method: "HEAD" })).status, 404);
  // index and the Wrapped page still serve (directory + route paths)
  for (const p of ["/", "/wrapped", "/wrapped/hana"]) {
    const r = await raw(s.base, p, { headers: { "accept-encoding": "gzip" } });
    assert.equal(r.status, 200, p);
    assert.match(gunzipSync(r.body).toString(), /<!doctype html>/i);
  }
  assert.equal((await raw(s.base, "/..%2fserver.mjs")).status, 404);
});

// ── 15k records: latency and payload budget ───────────────────────────────────

test("15,000 records: highlights respond in < 100 ms and stay under 30 KB", async () => {
  const N = 15000, artists = 300, tracks = 2500;
  const start = T("2025-01-01T00:00:00Z");
  const genres = ["rock", "pop", "jazz", "electronic", "folk", "metal", "ambient", "hip hop"];
  const evs = Array.from({ length: N }, (_, i) => {
    const t = (i * 7919) % tracks, a = t % artists;
    return { username: "big", trackId: "trk-" + t, title: "A fairly long track title number " + t, artist: "Artist Name Number " + a,
      album: "Album " + (t % 700) + " (Deluxe Edition)", albumId: "alb-" + (t % 700), genre: genres[t % genres.length],
      durationSec: 150 + (t % 200), playedMs: 100000 + (i % 90) * 1000, counted: true, playedAt: start + i * 3500, source: "backfill" };
  });
  for (let i = 0; i < N; i += 500) assert.equal((await postJson(s.base, "/api/events", { events: evs.slice(i, i + 500) })).status, 200);
  const stats = {}, times = [];
  await (await get("/api/highlights/big/2025-01", big)).text(); // warm the connection and the JIT
  for (const p of ["all", "2025", "2026", "2025-06", "2025-W30"]) {
    const t0 = performance.now();
    const res = await get(`/api/highlights/big/${p}`, big);
    const body = await res.text();
    const ms = performance.now() - t0;
    assert.equal(res.status, 200);
    stats[p] = { ms: Math.round(ms), bytes: Buffer.byteLength(body) };
    times.push(ms);
    assert.ok(ms < 400, `${p}: ${ms.toFixed(1)} ms (cold, uncached; other test files share this CPU)`);
    assert.ok(Buffer.byteLength(body) < 30 * 1024, `${p}: ${Buffer.byteLength(body)} bytes`);
    // a repeat visit revalidates with a 304
    const t1 = performance.now();
    const again = await get(`/api/highlights/big/${p}`, big, { "if-none-match": res.headers.get("etag") });
    assert.equal(again.status, 304);
    assert.ok(performance.now() - t1 < 250);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[Math.floor(times.length / 2)] < 100, `median cold response ${times[Math.floor(times.length / 2)].toFixed(1)} ms`);
  const t0 = performance.now();
  const per = await (await get("/api/periods/big", big)).json();
  assert.ok(performance.now() - t0 < 250);
  assert.ok(per.years.includes("2025") && per.weeks.length > 50);
  const old = await get("/api/events/big", big);
  const oldBytes = (await old.arrayBuffer()).byteLength;
  const gz = await raw(s.base, "/api/events/big", { headers: { cookie: big, "accept-encoding": "gzip" } });
  console.log(`# 15k fixture: /api/events ${oldBytes} B (gzip ${gz.body.length} B); highlights ${JSON.stringify(stats)}; periods ${JSON.stringify(per).length} B`);
  assert.ok(gz.body.length < oldBytes / 3);
});
