// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * stats-computed.test.mjs — events.jsonl is the single source of truth: the dashboard/story find their periods through
 * /api/snapshots and load them from /api/stats, both derived from the records (no plugin snapshot push needed).
 * Also: the plugin outbox replays through POST /api/events; a replayed report upgrades a stored scrobble.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startService, postJson } from "./helpers.mjs";

let svc, base, auth;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const play = (o) => ({ username: "zed", durationSec: 120, counted: true, album: "Al", artist: "Band", ...o });

before(async () => {
  svc = await startService({ REQUIRE_LOGIN: "0", TOKEN: "tok" });
  base = svc.base;
  auth = { Authorization: "Bearer tok" };
  const evs = [
    play({ trackId: "a", title: "A", playedAt: T("2025-12-31T15:00:00Z"), playedMs: 120000 }),
    play({ trackId: "a", title: "A", playedAt: T("2026-06-01T15:00:00Z"), playedMs: 120000 }),
    play({ trackId: "b", title: "B", artist: "Other", playedAt: T("2026-06-02T15:00:00Z"), playedMs: 60000 }),
    play({ trackId: "c", title: "C", playedAt: T("2026-06-03T15:00:00Z"), counted: false }),
  ];
  assert.equal((await postJson(base, "/api/events", { events: evs }, auth)).status, 200);
});
after(() => svc?.stop());
const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

test("/api/snapshots lists one computed wrapped entry per year with counted plays", async () => {
  const { body } = await get("/api/snapshots");
  const mine = body.filter((k) => k.user === "zed").map((k) => `${k.period}:${k.kind}`).sort();
  assert.deepEqual(mine, ["2025:wrapped", "2026:wrapped"]);
});

test("/api/stats/:user/:year is the computed report (same numbers as /api/summary)", async () => {
  const st = (await get("/api/stats/zed/2026")).body.wrapped;
  assert.equal(st.totalPlays, 2, "the uncounted play is not a play");
  assert.equal(st.totalMinutes, 3);
  assert.deepEqual(st.topTracks.map((t) => [t.trackId, t.plays]), [["a", 1], ["b", 1]]);
  const sum = (await get("/api/summary/zed/2026")).body;
  assert.deepEqual({ ...st, generatedAt: 0 }, { ...sum, generatedAt: 0 });
});

test("/api/stats/:user/all-time is the whole history under the legacy `stats` kind", async () => {
  const r = await get("/api/stats/zed/all-time");
  assert.deepEqual(Object.keys(r.body), ["stats"]);
  assert.equal(r.body.stats.totalPlays, 3);
  assert.equal(r.body.stats.period, "all-time");
});

test("a period without plays is a 404, a user's periods come from the records", async () => {
  assert.equal((await get("/api/stats/zed/2024")).status, 404);
  assert.equal((await get("/api/stats/nobody/2026")).status, 404);
  assert.deepEqual((await get("/api/users/zed/periods")).body.periods, ["2026", "2025"]);
});

test("a stale pushed snapshot never overrides the records; it only serves a period with none", async () => {
  await postJson(base, "/api/snapshot", { user: "zed", period: "2026", kind: "wrapped", json: { period: "2026", totalPlays: 999 } }, auth);
  await postJson(base, "/api/snapshot", { user: "zed", period: "2019", kind: "wrapped", json: { period: "2019", totalPlays: 7 } }, auth);
  assert.equal((await get("/api/stats/zed/2026")).body.wrapped.totalPlays, 2);
  assert.equal((await get("/api/stats/zed/2019")).body.wrapped.totalPlays, 7);
  assert.deepEqual((await get("/api/users/zed/periods")).body.periods, ["2026", "2025", "2019"]);
});

test("new plays show up in the reports at once (no rebuild step)", async () => {
  const before = (await get("/api/stats/zed/2026")).body.wrapped.totalPlays;
  assert.equal((await postJson(base, "/api/event", play({ trackId: "d", title: "D", playedAt: T("2026-06-04T15:00:00Z") }), auth)).status, 200);
  assert.equal((await get("/api/stats/zed/2026")).body.wrapped.totalPlays, before + 1);
});

test("outbox replay: re-sending a batch is a no-op; a report upgrades a stored scrobble but never the reverse", async () => {
  const t = T("2026-07-01T10:00:30Z");
  const scrobble = play({ trackId: "q", title: "Q", playedAt: t, source: "scrobble" });
  const report = play({ trackId: "q", title: "Q", playedAt: t + 20, source: "report", playedMs: 90000 });
  const post = (events) => postJson(base, "/api/events", { events }, auth).then((r) => r.json());
  assert.deepEqual(await post([scrobble]), { ok: true, accepted: 1, duplicates: 0, rejected: 0 });
  assert.equal((await post([scrobble])).duplicates, 1);
  assert.equal((await post([report])).accepted, 1, "the report replaces the scrobble of the same minute");
  const sameMinute = (await get("/api/events/zed")).body.filter((e) => e.trackId === "q");
  assert.equal(sameMinute.length, 1);
  assert.equal(sameMinute[0].source, "report");
  assert.equal(sameMinute[0].playedMs, 90000);
  assert.equal((await post([scrobble])).duplicates, 1, "a scrobble never replaces a report");
  assert.equal((await post([report])).duplicates, 1);
});
