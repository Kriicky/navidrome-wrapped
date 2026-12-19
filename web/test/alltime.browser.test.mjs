// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** alltime.browser.test.mjs — selecting "All time" shows the all-time headline numbers, not the newest year's. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startService, postJson, seedAllTime } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skipReason = "";
try {
  ({ chromium } = await import("playwright"));
  if (!existsSync(chromium.executablePath())) skipReason = "Chromium not installed";
} catch { skipReason = "playwright not installed"; }

test("All time headline cards come from all records and a scope note appears; the year view is computed from that year's records", { skip: skipReason || false }, async () => {
  const svc = await startService({ REQUIRE_LOGIN: "0" });
  const browser = await chromium.launch();
  try {
    await postJson(svc.base, "/api/users-list", { users: [{ username: "alice" }] });
    await seedAllTime(svc.base);
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    await page.addInitScript(() => localStorage.setItem("nw-user", "alice"));
    await page.goto(svc.base + "/");
    await page.waitForSelector("#your-stats", { state: "visible" });
    // auto-selects the newest year with plays (2026: one 60 s play; the stale 42-play snapshot is a legacy fallback only)
    await page.locator("#card-total .stat-value", { hasText: /^1$/ }).waitFor();
    // stat values count up over ~900ms: wait for the final value instead of reading mid-animation
    await page.locator("#card-artists .stat-value", { hasText: /^1m$/ }).waitFor();
    assert.equal(await page.locator("#period-note").isVisible(), false);
    // All time → 4 plays, 9 minutes, 3-day streak, first play from 2023
    await page.evaluate(() => document.querySelector('.filter-btn[data-period="all"]').click());
    await page.locator("#card-total .stat-value", { hasText: /^4$/ }).waitFor();
    await page.locator("#card-artists .stat-value", { hasText: /^9m$/ }).waitFor();
    await page.locator("#card-streak .stat-value", { hasText: /^3 days$/ }).waitFor();
    assert.equal(await page.locator("#card-first .stat-value").innerText(), "A");
    assert.match(await page.locator("#card-first .stat-note").innerText(), /\b2023\b/);
    assert.doesNotMatch(await page.locator("#card-first").innerText(), /\d\/\d/, "no 11/3/2023-style date");
    assert.match(await page.locator("#period-note").innerText(), /Since .*2023/);
    // back to the year: the year's own records, note gone
    await page.evaluate(() => document.querySelector('.filter-btn[data-period="2026"]').click());
    await page.locator("#card-total .stat-value", { hasText: /^1$/ }).waitFor();
    assert.equal(await page.locator("#period-note").isVisible(), false);
  } finally { await browser.close(); svc.stop(); }
});
