// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** calendar.test.mjs — day bucketing (incl. DST in America/New_York), streaks, busiest day/week, endpoints + auth. */
process.env.TZ = "America/New_York"; // before any Date use: the unit tests below depend on it
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dayKey, dayNum, validDayKey, longestStreak, currentStreak, weekStart, buildCalendar, dayDetail } from "../calendar.mjs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const ms = (r) => r.ms ?? 60000;

test("dayKey buckets by local New York day, not UTC", () => {
  assert.equal(dayKey(T("2026-07-01T03:59:59Z")), "2026-06-30"); // 23:59:59 EDT
  assert.equal(dayKey(T("2026-07-01T04:00:00Z")), "2026-07-01"); // 00:00 EDT
  assert.equal(dayKey(T("2026-12-10T04:59:59Z")), "2026-12-09"); // 23:59:59 EST
  assert.equal(dayKey(T("2026-12-10T05:00:00Z")), "2026-12-10");
});

test("DST spring-forward (2026-03-08, 23 h day) and fall-back (2026-11-01, 25 h day)", () => {
  assert.equal(dayKey(T("2026-03-08T04:59:00Z")), "2026-03-07"); // 23:59 EST
  assert.equal(dayKey(T("2026-03-08T05:00:00Z")), "2026-03-08"); // 00:00 EST
  assert.equal(dayKey(T("2026-03-09T03:59:00Z")), "2026-03-08"); // 23:59 EDT, last minute of the short day
  assert.equal(dayKey(T("2026-03-09T04:00:00Z")), "2026-03-09");
  assert.equal(dayKey(T("2026-11-01T03:59:00Z")), "2026-10-31"); // 23:59 EDT
  assert.equal(dayKey(T("2026-11-01T04:00:00Z")), "2026-11-01"); // 00:00 EDT
  assert.equal(dayKey(T("2026-11-01T05:30:00Z")), "2026-11-01"); // 01:30 EDT (first 1:30)
  assert.equal(dayKey(T("2026-11-01T06:30:00Z")), "2026-11-01"); // 01:30 EST (second 1:30)
  assert.equal(dayKey(T("2026-11-02T04:59:00Z")), "2026-11-01"); // 23:59 EST, last minute of the long day
  assert.equal(dayKey(T("2026-11-02T05:00:00Z")), "2026-11-02");
});

test("dayNum steps by exactly 1 across DST and validDayKey rejects non-dates", () => {
  assert.equal(dayNum("2026-03-09") - dayNum("2026-03-08"), 1);
  assert.equal(dayNum("2026-11-02") - dayNum("2026-11-01"), 1);
  assert.equal(dayNum("2026-12-31") - dayNum("2026-12-30"), 1);
  assert.ok(validDayKey("2024-02-29"));
  for (const bad of ["2026-02-29", "2026-13-01", "2026-1-1", "abc", "2026-04-31", ""]) assert.ok(!validDayKey(bad), bad);
});

test("streaks: longest across DST + year end, gaps, current alive today or yesterday", () => {
  const k = ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-11", "2026-12-31", "2027-01-01"];
  assert.deepEqual(longestStreak(k), { days: 4, start: "2026-03-06", end: "2026-03-09" });
  assert.deepEqual(longestStreak(["2026-12-31", "2027-01-01", "2027-01-02"]), { days: 3, start: "2026-12-31", end: "2027-01-02" });
  assert.deepEqual(longestStreak([]), { days: 0, start: null, end: null });
  assert.equal(currentStreak(["2026-12-08", "2026-12-09", "2026-12-10"], "2026-12-10"), 3);
  assert.equal(currentStreak(["2026-12-08", "2026-12-09"], "2026-12-10"), 2); // today not yet played
  assert.equal(currentStreak(["2026-12-07", "2026-12-08"], "2026-12-10"), 0);
  assert.equal(currentStreak([], "2026-12-10"), 0);
});

