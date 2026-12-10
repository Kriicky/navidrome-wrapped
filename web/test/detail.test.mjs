// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** detail.test.mjs — artist/album/track detail endpoints, artwork, period filter. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, svc, base, aliceCookie, bobCookie, emptyCookie;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {} });
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });

before(async () => {
  nd = await fakeNavidrome({ alice: "a", bob: "b", empty: "e" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  const login = async (u, p) => cookieOf(await postJson(base, "/api/login", { username: u, password: p }));
  aliceCookie = await login("alice", "a");
  bobCookie = await login("bob", "b");
  emptyCookie = await login("empty", "e");
  // Artist "Foo & Bar" (new-style records with albumId/albumTrackCount/year)
  await ev({ trackId: "t1", title: "One", artist: "Foo & Bar", album: "First", albumId: "al1", albumTrackCount: 10, albumYear: 2020, playedAt: T("2026-11-10T08:30:00Z") });
  await ev({ trackId: "t1", title: "One", artist: "Foo & Bar", album: "First", albumId: "al1", albumTrackCount: 10, albumYear: 2020, playedAt: T("2026-12-02T20:00:00Z") });
  await ev({ trackId: "t2", title: "Two", artist: "Foo & Bar", album: "First", albumId: "al1", albumTrackCount: 10, albumYear: 2020, playedAt: T("2026-12-03T20:00:00Z"), playedMs: 30000 });
  // outside the 2026 period
  await ev({ trackId: "t3", title: "Old", artist: "Foo & Bar", album: "Ancient", albumId: "al0", playedAt: T("2025-03-01T10:00:00Z") });
  // old-style record: no albumId / albumTrackCount / year
  await ev({ trackId: "t4", title: "Legacy", artist: "Foo & Bar", album: "Legacy LP", playedAt: T("2026-12-04T10:00:00Z") });
  // another artist, and a not-counted play (0 minutes, not a play)
  await ev({ trackId: "t5", title: "Other", artist: "Zed", album: "Z", playedAt: T("2026-12-05T10:00:00Z") });
  await ev({ trackId: "t6", title: "Skipped", artist: "Foo & Bar", album: "First", albumId: "al1", counted: false, playedAt: T("2026-12-06T10:00:00Z") });
  // bob
  await postJson(base, "/api/event", { username: "bob", trackId: "t1", title: "One", artist: "Foo & Bar", playedAt: T("2026-12-01T00:00:00Z"), durationSec: 100 });
  // thumb on t1
  await ev({ trackId: "t7", title: "Art", artist: "Zed", album: "Z", albumId: "alZ", playedAt: T("2026-12-07T10:00:00Z"), artworkThumb: JPEG.toString("base64") });
});
after(() => { svc?.stop(); nd?.close(); });

const q = (kind, id, extra = "") => `/api/${kind}/${encodeURIComponent(id)}?user=alice${extra}`;

test("artist: totals, tracks, albums, patterns (period=all, URL-escaped name)", async () => {
  const r = await get(q("artist", "Foo & Bar"), aliceCookie);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.artist, "Foo & Bar");
  // t1 x2 (2m) + t2 (0.5m) + t3 (1m) + t4 (1m) + t6 not counted (0) = 4.5 min; 5 counted plays
  assert.equal(d.totals.minutes, 4.5);
  assert.equal(d.totals.plays, 5);
  // all alice minutes = 4.5 + Zed (t5 1m + t7 1m) = 6.5
  assert.equal(d.totals.share, Math.round((4.5 / 6.5) * 10000) / 10000);
  assert.deepEqual(d.tracks[0], { trackId: "t1", title: "One", album: "First", albumId: "al1", plays: 2, minutes: 2 });
  const first = d.albums.find((a) => a.albumId === "al1");
  assert.deepEqual(first, { albumId: "al1", title: "First", year: 2020, tracksPlayed: 3, tracksTotal: 10, plays: 3, minutes: 2.5 });
  assert.equal(d.hourPattern.length, 24);
  assert.equal(d.weekdayPattern.length, 7);
  assert.equal(d.hourPattern.reduce((a, b) => a + b, 0).toFixed(2), "4.50");
  assert.ok(d.monthly.length >= 2 && d.monthly.length <= 12);
  assert.deepEqual(d.monthly.map((m) => m.month), d.monthly.map((m) => m.month).slice().sort());
});

test("artist: period filter excludes records outside the period; month & week", async () => {
  const y = await (await get(q("artist", "Foo & Bar", "&period=2026"), aliceCookie)).json();
  assert.equal(y.totals.minutes, 3.5);
  assert.ok(!y.tracks.some((t) => t.trackId === "t3"));
  assert.ok(!y.albums.some((a) => a.albumId === "al0"));
  const m = await (await get(q("artist", "Foo & Bar", "&period=2026-11"), aliceCookie)).json();
  assert.equal(m.totals.minutes, 1);
  assert.deepEqual(m.monthly, [{ month: "2026-11", minutes: 1 }]);
  // 2026-12-02 is Wednesday of ISO week 49 (Nov 30 – Dec 6)
  const w = await (await get(q("artist", "Foo & Bar", "&period=2026-W49"), aliceCookie)).json();
  assert.equal(w.totals.minutes, 2.5);
  assert.equal((await get(q("artist", "Foo & Bar", "&period=nonsense"), aliceCookie)).status, 400);
  assert.equal((await get(q("artist", "Foo & Bar", "&period=2026-13"), aliceCookie)).status, 400);
});

test("old records: no albumId/albumTrackCount → group by album name, tracksTotal null", async () => {
  const d = await (await get(q("artist", "Foo & Bar"), aliceCookie)).json();
  const legacy = d.albums.find((a) => a.title === "Legacy LP");
  assert.deepEqual(legacy, { albumId: null, title: "Legacy LP", year: null, tracksPlayed: 1, tracksTotal: null, plays: 1, minutes: 1 });
  const a = await (await get(q("album", "Legacy LP"), aliceCookie)).json();
  assert.equal(a.album.title, "Legacy LP");
  assert.equal(a.album.tracksTotal, null);
  assert.equal(a.plays, 1);
});

test("album by albumId", async () => {
  const d = await (await get(q("album", "al1"), aliceCookie)).json();
  assert.deepEqual(d.album, { title: "First", year: 2020, artist: "Foo & Bar", tracksPlayed: 3, tracksTotal: 10 });
  assert.equal(d.plays, 3);
  assert.equal(d.minutes, 2.5);
  assert.equal(d.tracks[0].title, "One");
  assert.equal(d.tracks[0].plays, 2);
});

test("track detail: plays, minutes, first/last", async () => {
  const d = await (await get(q("track", "t1"), aliceCookie)).json();
  assert.deepEqual(d.track, { title: "One", album: "First", artist: "Foo & Bar" });
  assert.equal(d.plays, 2);
  assert.equal(d.minutes, 2);
  assert.equal(d.firstPlay, T("2026-11-10T08:30:00Z"));
  assert.equal(d.lastPlay, T("2026-12-02T20:00:00Z"));
});

test("minutes use the shared rule, not plays × length (playedMs 30s counts 0.5)", async () => {
  const d = await (await get(q("track", "t2"), aliceCookie)).json();
  assert.equal(d.minutes, 0.5);
  const s = await (await get(q("track", "t6"), aliceCookie)).json();
  assert.equal(s.minutes, 0);
  assert.equal(s.plays, 0);
});

test("session gate: no cookie → 401, other user's cookie → 403, own data only", async () => {
  for (const k of ["artist", "album", "track"]) {
    assert.equal((await get(q(k, "x"))).status, 401);
    assert.equal((await get(q(k, "x"), bobCookie)).status, 403);
  }
  // bob asking for bob gets bob's data only
  // (bob has one "Foo & Bar" play: too rare to be an allowlisted whole name, so it credits Foo and Bar separately)
  const d = await (await get(`/api/artist/${encodeURIComponent("Foo")}?user=bob`, bobCookie)).json();
  assert.equal(d.totals.plays, 1);
  assert.equal(d.totals.minutes, 1.67);
  // omitted ?user= defaults to the session user
  const own = await (await get(`/api/track/t1`, bobCookie)).json();
  assert.equal(own.plays, 1);
});

test("user with 0 plays / unknown ids → empty arrays, no crash", async () => {
  const r = await get(`/api/artist/Nobody?user=empty`, emptyCookie);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual(d.totals, { minutes: 0, plays: 0, share: 0 });
  assert.deepEqual(d.tracks, []);
  assert.deepEqual(d.albums, []);
  assert.deepEqual(d.monthly, []);
  assert.equal(d.hourPattern.length, 24);
  const a = await (await get(`/api/album/none?user=empty`, emptyCookie)).json();
  assert.deepEqual(a.tracks, []);
  assert.equal(a.plays, 0);
  const t = await (await get(`/api/track/none?user=empty`, emptyCookie)).json();
  assert.equal(t.track, null);
  assert.equal(t.firstPlay, null);
  assert.equal((await get(`/api/artist/%E0%A4%A?user=empty`, emptyCookie)).status, 400);
});

test("artwork: serves a pushed thumb (by trackId and albumId), placeholder otherwise", async () => {
  const r = await get("/api/artwork/t7");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), JPEG);
  const byAlbum = await get("/api/artwork/alZ");
  assert.equal(byAlbum.headers.get("content-type"), "image/jpeg");
  const p = await get("/api/artwork/nothing?name=%3Cscript%3E");
  assert.equal(p.status, 200);
  assert.equal(p.headers.get("content-type"), "image/svg+xml");
  const svg = await p.text();
  assert.match(svg, /<svg/);
  assert.ok(!svg.includes("<script"), "letter must be escaped");
  assert.match(svg, /&lt;/);
});

