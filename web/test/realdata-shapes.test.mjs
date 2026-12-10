// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * realdata-shapes.test.mjs — shapes that showed up on a real 15k-play library, reproduced with synthetic data:
 * mixed-case / multi-value genres, mostly untagged tracks, a bulk library backfill on day one, a legacy "all-time"
 * snapshot key, very long titles, and listening totals long enough to wrap a stat card.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
import { fmtDuration } from "../public/format.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try { ({ chromium } = await import("playwright")); if (!existsSync(chromium.executablePath())) skip = "Chromium not installed"; }
catch { skip = "playwright not installed"; }

const T = (s) => Math.floor(Date.parse(s) / 1000);
const DAY = 86400, D0 = T("2026-06-16T12:00:00Z");
const LONG = "An Extremely Long Track Title That Keeps Going (feat. Somebody With A Long Name & Another Guest) [Extended Remastered Edition]";
let nd, svc, browser;
const ev = (o) => ({ username: "ivy", durationSec: 200, playedMs: 200000, counted: true, ...o });

before(async () => {
  nd = await fakeNavidrome({ ivy: "pw-ivy" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  await postJson(svc.base, "/api/users-list", { users: [{ username: "ivy" }] });
  const events = [];
  // day one: a 12-artist library backfill, one of them spelled two ways
  for (let i = 0; i < 12; i++) events.push(ev({ trackId: "b" + i, title: "Backfill " + i, artist: "Early Artist " + i, album: "Old", albumId: "old" + i, playedAt: D0 + i * 60 }));
  events.push(ev({ trackId: "b0", title: "Backfill 0", artist: "EARLY ARTIST 0", album: "Old", albumId: "old0", playedAt: D0 + 900 }));
  // 60 days later: a real discovery, spelled "Fresh Act" then "FRESH ACT", with mixed genre spellings
  const g = ["Hip-Hop", "hip-hop", "Hip-Hop; Rap", " rap ", "Trap; trap", undefined, undefined, undefined];
  g.forEach((genre, i) => events.push(ev({ trackId: "n" + (i % 2), title: LONG + i, artist: i % 2 ? "FRESH ACT" : "Fresh Act", album: LONG, albumId: "alb-long", genre, playedAt: D0 + 60 * DAY + i * 3600 })));
  // a very long listening total: 30 plays of 1h each in November
  for (let i = 0; i < 30; i++) events.push(ev({ trackId: "n0", title: LONG + "0", artist: "Fresh Act", album: LONG, albumId: "alb-long", durationSec: 3600, playedMs: 3600000, playedAt: T("2026-11-05T00:00:00Z") + i * 3600 }));
  const r = await postJson(svc.base, "/api/events", { events });
  assert.equal((await r.json()).accepted, events.length);
  await postJson(svc.base, "/api/snapshot", { user: "ivy", period: "all-time", kind: "wrapped", json: { period: "all-time", totalPlays: 1, totalListeningMs: 60000, topTracks: [], topArtists: [], topAlbums: [], topGenres: [], hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0), longestStreakDays: 1, newArtists: [] } });
  if (!skip) browser = await chromium.launch();
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });
const login = async () => (await postJson(svc.base, "/api/login", { username: "ivy", password: "pw-ivy" })).headers.get("set-cookie").split(";")[0];
const get = async (p) => (await fetch(svc.base + p, { headers: { cookie: await login() } })).json();

test("genres: case variants and ';' lists are one genre each, in /api/summary and /api/highlights alike", async () => {
  const s = await get("/api/summary/ivy/all");
  const h = await get("/api/highlights/ivy/all");
  const want = [["Hip-Hop", 3], ["rap", 2], ["Trap", 1]]; // "Hip-Hop; Rap" counts for both; the array repeats one genre
  const sm = Object.fromEntries(s.topGenres.map((x) => [x.name.toLowerCase(), x.plays]));
  assert.deepEqual(sm, { "hip-hop": 3, rap: 2, trap: 1 });
  const hm = Object.fromEntries(h.lists.genres.plays.map((x) => [x.name.toLowerCase(), x.plays]));
  assert.deepEqual(hm, sm, "summary and highlights agree");
  assert.equal(s.topGenres.filter((x) => x.name.toLowerCase() === "hip-hop").length, 1);
  assert.ok(s.topGenres.every((x) => x.name === x.name.trim() && !/;/.test(x.name)));
  assert.equal(want.length, 3);
});

test("genres: coverage says how many plays carry a tag", async () => {
  const h = await get("/api/highlights/ivy/all");
  assert.equal(h.genreCoverage.of, 12 + 1 + 8 + 30);
  assert.equal(h.genreCoverage.plays, 5, "five tagged events (undefined / empty ones do not count)");
  const s = await get("/api/summary/ivy/all");
  assert.equal(s.genrePlays, 5);
});

test("new artists: a day-one library backfill is not 'discovered'; case-only spellings are one artist", async () => {
  const s = await get("/api/summary/ivy/all");
  assert.deepEqual(s.newArtists.map((a) => a.name), ["Fresh Act"], "12 backfilled artists dropped, FRESH ACT merged with Fresh Act");
  const y = await get("/api/summary/ivy/2026");
  assert.deepEqual(y.newArtists.map((a) => a.name), ["Fresh Act"]);
});

test("periods: the legacy 'all-time' snapshot key is not a period of its own", async () => {
  const p = await get("/api/users/ivy/periods");
  assert.ok(!p.periods.includes("all-time"));
  assert.deepEqual(p.periods, [], "no other snapshot exists, so the list is empty (the UI adds the synthetic All time)");
});

test("fmtDuration: days once past 24h so a stat card never wraps; short values unchanged", () => {
  assert.equal(fmtDuration(0), "0m"); assert.equal(fmtDuration(0.4), "<1m"); assert.equal(fmtDuration(42), "42m");
  assert.equal(fmtDuration(25 * 60 + 28), "1d 1h");
  assert.equal(fmtDuration(45112), "31d 7h");
  assert.equal(fmtDuration(48 * 60), "2d");
  assert.equal(fmtDuration(23 * 60 + 5), "23h 5m");
});

test("dashboard: long names are ellipsised, the listening-time card is one line, genre note and period bar are clean", { skip: skip || false }, async () => {
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    try {
      assert.ok((await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } })).ok());
      const page = await ctx.newPage();
      await page.goto(svc.base + "/");
      await page.waitForSelector("#top-tracks-list .x-row");
      await page.waitForTimeout(600);
      // every list row name: ellipsis applies (the text node lives in .x-name-text, not the inline-flex wrapper)
      const clipped = await page.$$eval("#top-tracks-list .x-name-text, #top-albums-list .x-name-text", (els) =>
        els.map((e) => ({ ov: getComputedStyle(e).textOverflow, over: e.scrollWidth > e.clientWidth, title: e.title })));
      assert.ok(clipped.length > 0 && clipped.every((c) => c.ov === "ellipsis"), `[${w}] ellipsis on list names`);
      assert.ok(clipped.some((c) => c.over && c.title.length > 60), `[${w}] the long title overflows and keeps a full-text tooltip`);
      // the listening-time card: days form, single line
      const card = await page.locator("#card-artists .stat-value").first();
      await page.waitForFunction(() => /\d[dh]/.test(document.querySelector("#card-artists .stat-value")?.textContent || ""), null, { timeout: 5000 }).catch(async (e) => { throw new Error("card=" + await card.textContent()); });
      assert.match(await card.textContent(), /^\d+d( \d+h)?$|^\d+h( \d+m)?$/);
      const box = await card.boundingBox(), fs = await card.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
      assert.ok(box.height < fs * 1.6, `[${w}] listening time stays on one line (${box.height} vs ${fs})`);
      const totals = await page.$$eval("#server-totals .stat-value", (els) => els.map((e) => ({ h: e.getBoundingClientRect().height, fs: parseFloat(getComputedStyle(e).fontSize), ws: getComputedStyle(e).whiteSpace })));
      assert.ok(totals.every((t) => t.ws === "nowrap" && t.h < t.fs * 1.6), `[${w}] server totals never wrap mid-number`);
      // genre note: only 5 of 51 plays are tagged
      assert.match(await page.textContent("#genres-note"), /5 of 51 plays/);
      // detail view period bar: exactly one "All time" button
      await page.goto(svc.base + "/#/artist/Fresh%20Act?period=all");
      await page.waitForSelector(".dv-periods .filter-btn");
      const labels = await page.$$eval(".dv-periods .filter-btn", (b) => b.map((x) => x.textContent.trim().toLowerCase()));
      assert.equal(labels.filter((l) => l === "all time" || l === "all-time").length, 1, `[${w}] one All time tab: ${labels}`);
    } finally { await ctx.close(); }
  }
});