test("weekStart is the Monday", () => {
  assert.equal(weekStart("2026-12-10"), "2026-12-07"); // Thursday
  assert.equal(weekStart("2026-12-07"), "2026-12-07");
  assert.equal(weekStart("2026-12-13"), "2026-12-07"); // Sunday
  assert.equal(weekStart("2026-03-09"), "2026-03-09");
});

test("buildCalendar: per-day plays/minutes, summary, year filter", () => {
  const plays = [
    { playedAt: T("2026-12-08T15:00:00Z"), ms: 180000 }, { playedAt: T("2026-12-08T16:00:00Z"), ms: 90000 },
    { playedAt: T("2026-12-09T15:00:00Z") }, { playedAt: T("2026-12-10T15:00:00Z") },
    { playedAt: T("2026-11-20T15:00:00Z") },
    { playedAt: T("2026-01-01T03:00:00Z") },               // = 2025-12-31 22:00 New York: belongs to 2025
    { playedAt: T("2025-12-31T15:00:00Z") },
  ];
  const c = buildCalendar(plays, 2026, ms, T("2026-12-10T20:00:00Z"));
  assert.deepEqual(c.years, [2026, 2025]);
  assert.deepEqual(c.days.map((d) => d.date), ["2026-11-20", "2026-12-08", "2026-12-09", "2026-12-10"]);
  assert.deepEqual(c.days[1], { date: "2026-12-08", plays: 2, minutes: 4.5 });
  const s = c.summary;
  assert.equal(s.daysListened, 4); assert.equal(s.totalPlays, 5); assert.equal(s.totalMinutes, 7.5);
  assert.deepEqual(s.longestStreak, { days: 3, start: "2026-12-08", end: "2026-12-10" });
  assert.equal(s.currentStreak, 3);
  assert.equal(s.busiestDay.date, "2026-12-08");
  assert.deepEqual(s.busiestWeek, { start: "2026-12-07", plays: 4, minutes: 6.5 });
  const old = buildCalendar(plays, 2025, ms, T("2026-12-10T20:00:00Z"));
  assert.equal(old.summary.daysListened, 1); assert.equal(old.summary.currentStreak, 0);
  assert.equal(old.summary.longestStreak.days, 1); // both plays fall on Dec 31 local: ONE day
  const none = buildCalendar([], 2026, ms);
  assert.equal(none.summary.busiestDay, null); assert.equal(none.summary.busiestWeek, null);
});

test("current streak runs across New Year even when the year view starts at Jan 1", () => {
  const plays = ["2026-12-31T15:00:00Z", "2027-01-01T15:00:00Z", "2027-01-02T15:00:00Z"].map((s) => ({ playedAt: T(s) }));
  const c = buildCalendar(plays, 2027, ms, T("2027-01-02T20:00:00Z"));
  assert.equal(c.summary.currentStreak, 3);
  assert.equal(c.summary.longestStreak.days, 2); // within the year
});

test("dayDetail ranks tracks and artists for one local day", () => {
  const credits = (r) => [{ key: r.artist.toLowerCase(), name: r.artist }];
  const plays = [
    { trackId: "a", title: "A", artist: "X", playedAt: T("2026-12-08T15:00:00Z") },
    { trackId: "a", title: "A", artist: "X", playedAt: T("2026-12-08T16:00:00Z") },
    { trackId: "b", title: "B", artist: "Y", playedAt: T("2026-12-08T17:00:00Z") },
    { trackId: "c", title: "C", artist: "Z", playedAt: T("2026-12-09T05:30:00Z") }, // 00:30 on the 9th
  ];
  const d = dayDetail(plays, "2026-12-08", ms, credits);
  assert.equal(d.plays, 3); assert.equal(d.minutes, 3);
  assert.deepEqual(d.topTracks.map((t) => [t.trackId, t.plays]), [["a", 2], ["b", 1]]);
  assert.deepEqual(d.topArtists.map((t) => t.name), ["X", "Y"]);
  assert.equal(dayDetail(plays, "2026-12-07", ms, credits).plays, 0);
});

