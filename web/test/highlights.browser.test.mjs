// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * highlights.browser.test.mjs — the dashboard never downloads the raw records: no request to /api/events/ on load or
 * while changing period / sort, and the extras cards render the server-aggregated content.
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
const MIN = 60000;
let browser, nd, svc;
const rec = (trackId, title, artist, album, albumId, when, ms) =>
  ({ username: "hana", trackId, title, artist, album, albumId, genre: "rock", durationSec: 400, playedMs: ms, counted: true, playedAt: T(when) });
before(async () => {
  nd = await fakeNavidrome({ hana: "pw-hana" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  await postJson(svc.base, "/api/users-list", { users: [{ username: "hana" }] });
  await postJson(svc.base, "/api/events", { events: [
    rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T10:00:00Z", 3 * MIN),
    rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T11:00:00Z", 3 * MIN),
    rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-11-03T12:00:00Z", 3 * MIN),
    rec("t2", "Song Two", "Aurora", "Alb2", "al2", "2026-11-04T10:00:00Z", 2 * MIN),
    rec("t3", "Other", "Bee", "Bee1", "bee1", "2026-11-04T11:00:00Z", 10 * MIN),
    rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-10-10T10:00:00Z", 3 * MIN),
    rec("t1", "Song One", "Aurora", "Alb1", "al1", "2026-10-10T11:00:00Z", 3 * MIN),
  ] });
  if (!skip) browser = await chromium.launch();
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

test("dashboard makes no /api/events/ request; cards come from /api/highlights", { skip: skip || false }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    assert.ok((await ctx.request.post(svc.base + "/api/login", { data: { username: "hana", password: "pw-hana" } })).ok());
    const page = await ctx.newPage();
    const urls = [], bodies = [];
    page.on("request", (r) => urls.push(new URL(r.url()).pathname));
    page.on("response", async (r) => { if (/\/api\/(highlights|periods)\//.test(r.url())) bodies.push((await r.body().catch(() => Buffer.alloc(0))).length); });
    await page.goto(svc.base + "/?period=2026-11");
    await page.waitForSelector("#highlights:not([hidden]) .x-artist");
    await page.waitForFunction(() => document.getElementById("period-sub")?.value === "2026-11");
    // content: artist of the period, obsession, comparison (October has 2 plays / 6 min vs 5 plays / 21 min)
    const artist = await page.textContent(".x-artist");
    assert.match(artist, /Aurora/); assert.match(artist, /11\s*min/); assert.match(artist, /Song One/); assert.match(artist, /Alb1/);
    assert.match(await page.textContent(".x-obsession"), /Song One[\s\S]*3\s*plays in one day/);
    assert.match(await page.textContent(".x-compare"), /October/);
    assert.match(await page.textContent(".x-compare"), /21 vs 6 min|5 vs 2/);
    // lists, hero row, genre strip, daily timeline for a month
    assert.equal(await page.locator("#top-artists-list .x-hero").count(), 1);
    assert.match(await page.textContent("#top-tracks-list"), /Song One/);
    assert.match(await page.textContent("#top-genres-list"), /rock/);
    assert.ok(await page.locator("#timeline .day-histogram").count() === 1, "daily timeline for a month");
    // dropdowns come from /api/periods
    assert.deepEqual(await page.$$eval("#period-year option", (o) => o.map((x) => x.value)), ["all", "2026"]);
    assert.ok((await page.$$eval("#period-sub optgroup[label=Weeks] option", (o) => o.length)) >= 2);
    // sort toggle + period changes stay off the records endpoint
    await page.click('.sort-toggle [data-sort="plays"]');
    await page.waitForFunction(() => /plays/.test(document.querySelector("#top-artists-list .x-hero .x-unit")?.textContent || ""));
    await page.selectOption("#period-sub", "2026-10");
    await page.waitForFunction(() => /No plays in September/.test(document.querySelector(".x-compare")?.textContent || ""));
    await page.selectOption("#period-year", "all");
    await page.waitForFunction(() => /no earlier period/i.test(document.querySelector(".x-compare")?.textContent || ""));
    assert.deepEqual(urls.filter((u) => u.startsWith("/api/events")), [], "no /api/events request");
    assert.ok(urls.some((u) => u.startsWith("/api/highlights/hana/")));
    assert.ok(urls.some((u) => u === "/api/periods/hana"));
    assert.ok(bodies.every((n) => n < 30 * 1024), "aggregate payloads are small: " + bodies);
  } finally { await ctx.close(); }
});
