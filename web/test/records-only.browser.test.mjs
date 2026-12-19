// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * records-only.browser.test.mjs — a user with scrobble records but NO snapshot yet (the plugin pushes them nightly):
 * the dashboard dropdowns, the initial "auto" period and the Wrapped story must all work from /api/summary.
 * Also: the artwork placeholder is flat (no gradients) and deterministic.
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
try { ({ chromium } = await import("playwright")); if (!existsSync(chromium.executablePath())) skip = "Chromium not installed"; }
catch { skip = "playwright not installed"; }

const T = (s) => Math.floor(Date.parse(s) / 1000);
let browser, nd, svc;
before(async () => {
  nd = await fakeNavidrome({ dora: "pw-dora" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  await postJson(svc.base, "/api/users-list", { users: [{ username: "dora" }] });
  const days = ["2025-03-04", "2026-10-05", "2026-11-06", "2026-11-07", "2026-12-02"];
  for (const [i, d] of days.entries()) {
    for (let k = 0; k < 3; k++) await postJson(svc.base, "/api/event", { username: "dora", trackId: "t" + (i % 2), title: "Song " + (i % 2), artist: "Aurora Skies", album: "First", albumId: "al1", durationSec: 200, playedMs: 200000, counted: true, playedAt: T(d + `T1${k}:00:00Z`) });
  }
  if (!skip) browser = await chromium.launch();
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

async function open(path, w = 1440, h = 900) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const r = await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  assert.ok(r.ok());
  const page = await ctx.newPage();
  await page.goto(svc.base + path);
  return { ctx, page };
}

test("records-only: no snapshot was ever pushed; the periods and the year report come from the records", async () => {
  const c = await (await fetch(svc.base + "/api/users/dora/periods")).json();
  assert.deepEqual(c.periods, ["2026", "2025"]);
  assert.equal((await (await fetch(svc.base + "/api/snapshots")).json()).filter((k) => k.user === "dora" && k.kind === "wrapped").length, 2);
});

test("records-only dashboard: auto = newest record year; years, months and weeks are all selectable", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/");
  try {
    await page.waitForSelector("#period-controls:not([hidden])");
    await page.waitForFunction(() => document.getElementById("period-year").value === "2026");
    assert.deepEqual(await page.$$eval("#period-year option", (o) => o.map((x) => x.value)), ["all", "2026", "2025"]);
    assert.deepEqual(await page.$$eval("#period-controls option:disabled", (o) => o.length), 0);
    await page.waitForFunction(() => /9/.test(document.getElementById("stat-total-plays")?.textContent || document.getElementById("your-stats").textContent));
    assert.equal(await page.locator("#empty-banner").isVisible().catch(() => false), false);
    // a month, then another year, then back to all
    await page.selectOption("#period-sub", "2026-11");
    await page.waitForFunction(() => location.search.includes("period=2026-11"));
    await page.waitForFunction(() => /Song/.test(document.getElementById("top-tracks-list").textContent));
    assert.equal(await page.inputValue("#period-sub"), "2026-11");
    await page.selectOption("#period-year", "2025");
    await page.waitForFunction(() => location.search.includes("period=2025"));
    assert.equal(await page.inputValue("#period-year"), "2025");
    assert.match(await page.textContent("#top-artists-list"), /Aurora Skies/);
  } finally { await ctx.close(); }
  // deep link to a records-only month
  const o = await open("/?period=2026-11");
  try {
    await o.page.waitForFunction(() => document.getElementById("period-sub")?.value === "2026-11");
    assert.match(await o.page.textContent("#top-artists-list"), /Aurora Skies/);
  } finally { await o.ctx.close(); }
});

test("records-only story: falls back to /api/summary for the newest record year", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/wrapped/dora");
  try {
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    assert.notEqual(await page.textContent("#cover-title"), "No Wrapped data yet");
    assert.match(await page.textContent("#list-top-artists"), /Aurora Skies/);
  } finally { await ctx.close(); }
});

test("artwork placeholder is a flat tile: no gradient, deterministic muted hue, escaped initial", async () => {
  const get = async (id, name = "") => (await fetch(`${svc.base}/api/artwork/${id}?name=${encodeURIComponent(name)}`)).text();
  const a = await get("x1", "zed"), b = await get("x1", "zed");
  assert.equal(a, b, "deterministic");
  assert.doesNotMatch(a, /gradient|<defs|url\(/i);
  assert.match(a, /serif/);
  assert.match(a, />Z<\/text>/);
  assert.doesNotMatch(await get("x2", "<b>"), /<b>/);
  const sats = new Set();
  for (let i = 0; i < 40; i++) for (const m of (await get("id" + i, "a")).matchAll(/hsl\((\d+),(\d+)%/g)) sats.add(+m[2]);
  assert.ok([...sats].every((v) => v <= 40), "muted saturation only");
});
