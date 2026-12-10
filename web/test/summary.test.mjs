// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** summary.test.mjs — "All time" headline numbers are computed from the stored records, not the newest year snapshot. */
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson, seedAllTime, ALLTIME_EVENTS as EVENTS, ALLTIME_D0 } from "./helpers.mjs";

const DAY = 86400;

const stops = [];
after(() => stops.forEach((f) => { try { f(); } catch { /* already down */ } }));
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

const D0 = ALLTIME_D0;

let nd, s;
before(async () => {
  nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
  s = await startService({ NAVIDROME_URL: nd.url });
  stops.push(s.stop, nd.close);
  await postJson(s.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }] });
  await seedAllTime(s.base);
});
const login = async (u) => cookieOf(await postJson(s.base, "/api/login", { username: u, password: "pw-" + u }));

test("/api/summary/:user/all totals equal the sum over the records, not the newest year snapshot", async () => {
  const cookie = await login("alice");
  const all = await (await fetch(`${s.base}/api/summary/alice/all`, { headers: { cookie } })).json();
  assert.equal(all.period, "all");
  assert.equal(all.totalPlays, 4, "uncounted play excluded");
  assert.equal(all.totalListeningMs, (180 + 120 + 180 + 60) * 1000, "playedMs wins over durationSec");
  assert.equal(all.totalMinutes, 9);
  assert.equal(all.longestStreakDays, 3);
  assert.equal(all.currentStreakDays, 1, "last run is the lone 2026 day");
  assert.equal(all.firstPlayOfPeriod.title, "A");
  assert.equal(all.firstPlayOfPeriod.playedAt, D0);
  assert.equal(all.firstRecordAt, D0);
  assert.equal(all.recordsCapped, false);
  assert.equal(all.topArtists[0].name, "X"); assert.equal(all.topArtists[0].plays, 3);
  assert.deepEqual(all.topGenres, [{ name: "rock", plays: 2 }]);
  assert.equal(all.hourHistogram.reduce((a, b) => a + b, 0), 4);
  assert.equal(all.minutesByMonth.reduce((a, b) => a + b, 0), 3 + 2 + 3 + 1);
  assert.deepEqual(all.newArtists.map((a) => a.name), ["X", "Y", "Z"], "new artists use ALL records, counted or not");
  // the newest year snapshot says something different, so the old behaviour would have been wrong
  const snap = (await (await fetch(`${s.base}/api/stats/alice/2026`, { headers: { cookie } })).json()).wrapped;
  assert.notEqual(all.totalPlays, snap.totalPlays);
  assert.notEqual(all.totalListeningMs, snap.totalListeningMs);
  assert.notEqual(all.longestStreakDays, snap.longestStreakDays);
});

test("/api/summary also computes bounded periods (year) and rejects bad ones", async () => {
  const cookie = await login("alice");
  const y = await (await fetch(`${s.base}/api/summary/alice/2026`, { headers: { cookie } })).json();
  assert.equal(y.totalPlays, 1); assert.equal(y.totalMinutes, 1); assert.equal(y.longestStreakDays, 1);
  assert.deepEqual(y.newArtists, [], "X's first play was in 2023");
  const y23 = await (await fetch(`${s.base}/api/summary/alice/2023-11`, { headers: { cookie } })).json();
  assert.equal(y23.totalPlays, 3); assert.equal(y23.longestStreakDays, 3);
  assert.equal((await fetch(`${s.base}/api/summary/alice/nonsense`, { headers: { cookie } })).status, 400);
  const empty = await (await fetch(`${s.base}/api/summary/alice/1999`, { headers: { cookie } })).json();
  assert.equal(empty.totalPlays, 0); assert.equal(empty.firstPlayOfPeriod, undefined);
});

test("/api/summary keeps the session gate: 401 signed out, 403 for another user", async () => {
  assert.equal((await fetch(`${s.base}/api/summary/alice/all`)).status, 401);
  const bob = await login("bob");
  assert.equal((await fetch(`${s.base}/api/summary/alice/all`, { headers: { cookie: bob } })).status, 403);
  assert.equal((await fetch(`${s.base}/api/summary/bob/all`, { headers: { cookie: bob } })).status, 200);
});

test("when MAX_EVENTS_PER_USER has pruned history, the summary says so", async () => {
  const c = await startService({ REQUIRE_LOGIN: "0", MAX_EVENTS_PER_USER: "3" });
  stops.push(c.stop);
  for (const e of EVENTS.slice(0, 4)) await postJson(c.base, "/api/event", { username: "alice", ...e });
  const r = await (await fetch(`${c.base}/api/summary/alice/all`)).json();
  assert.equal(r.recordsCapped, true);
  assert.equal(r.firstRecordAt, D0 + DAY, "oldest surviving record, not the pruned one");
});
