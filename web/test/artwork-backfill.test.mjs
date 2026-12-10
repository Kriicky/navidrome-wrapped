// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
// Artwork backfill: /api/artwork/wanted lists the ids the UI shows that lack art (most played first),
// /api/artwork stores resolved covers (hard links for ids sharing one cover) and remembers misses.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { startService, postJson } from "./helpers.mjs";

const TOKEN = "t0ken-for-artwork-tests";
const auth = { Authorization: `Bearer ${TOKEN}` };
// 1x1 JPEG-ish bytes: only the magic number is checked.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3]).toString("base64");
let s;
const T0 = Date.UTC(2026, 5, 1, 12) / 1000;

before(async () => {
  s = await startService({ TOKEN, REQUIRE_LOGIN: "0" });
  const ev = (i, trackId, album, artist, albumId) => ({ username: "alice", trackId, title: "T" + trackId, album, artist, ...(albumId ? { albumId } : {}), durationSec: 200, counted: true, playedAt: T0 + i * 600 });
  const events = [
    ev(0, "t1", "Alb One", "Art A"), ev(1, "t1", "Alb One", "Art A"), ev(2, "t2", "Alb One", "Art A"),
    ev(3, "t3", "Alb Two", "Art B", "al2"),
  ];
  const r = await postJson(s.base, "/api/events", { events }, auth);
  assert.equal(r.status, 200);
});
after(() => s?.stop());

const wanted = async (limit = 50) => (await (await postJson(s.base, "/api/artwork/wanted", { user: "alice", limit }, auth)).json()).items;

test("wanted needs the bearer token", async () => {
  assert.equal((await postJson(s.base, "/api/artwork/wanted", { user: "alice" })).status, 401);
  assert.equal((await postJson(s.base, "/api/artwork", { items: [] })).status, 401);
});

test("wanted lists artist names, album keys (albumId || title) and track ids, most played first, each with a sample track", async () => {
  const items = await wanted();
  const ids = items.map((i) => `${i.kind}:${i.artId}`);
  assert.deepEqual(ids.slice(0, 2).sort(), ["album:Alb One", "artist:Art A"]);
  for (const k of ["track:t1", "track:t2", "track:t3", "album:al2", "artist:Art B"]) assert.ok(ids.includes(k), k);
  for (const i of items) assert.ok(i.trackId, "every item carries a sample track");
  assert.equal((await wanted(2)).length, 2, "limit is honoured");
});

test("stored covers are served, tracks reuse their album's cover via a link, misses are not asked again", async () => {
  let r = await (await postJson(s.base, "/api/artwork", { items: [{ ids: ["Alb One"], thumb: JPEG }, { ids: ["Art B"], thumb: null }, { ids: [], thumb: JPEG }] }, auth)).json();
  assert.deepEqual([r.stored, r.missed, r.rejected], [1, 1, 1]);
  const img = await fetch(`${s.base}/api/artwork/${encodeURIComponent("Alb One")}`);
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  const items = await wanted();
  const ids = items.map((i) => `${i.kind}:${i.artId}`);
  assert.ok(!ids.includes("album:Alb One") && !ids.includes("track:t1") && !ids.includes("track:t2"), "album stored → its tracks are linked, not wanted");
  assert.ok(!ids.includes("artist:Art B"), "a recorded miss is not asked for again");
  assert.equal((await fetch(`${s.base}/api/artwork/t1`)).headers.get("content-type"), "image/jpeg", "track served from the album's cover");
  // several ids in one item share one copy
  r = await (await postJson(s.base, "/api/artwork", { items: [{ ids: ["al2", "t3"], thumb: JPEG }] }, auth)).json();
  assert.equal(r.stored, 1);
  assert.equal((await fetch(`${s.base}/api/artwork/t3`)).headers.get("content-type"), "image/jpeg");
});

test("a non-image thumb is rejected, not stored", async () => {
  const r = await (await postJson(s.base, "/api/artwork", { items: [{ ids: ["Art A"], thumb: Buffer.from("<svg/>").toString("base64") }] }, auth)).json();
  assert.equal(r.rejected, 1);
  assert.equal((await fetch(`${s.base}/api/artwork/${encodeURIComponent("Art A")}`)).headers.get("content-type"), "image/svg+xml");
});

test("a miss retries with another sample track (newest first) before it is final", async () => {
  const ev = (i, trackId) => ({ username: "carol", trackId, title: trackId, album: "Re-ripped", artist: "Solo", durationSec: 200, counted: true, playedAt: T0 + 7200 + i * 600 });
  assert.equal((await postJson(s.base, "/api/events", { events: [ev(0, "old1"), ev(1, "new1")] }, auth)).status, 200);
  const w = async () => (await (await postJson(s.base, "/api/artwork/wanted", { user: "carol", limit: 50 }, auth)).json()).items.find((i) => i.kind === "album");
  let a = await w();
  assert.equal(a.trackId, "new1", "most recently played sample first");
  await postJson(s.base, "/api/artwork", { items: [{ ids: ["Re-ripped"], thumb: null }] }, auth);
  a = await w();
  assert.equal(a?.trackId, "old1", "after a miss the next sample is offered");
  await postJson(s.base, "/api/artwork", { items: [{ ids: ["Re-ripped"], thumb: null }] }, auth);
  assert.equal(await w(), undefined, "every sample failed: the miss is final");
});
