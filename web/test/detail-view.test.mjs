// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * detail-view.test.mjs — artist/album/track detail view, hash routing and clickable rows
 * in headless Chromium at 1440px and 390px. Skips when Playwright/Chromium is missing.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try {
  ({ chromium } = await import("playwright"));
  if (!existsSync(chromium.executablePath())) skip = "Chromium not installed";
} catch { skip = "playwright not installed"; }
if (skip) console.log(`# detail-view tests skipped: ${skip}`);

const T = (iso) => Math.floor(Date.parse(iso) / 1000);
let browser, nd, svc, base;

before(async () => {
  if (skip) return;
  browser = await chromium.launch();
  nd = await fakeNavidrome({ alice: "a", bob: "b", carol: "c" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  await postJson(base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }, { username: "carol" }] });
  for (const t of ["2026-11-10T08:30:00Z", "2026-11-11T08:30:00Z"]) // carol: 80+ char unbroken names, RTL, long words
    await postJson(base, "/api/event", { username: "carol", trackId: "tl1", title: "T".repeat(88), artist: "A".repeat(90), album: "B".repeat(85), albumId: "al-long", playedAt: T(t), durationSec: 120, playedMs: 120000, counted: true });
  await postJson(base, "/api/event", { username: "carol", trackId: "tl2", title: "أغنية طويلة جدا ".repeat(8), artist: "مرحبا بالعالم ".repeat(8), album: "ألبوم", albumId: "al-rtl", playedAt: T("2026-11-12T08:30:00Z"), durationSec: 120, playedMs: 120000, counted: true });
  const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });
  const foo = { artist: "Foo & Bar", album: "First", albumId: "al1", albumTrackCount: 10, albumYear: 2020 };
  await ev({ ...foo, trackId: "t1", title: "One", playedAt: T("2026-11-10T08:30:00Z") });
  await ev({ ...foo, trackId: "t1", title: "One", playedAt: T("2026-12-02T20:00:00Z") });
  await ev({ ...foo, trackId: "t2", title: "Two", playedAt: T("2026-12-03T20:00:00Z"), playedMs: 30000 });
  await ev({ artist: "Foo & Bar", album: "Ancient", albumId: "al0", trackId: "t3", title: "Old", playedAt: T("2025-03-01T10:00:00Z") });
  await ev({ artist: "Zed", album: "Z", trackId: "t5", title: "Other", playedAt: T("2026-12-05T10:00:00Z") });
  await postJson(base, "/api/event", { username: "bob", trackId: "b1", title: "Bobsong", artist: "Bobband", playedAt: T("2026-12-01T00:00:00Z"), durationSec: 100 });
  // dashboard/story snapshots for alice, with trackId + period so rows link
  await postJson(base, "/api/snapshot", { user: "alice", period: "2026", kind: "wrapped", json: {
    period: "2026", totalPlays: 4, totalListeningMs: 270000,
    topTracks: [{ trackId: "t1", title: "One", artist: "Foo & Bar", plays: 2 }],
    topArtists: [{ name: "Foo & Bar", plays: 3 }, { name: "Zed", plays: 1 }],
    topAlbums: [{ name: "First", artist: "Foo & Bar", plays: 3 }], topGenres: [{ name: "Rock", plays: 3 }],
    hourHistogram: new Array(24).fill(1), weekdayHistogram: new Array(7).fill(1), minutesByMonth: new Array(12).fill(1),
    longestStreakDays: 2, newArtists: [] } });
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

const VIEWPORTS = [["desktop", 1440, 900], ["phone", 390, 844]];

