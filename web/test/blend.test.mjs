// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** blend.test.mjs — score maths (blend.mjs) and GET /api/blend (auth, periods, merging of artist spellings). */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { summarize, computeBlend, overlapScore, MIN_GENRE_PLAYS } from "../blend.mjs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

// ── unit ─────────────────────────────────────────────────────────────────────
const credits = (r) => (r.artist ? [{ key: r.artist.toLowerCase(), name: r.artist }] : []);
const genreKeys = (r) => (r.genre ? [{ key: r.genre.toLowerCase(), name: r.genre }] : []);
const mk = (user, list) => ({ user, summary: summarize(list.map(([artist, trackId, genre], i) => ({ artist, trackId, title: "T" + trackId, genre, playedAt: i })), credits, genreKeys) });
const rep = (n, ...r) => Array.from({ length: n }, () => r);

test("identical tastes score 100, even with very different play counts", () => {
  const A = mk("a", [...rep(100, "X", "1"), ...rep(50, "Y", "2")]);
  const B = mk("b", [...rep(10, "X", "1"), ...rep(5, "Y", "2")]);
  assert.equal(computeBlend(A, B).score, 100);
});

test("no artist in common scores 0; empty side gives a null score", () => {
  const out = computeBlend(mk("a", rep(5, "X", "1")), mk("b", rep(5, "Y", "2")));
  assert.equal(out.score, 0);
  assert.equal(out.sharedArtists.length, 0);
  assert.equal(computeBlend(mk("a", []), mk("b", rep(5, "Y", "2"))).score, null);
});

test("score is the Bhattacharyya coefficient of artist shares", () => {
  // a: X 50% Y 50%; b: X 25% Z 75%  ->  sqrt(.5*.25)=0.3536 -> 35
  const A = mk("a", [...rep(5, "X", "1"), ...rep(5, "Y", "2")]);
  const B = mk("b", [...rep(1, "X", "1"), ...rep(3, "Z", "3")]);
  assert.equal(computeBlend(A, B).score, 35);
  assert.ok(Math.abs(overlapScore(A.summary.artists, B.summary.artists, 10, 4) - 0.35355) < 1e-4);
  assert.equal(computeBlend(A, B).score, computeBlend(B, A).score, "symmetric");
});

test("shared artists carry both play counts; only-lists need MIN_ONLY plays and no play on the other side", () => {
  const A = mk("a", [...rep(9, "X", "1"), ...rep(6, "Solo", "5"), ...rep(2, "Rare", "6"), ...rep(4, "Y", "2")]);
  const B = mk("b", [...rep(3, "X", "1"), ...rep(1, "Rare", "6"), ...rep(8, "Mine", "7")]);
  const out = computeBlend(A, B, { viewer: "a" });
  assert.deepEqual(out.sharedArtists.map((s) => [s.name, s.a, s.b]), [["X", 9, 3], ["Rare", 2, 1]]);
  assert.deepEqual(out.onlyA.map((s) => s.name), ["Solo", "Y"]);
  assert.deepEqual(out.onlyB.map((s) => s.name), ["Mine"]);
  // previews: only tracks in the viewer's own history
  assert.equal(out.onlyA[0].playable, true);
  assert.equal(out.onlyB[0].playable, false);
  assert.equal(out.sharedTracks[0].trackId, "1");
  assert.equal(out.sharedTracks[0].playable, true);
  assert.equal(computeBlend(A, B).sharedTracks[0].playable, false, "no viewer, no previews");
});

test("genres: only reported when both sides have enough tagged plays", () => {
  const few = mk("a", rep(5, "X", "1", "Rock"));
  assert.equal(computeBlend(few, few).genre.available, false);
  const n = MIN_GENRE_PLAYS;
  const A = mk("a", [...rep(n, "X", "1", "Rock"), ...rep(n, "Y", "2", "Jazz"), ...rep(10, "Z", "3")]);
  const B = mk("b", [...rep(n, "X", "1", "rock"), ...rep(n, "Q", "9", "Folk")]);
  const g = computeBlend(A, B).genre;
  assert.equal(g.available, true);
  assert.deepEqual(g.shared.map((x) => x.name), ["Rock"]);
  assert.equal(g.score, 50);
});