test("artwork: traversal ids are inert; bad thumbs are ignored without failing the event", async () => {
  for (const id of ["..%2F..%2Fevents.jsonl", "%2e%2e", "..%5Cx"]) {
    const r = await get(`/api/artwork/${id}`);
    assert.ok(r.status === 200 || r.status === 400 || r.status === 404);
    assert.notEqual(r.headers.get("content-type"), "application/octet-stream");
    assert.ok(!(await r.text()).includes("trackId"), "must not leak events.jsonl");
  }
  for (const bad of ["not base64!!", "AAAA", "", 123, { a: 1 }, Buffer.alloc(70000, 0xff).toString("base64")]) {
    const r = await ev({ trackId: "bad" + Math.random().toString(36).slice(2, 6), title: "x", artist: "Q", playedAt: T("2026-12-08T00:00:00Z"), artworkThumb: bad });
    assert.equal(r.status, 200);
  }
  // an id containing "/" is hashed on disk (no nested path), and still round-trips
  await ev({ trackId: "a/../b", title: "x", artist: "Q", playedAt: T("2026-12-08T00:00:00Z"), artworkThumb: JPEG.toString("base64") });
  const r = await get("/api/artwork/" + encodeURIComponent("a/../b"));
  assert.equal(r.headers.get("content-type"), "image/jpeg");
});

test("artworkThumb is not persisted in the event record", async () => {
  const evs = await (await get("/api/events/alice", aliceCookie)).json();
  assert.ok(evs.every((e) => !("artworkThumb" in e)));
  assert.ok(evs.some((e) => e.albumId === "al1" && e.albumTrackCount === 10 && e.albumYear === 2020));
});