// ── Endpoint + auth ──────────────────────────────────────────────────────────
let nd, svc, base, aliceCookie, bobCookie;
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {} });
const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });

before(async () => {
  nd = await fakeNavidrome({ alice: "a", bob: "b" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s", TZ: "America/New_York" });
  base = svc.base;
  aliceCookie = cookieOf(await postJson(base, "/api/login", { username: "alice", password: "a" }));
  bobCookie = cookieOf(await postJson(base, "/api/login", { username: "bob", password: "b" }));
  await ev({ trackId: "t1", title: "One", artist: "Foo", playedAt: T("2026-03-08T12:00:00Z") });
  await ev({ trackId: "t1", title: "One", artist: "Foo", playedAt: T("2026-03-09T12:00:00Z") });
  await ev({ trackId: "t2", title: "Two", artist: "Bar", playedAt: T("2026-03-09T13:00:00Z"), playedMs: 30000 });
  await ev({ trackId: "t3", title: "Skip", artist: "Bar", playedAt: T("2026-03-09T14:00:00Z"), counted: false });
  await ev({ trackId: "t4", title: "Old", artist: "Foo", playedAt: T("2025-06-01T12:00:00Z") });
});
after(() => { svc?.stop(); nd?.close(); });

test("GET /api/calendar: days, summary, uncounted ignored, years list", async () => {
  const r = await get("/api/calendar/alice?year=2026", aliceCookie);
  assert.equal(r.status, 200);
  const c = await r.json();
  assert.equal(c.year, 2026); assert.deepEqual(c.years, [2026, 2025]);
  assert.deepEqual(c.days, [{ date: "2026-03-08", plays: 1, minutes: 1 }, { date: "2026-03-09", plays: 2, minutes: 1.5 }]);
  assert.equal(c.summary.longestStreak.days, 2);
  assert.equal(c.summary.busiestDay.date, "2026-03-09");
  const dflt = await (await get("/api/calendar/alice", aliceCookie)).json();
  assert.equal(dflt.year, new Date().getFullYear());
  assert.equal((await get("/api/calendar/alice?year=2025", aliceCookie).then((x) => x.json())).days.length, 1);
});

test("GET /api/calendar: validation, auth, ETag", async () => {
  assert.equal((await get("/api/calendar/alice?year=20x6", aliceCookie)).status, 400);
  assert.equal((await get("/api/calendar/alice?year=1800", aliceCookie)).status, 400);
  assert.equal((await get("/api/calendar/alice?year=2026")).status, 401);
  assert.equal((await get("/api/calendar/alice?year=2026", bobCookie)).status, 403);
  assert.equal((await get("/api/calendar/%E0%A4%A", aliceCookie)).status, 400);
  const r1 = await get("/api/calendar/alice?year=2026", aliceCookie);
  const etag = r1.headers.get("etag"); assert.ok(etag);
  const r2 = await fetch(base + "/api/calendar/alice?year=2026", { headers: { cookie: aliceCookie, "if-none-match": etag } });
  assert.equal(r2.status, 304);
});

test("GET /api/day: top tracks/artists for a local day, validation, auth", async () => {
  const r = await get("/api/day/alice/2026-03-09", aliceCookie);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.plays, 2); assert.equal(d.minutes, 1.5);
  assert.deepEqual(d.topTracks.map((t) => t.trackId).sort(), ["t1", "t2"]);
  assert.deepEqual(d.topArtists.map((a) => a.name).sort(), ["Bar", "Foo"]);
  assert.equal((await (await get("/api/day/alice/2026-03-10", aliceCookie)).json()).plays, 0);
  assert.equal((await get("/api/day/alice/2026-02-30", aliceCookie)).status, 400);
  assert.equal((await get("/api/day/alice/yesterday", aliceCookie)).status, 400);
  assert.equal((await get("/api/day/alice/2026-03-09")).status, 401);
  assert.equal((await get("/api/day/alice/2026-03-09", bobCookie)).status, 403);
});