// ── endpoint ─────────────────────────────────────────────────────────────────
let nd, svc, base;
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ev = (username, artist, n, trackId, at, extra = {}) =>
  Array.from({ length: n }, (_, i) => ({ username, trackId, title: "Song " + trackId, artist, album: "Al", durationSec: 200, playedAt: T(at) + i * 300, ...extra }));

before(async () => {
  nd = await fakeNavidrome({ carol: "pw-c", dave: "pw-d", mallory: "pw-m" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "blend-secret", TZ: "UTC" });
  base = svc.base;
  const events = [
    // dave: "Lil Uzi Vert" in two spellings + a joint credit; carol: lower-case spelling
    ...ev("dave", "LIL UZI VERT", 6, "u1", "2026-03-01T10:00:00Z"),
    ...ev("dave", "Lil Uzi Vert", 4, "u1", "2026-03-02T10:00:00Z"),
    ...ev("dave", "Playboi Carti, Lil Uzi Vert", 3, "u2", "2026-03-03T10:00:00Z"),
    ...ev("dave", "Only Dave", 8, "f1", "2026-04-01T10:00:00Z"),
    ...ev("carol", "lil uzi vert", 5, "u1", "2026-03-05T10:00:00Z"),
    ...ev("carol", "Only Carol", 7, "k1", "2026-04-01T10:00:00Z"),
    ...ev("mallory", "Only Dave", 5, "f1", "2026-04-01T10:00:00Z"),
  ];
  const res = await postJson(base, "/api/events", { events });
  assert.equal(res.status, 200);
});
after(() => { svc?.stop(); nd?.close(); });

const login = async (u) => cookieOf(await postJson(base, "/api/login", { username: u, password: "pw-" + u[0] }));
const blend = (q, cookie) => fetch(`${base}/api/blend?${q}`, { headers: cookie ? { cookie } : {} });

test("blend: 401 signed out, 403 for a third user, 400 for bad input", async () => {
  assert.equal((await blend("a=carol&b=dave")).status, 401);
  const mal = await login("mallory");
  assert.equal((await blend("a=carol&b=dave", mal)).status, 403);
  assert.equal((await blend("a=dave&b=carol", mal)).status, 403);
  const k = await login("carol");
  assert.equal((await blend("a=carol", k)).status, 400);
  assert.equal((await blend("a=carol&b=carol", k)).status, 400);
  assert.equal((await blend("a=carol&b=dave&period=nope", k)).status, 400);
  assert.equal((await blend("a=carol&b=nobody", k)).status, 404);
});

test("blend: either participant sees it; spellings and joint credits merge; previews follow the viewer", async () => {
  const k = await login("carol"), f = await login("dave");
  const rk = await blend("a=carol&b=dave", k);
  assert.equal(rk.status, 200);
  assert.match(rk.headers.get("cache-control"), /private/);
  const d = await rk.json();
  assert.equal(d.a.user, "carol");
  const uzi = d.sharedArtists.find((s) => s.name.toLowerCase() === "lil uzi vert");
  assert.ok(uzi, "case variants are one artist");
  assert.equal(uzi.a, 5);
  assert.equal(uzi.b, 13, "6 + 4 + 3 joint-credit plays");
  assert.equal(d.sharedArtists.length, 1);
  assert.ok(d.score > 0 && d.score < 100);
  assert.equal(d.onlyA[0].name, "Only Carol");
  assert.equal(d.onlyB.map((x) => x.name).includes("Only Dave"), true);
  assert.equal(d.onlyB.map((x) => x.name).includes("Playboi Carti"), true);
  assert.equal(d.sharedTracks[0].trackId, "u1");
  assert.equal(d.onlyA[0].playable, true);
  assert.equal(d.onlyB[0].playable, false, "viewer cannot preview the other's tracks");
  assert.equal(d.genre.available, false);
  // the other participant, reversed order
  const rf = await (await blend("a=dave&b=carol", f)).json();
  assert.equal(rf.score, d.score);
  assert.equal(rf.onlyA[0].playable, true);
});

test("blend: period filters both sides; no raw records or ids of third parties leak", async () => {
  const k = await login("carol");
  const apr = await (await blend("a=carol&b=dave&period=2026-04", k)).json();
  assert.equal(apr.score, 0);
  assert.equal(apr.sharedArtists.length, 0);
  const text = JSON.stringify(await (await blend("a=carol&b=dave", k)).json());
  assert.ok(!text.includes("mallory"));
  assert.ok(!text.includes("playedAt"));
});