async function open(w, h, { as = "alice" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource.*(401|403)/.test(m.text())) problems.push("console: " + m.text()); });
  if (as) {
    const r = await ctx.request.post(base + "/api/login", { data: { username: as, password: { alice: "a", bob: "b", carol: "c" }[as] } });
    assert.equal(r.status(), 200);
    await page.addInitScript((u) => localStorage.setItem("nw-user", u), as);
  }
  return { ctx, page, problems };
}
const view = (page) => page.locator("#detail-view");
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const [name, w, h] of VIEWPORTS) {
  test(`${name}: artist deep link renders header, stats, songs, albums`, { skip: skip || false }, async () => {
    const { ctx, page, problems } = await open(w, h);
    await page.goto(`${base}/#/artist/${encodeURIComponent("Foo & Bar")}?period=2026`);
    await view(page).locator("h1.dv-title").waitFor();
    assert.equal(await view(page).locator("h1").innerText(), "Foo & Bar");
    const txt = await view(page).innerText();
    assert.match(txt, /3 min/);            // 1 + 1 + 0.5 → 2.5 → "3 min" (rounded)
    assert.match(txt, /Scrobbles\s*3/i);
    assert.match(txt, /2\/10 tracks/); // album "First": 2 tracks played of 10
    await page.locator("#dv-rank", { hasText: "#1 artist of 2026" }).waitFor();
    await page.locator("#dv-first", { hasText: /10 Nov 2026|Nov 10, 2026/ }).waitFor();
    assert.equal(await page.locator("#dv-songs a.dv-row").count(), 2);
    assert.equal(await page.locator("#detail-view img.dv-art").first().getAttribute("src").then((s) => s.startsWith("/api/artwork/")), true);
    assert.ok(!/token|password/i.test(await page.content().then((c) => (c.match(/src="[^"]*"/g) || []).join(" "))));
    assert.ok(await noOverflow(page), "no horizontal overflow");
    // sort toggle
    await page.locator('[data-dv-sort="plays"]').click();
    assert.equal(await page.locator("#dv-songs .dv-row-title").first().innerText(), "One");
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test(`${name}: clicking dashboard rows opens the detail view; back/forward work`, { skip: skip || false }, async () => {
    const { ctx, page, problems } = await open(w, h);
    await page.goto(base + "/");
    const row = page.locator('#top-artists-list a.list-row', { hasText: "Foo & Bar" });
    await row.waitFor();
    // the dashboard settles in two passes (snapshot lists, then extras.js re-renders them from the records):
    // wait for the final one so the focused row is not replaced under the keypress
    await page.locator("#top-artists-list .x-hero").waitFor();
    await page.waitForLoadState("networkidle");
    await row.focus();
    await page.keyboard.press("Enter"); // keyboard accessible: it is a real <a>
    await page.waitForURL(/#\/artist\/Foo%20%26%20Bar\?period=2026/);
    await view(page).locator("h1.dv-title", { hasText: "Foo & Bar" }).waitFor();
    assert.equal(await page.locator("#top-section").isVisible(), false, "dashboard hidden behind detail");
    // drill into an album, then a track
    await page.locator('#detail-view a.dv-row[href^="#/album/al1"]').click();
    await page.waitForURL(/#\/album\/al1/);
    await view(page).locator("h1", { hasText: "First" }).waitFor();
    assert.match(await view(page).innerText(), /3 tracks|2\/10/);
    await page.locator('#detail-view a.dv-row[href^="#/track/t1"]').click();
    await page.waitForURL(/#\/track\/t1/);
    await view(page).locator("h1", { hasText: "One" }).waitFor();
    assert.match(await view(page).innerText(), /Scrobbles\s*2/i);
    // back ×2 → artist, forward → album
    await page.goBack(); await view(page).locator("h1", { hasText: "First" }).waitFor();
    await page.goBack(); await view(page).locator("h1", { hasText: "Foo & Bar" }).waitFor();
    await page.goForward(); await view(page).locator("h1", { hasText: "First" }).waitFor();
    await page.goBack(); await page.goBack(); // → dashboard
    await page.locator("#top-section").waitFor({ state: "visible" });
    assert.equal(await view(page).count(), 0);
    // track + album rows on the dashboard are links too
    assert.equal(await page.locator('#top-tracks-list a.list-row[href^="#/track/t1"]').count(), 1);
    // events carry albumId "al1" → the album link routes by id (name is only the fallback when no id exists)
    await page.locator('#top-albums-list a.list-row[href^="#/album/al1"]').waitFor();
    assert.equal(await page.locator('#top-albums-list a.list-row[href^="#/album/al1"]').count(), 1);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test(`${name}: period filter re-renders and round-trips through the URL; empty state`, { skip: skip || false }, async () => {
    const { ctx, page, problems } = await open(w, h);
    await page.goto(`${base}/#/artist/${encodeURIComponent("Foo & Bar")}?period=all`);
    await view(page).locator("h1.dv-title").waitFor();
    assert.match(await view(page).innerText(), /Scrobbles\s*4/i); // 3 in 2026 + 1 in 2025
    await view(page).locator('[data-dv-period="2026"]').click();
    await page.waitForURL(/period=2026/);
    await view(page).locator('[data-dv-period="2026"][aria-pressed="true"]').waitFor();
    assert.match(await view(page).innerText(), /Scrobbles\s*3/i);
    // an artist with 0 plays in this period → empty state, not a crash
    await page.goto(`${base}/#/artist/Nobody?period=2026-12`);
    await view(page).locator(".empty-state").waitFor();
    assert.match(await view(page).innerText(), /No plays of this artist in this period/);
    await page.reload();
    await view(page).locator(".empty-state").waitFor();
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test(`${name}: mismatched / missing session shows the sign-in prompt`, { skip: skip || false }, async () => {
    // alice signed in, link names bob
    let { ctx, page } = await open(w, h);
    await page.goto(`${base}/#/artist/Bobband?period=all&user=bob`);
    await page.locator("#detail-signin").waitFor();
    assert.match(await page.locator("#detail-signin").innerText(), /signed in as alice.*Sign in as bob/s);
    assert.equal(await page.locator("#dv-login-username").inputValue(), "bob");
    assert.ok(!(await view(page).innerText()).includes("Bobsong"));
    await page.fill("#dv-login-password", "wrong");
    await page.locator("#dv-login-submit").click();
    await page.locator("#dv-login-error", { hasText: /invalid/i }).waitFor();
    await page.fill("#dv-login-password", "b");
    await page.locator("#dv-login-submit").click();
    await view(page).locator("h1", { hasText: "Bobband" }).waitFor();
    await ctx.close();
    // no session at all
    ({ ctx, page } = await open(w, h, { as: null }));
    await page.goto(`${base}/#/artist/Zed`);
    await page.locator("#detail-signin").waitFor();
    assert.ok(await noOverflow(page));
    await ctx.close();
  });
}

for (const [name, w, h] of VIEWPORTS) {
  test(`${name}: very long unbroken / RTL names never overflow the page`, { skip: skip || false }, async () => {
    const { ctx, page, problems } = await open(w, h, { as: "carol" });
    for (const hash of [`artist/${"A".repeat(90)}`, "album/al-long", "track/tl1", "track/tl2", `artist/${encodeURIComponent("مرحبا بالعالم ".repeat(8))}`]) {
      await page.goto(`${base}/#/${hash}?period=all`);
      await page.reload();
      await view(page).locator("h1.dv-title").waitFor();
      assert.ok(await noOverflow(page), `no horizontal overflow on #/${hash.slice(0, 30)}`);
    }
    // the dashboard lists too
    await page.goto(base + "/");
    await page.locator("#top-albums-list a.list-row").first().waitFor();
    await page.waitForLoadState("networkidle");
    assert.ok(await noOverflow(page), "no horizontal overflow on the dashboard");
    assert.deepEqual(problems, []);
    await ctx.close();
  });
}

test("story rows link to the detail view", { skip: skip || false }, async () => {
  const { ctx, page, problems } = await open(1440, 900);
  await page.goto(`${base}/wrapped/alice`);
  const link = page.locator('#list-top-artists a.slide-row-link[href="/#/artist/Foo%20%26%20Bar?period=2026"]');
  await link.waitFor({ state: "attached" });
  assert.equal(await page.locator('#list-top-tracks a[href="/#/track/t1?period=2026"]').count(), 1);
  assert.equal(await page.locator('#list-top-albums a[href^="/#/album/First"]').count(), 1);
  assert.deepEqual(problems, []);
  await ctx.close();
});
