// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** detail-rank.test.mjs — rank / artistCount / firstPlay / lastPlay on artist & album detail, plus robustness. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, svc, base, ck, bobCk;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {} });
const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });
const art = (name, p = "") => get(`/api/artist/${encodeURIComponent(name)}?user=alice${p}`, ck).then((r) => r.json());

before(async () => {
  nd = await fakeNavidrome({ alice: "a", bob: "b" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  ck = cookieOf(await postJson(base, "/api/login", { username: "alice", password: "a" }));
  bobCk = cookieOf(await postJson(base, "/api/login", { username: "bob", password: "b" }));
  // Top: 3 plays (2026-12), Mid & Alpha: 2 plays each (tie -> name asc), Low: 1 play in 2025 only, Ghost: uncounted only
  for (const d of ["02", "03", "04"]) await ev({ trackId: "a" + d, title: "A", artist: "Top", album: "TA", playedAt: T(`2026-12-${d}T10:00:00Z`) });
  for (const d of ["02", "05"]) await ev({ trackId: "m" + d, title: "M", artist: "Mid", album: "MA", playedAt: T(`2026-12-${d}T10:00:00Z`) });
  for (const d of ["03", "06"]) await ev({ trackId: "p" + d, title: "P", artist: "Alpha", album: "PA", playedAt: T(`2026-12-${d}T10:00:00Z`) });
  await ev({ trackId: "l1", title: "L", artist: "Low", album: "LA", playedAt: T("2025-05-05T10:00:00Z") });
  await ev({ trackId: "g1", title: "G", artist: "Ghost", album: "GA", counted: false, playedAt: T("2026-12-07T10:00:00Z") });
});
after(() => { svc?.stop(); nd?.close(); });

test("artist rank / artistCount / first / last, ties broken by name", async () => {
  const top = await art("Top");
  assert.equal(top.rank, 1);
  assert.equal(top.artistCount, 4); // Ghost has no counted plays
  assert.equal(top.firstPlay, T("2026-12-02T10:00:00Z"));
  assert.equal(top.lastPlay, T("2026-12-04T10:00:00Z"));
  assert.equal((await art("Alpha")).rank, 2);
  assert.equal((await art("Mid")).rank, 3);
  assert.equal((await art("Low")).rank, 4);
});

test("rank respects the period", async () => {
  const d = await art("Mid", "&period=2026");
  assert.equal(d.rank, 3); // Top 3, Alpha 2 (tie, name asc), Mid 2; Low (2025) excluded
  assert.equal(d.artistCount, 3);
  const w = await art("Low", "&period=2025");
  assert.equal(w.rank, 1);
  assert.equal(w.artistCount, 1);
  assert.equal(w.firstPlay, T("2025-05-05T10:00:00Z"));
  const wk = await art("Top", "&period=2026-W49"); // Nov 30 - Dec 6
  assert.equal(wk.lastPlay, T("2026-12-04T10:00:00Z"));
});

test("zero plays in period / uncounted only / unknown: 200 with null rank and dates", async () => {
  for (const [n, p] of [["Low", "&period=2026"], ["Ghost", ""], ["Nobody", ""]]) {
    const r = await get(`/api/artist/${encodeURIComponent(n)}?user=alice${p}`, ck);
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.rank, null);
    assert.equal(d.firstPlay, null);
    assert.equal(d.lastPlay, null);
    assert.equal(d.totals.plays, 0);
  }
  assert.equal((await art("Low", "&period=2026")).artistCount, 3);
});

test("album rank / albumCount / first / last", async () => {
  const d = await (await get(`/api/album/TA?user=alice`, ck)).json();
  assert.equal(d.rank, 1);
  assert.equal(d.albumCount, 4);
  assert.equal(d.firstPlay, T("2026-12-02T10:00:00Z"));
  assert.equal(d.lastPlay, T("2026-12-04T10:00:00Z"));
  const none = await (await get(`/api/album/nope?user=alice`, ck)).json();
  assert.equal(none.rank, null);
  assert.equal(none.firstPlay, null);
});

test("session gating unchanged and robustness", async () => {
  assert.equal((await get(`/api/artist/Top?user=alice`)).status, 401);
  assert.equal((await get(`/api/artist/Top?user=alice`, bobCk)).status, 403);
  assert.equal((await get(`/api/album/TA?user=alice`, bobCk)).status, 403);
  for (const k of ["artist", "album", "track"]) {
    assert.equal((await get(`/api/${k}/%E0%A4%A?user=alice`, ck)).status, 400);
    assert.equal((await get(`/api/${k}/${"x".repeat(5000)}?user=alice`, ck)).status, 400);
    assert.equal((await get(`/api/${k}/x?user=alice&period=2026-W99`, ck)).status, 400);
    assert.equal((await get(`/api/${k}/x?user=alice&period=${"9".repeat(3000)}`, ck)).status, 400);
  }
  // artwork: traversal-looking ids never escape or 500
  for (const id of ["..%2F..%2Fetc%2Fpasswd", "%2e%2e", "a%00b", "%E0%A4%A"]) {
    const r = await get(`/api/artwork/${id}`);
    assert.ok([200, 400, 404].includes(r.status), id + " -> " + r.status);
  }
});
