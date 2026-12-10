// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** genre.test.mjs — GET /api/genre/:name: gating, case-insensitive multi-genre matching, period filter, bad input. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, svc, base, aliceCookie, bobCookie;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {} });
const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });
const q = (name, extra = "") => `/api/genre/${encodeURIComponent(name)}?user=alice${extra}`;

before(async () => {
  nd = await fakeNavidrome({ alice: "a", bob: "b" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  const login = async (u, p) => cookieOf(await postJson(base, "/api/login", { username: u, password: p }));
  aliceCookie = await login("alice", "a");
  bobCookie = await login("bob", "b");
  await ev({ trackId: "g1", title: "Gone One", artist: "Ann", album: "A", genre: "Rock; Indie", playedAt: T("2026-11-10T08:30:00Z") });
  await ev({ trackId: "g1", title: "Gone One", artist: "Ann", album: "A", genre: "Rock; Indie", playedAt: T("2026-12-02T20:00:00Z") });
  await ev({ trackId: "g2", title: "Two", artist: "Bo", album: "B", genre: "rock", playedAt: T("2026-12-03T20:00:00Z"), playedMs: 30000 });
  await ev({ trackId: "g3", title: "Three", artist: "Cy", album: "C", genre: "Indie", playedAt: T("2026-12-04T20:00:00Z") });
  await ev({ trackId: "g4", title: "Old", artist: "Ann", album: "A", genre: "Rock", playedAt: T("2025-03-01T10:00:00Z") });
  await ev({ trackId: "g5", title: "Skipped", artist: "Ann", album: "A", genre: "Rock", counted: false, playedAt: T("2026-12-06T10:00:00Z") });
  await ev({ trackId: "g6", title: "Plain", artist: "Di", album: "D", playedAt: T("2026-12-07T10:00:00Z") });
  await postJson(base, "/api/event", { username: "bob", trackId: "b1", title: "B", artist: "Bob", genre: "Rock", playedAt: T("2026-12-01T00:00:00Z"), durationSec: 100 });
});
after(() => { svc?.stop(); nd?.close(); });

test("genre: case-insensitive match; multi-genre records count under each genre; only counted plays", async () => {
  const r = await get(q("ROCK"), aliceCookie);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.genre, "Rock"); // canonical (most frequent) spelling, not the query's
  // g1 x2 (2 min), g2 (0.5 min), g4 (1 min); the skipped play does not count
  assert.equal(d.totals.plays, 4);
  assert.equal(d.totals.minutes, 3.5);
  assert.deepEqual(d.tracks.map((t) => [t.trackId, t.plays, t.minutes]), [["g1", 2, 2], ["g4", 1, 1], ["g2", 1, 0.5]]);
  assert.deepEqual(d.tracks[0], { trackId: "g1", title: "Gone One", artist: "Ann", album: "A", albumId: null, plays: 2, minutes: 2 });
  assert.deepEqual(d.artists.map((a) => [a.name, a.plays, a.minutes]), [["Ann", 3, 3], ["Bo", 1, 0.5]]);
  assert.ok(d.monthly.length >= 1 && d.monthly.every((m) => /^\d{4}-\d{2}$/.test(m.month)));
  assert.ok(d.firstPlay <= d.lastPlay);
  // the multi-genre record also shows under its other genre
  const indie = await (await get(q("indie"), aliceCookie)).json();
  assert.equal(indie.genre, "Indie");
  assert.equal(indie.totals.plays, 3);
  assert.deepEqual(indie.tracks.map((t) => t.trackId), ["g1", "g3"]);
  // "Rock; Indie" is not itself a genre
  assert.equal((await get(q("Rock; Indie"), aliceCookie)).status, 400);
});

test("genre: rank among genres, share, period filter", async () => {
  const all = await (await get(q("Rock"), aliceCookie)).json();
  assert.equal(all.rank, 1); // Rock 4 plays vs Indie 3
  assert.equal(all.genreCount, 2);
  const y = await (await get(q("rock", "&period=2026"), aliceCookie)).json();
  assert.equal(y.totals.plays, 3);
  assert.equal(y.totals.minutes, 2.5);
  assert.deepEqual(y.tracks.map((t) => t.trackId), ["g1", "g2"]);
  assert.equal(y.rank, 2); // 2026: Indie 3 plays, Rock 3 plays: tie → name asc puts "indie" first
  const m = await (await get(q("Rock", "&period=2026-12"), aliceCookie)).json();
  assert.equal(m.totals.plays, 2);
  assert.ok(m.totals.share > 0 && m.totals.share < 1);
});

test("genre: unknown genre / empty period → 200 with zeros; bad input → 400", async () => {
  const d = await (await get(q("Polka"), aliceCookie)).json();
  assert.equal(d.totals.plays, 0); assert.equal(d.totals.minutes, 0);
  assert.deepEqual(d.tracks, []); assert.deepEqual(d.artists, []); assert.equal(d.rank, null);
  assert.equal(d.genre, "Polka");
  const empty = await get(q("Rock", "&period=2019"), aliceCookie);
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).totals.plays, 0);
  assert.equal((await get(q("Rock", "&period=nonsense"), aliceCookie)).status, 400);
  assert.equal((await get(`/api/genre/${encodeURIComponent("  ")}?user=alice`, aliceCookie)).status, 400);
  assert.equal((await get(`/api/genre/%E0%A4%A?user=alice`, aliceCookie)).status, 400);
  assert.equal((await get(q("x".repeat(600)), aliceCookie)).status, 400);
});

test("genre: session gate (no cookie 401, other user's cookie 403)", async () => {
  assert.equal((await get(q("Rock"))).status, 401);
  assert.equal((await get(q("Rock"), bobCookie)).status, 403);
  const own = await (await get(`/api/genre/Rock?user=bob`, bobCookie)).json();
  assert.equal(own.totals.plays, 1);
});
