// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** stats-overlay.test.mjs — /api/stats overlays canonical topArtists/newArtists from records onto plugin snapshots. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, svc, base, ck;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
let n = 0;
const ev = (artist) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, trackId: "t" + ++n, title: "T" + n, artist, album: "Al", playedAt: T("2026-06-01T10:00:00Z") + n * 60 });

before(async () => {
  nd = await fakeNavidrome({ alice: "a" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  ck = (((await postJson(base, "/api/login", { username: "alice", password: "a" })).headers.get("set-cookie")) || "").split(";")[0];
  await ev("Lil Uzi Vert"); await ev("Lil Uzi Vert"); await ev("LIL UZI VERT");
  await ev("Lil Uzi Vert, Pharrell");
  await ev("Pharrell");
  await postJson(base, "/api/snapshot", { user: "alice", period: "2026", kind: "wrapped", json: {
    period: "2026", totalPlays: 99, totalListeningMs: 1, topTracks: [], topAlbums: [], topGenres: [],
    topArtists: [{ name: "LIL UZI VERT", plays: 3, artworkUrl: "/art/uzi", mbid: "m1" }, { name: "Lil Uzi Vert, Pharrell", plays: 1 }],
    hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0), longestStreakDays: 1, newArtists: [] } });
  await postJson(base, "/api/snapshot", { user: "alice", period: "2019", kind: "wrapped", json: {
    period: "2019", totalPlays: 5, topArtists: [{ name: "RAW NAME", plays: 5 }], topGenres: [], topTracks: [], topAlbums: [], newArtists: [] } });
});
after(() => { svc?.stop(); nd?.close(); });
const stats = (p) => fetch(`${base}/api/stats/alice/${p}`, { headers: { cookie: ck } }).then((r) => r.json());

test("topArtists in the snapshot are replaced by merged canonical credits; extras kept by canonical key", async () => {
  const w = (await stats("2026")).wrapped;
  assert.deepEqual(w.topArtists.map((a) => [a.name, a.plays]), [["Lil Uzi Vert", 4], ["Pharrell", 2]]);
  assert.equal(w.topArtists[0].artworkUrl, "/art/uzi");
  assert.equal(w.topArtists[0].mbid, "m1");
  assert.equal(w.topArtists[1].artworkUrl, undefined);
  assert.ok(w.overlaid.includes("topArtists"));
  assert.equal(w.totalPlays, 99); // other snapshot fields untouched
  assert.ok(w.newArtists.every((a) => a.name !== "LIL UZI VERT"));
});

test("no records for the period: snapshot served as-is", async () => {
  const w = (await stats("2019")).wrapped;
  assert.deepEqual(w.topArtists, [{ name: "RAW NAME", plays: 5 }]);
  assert.equal(w.overlaid, undefined);
});
