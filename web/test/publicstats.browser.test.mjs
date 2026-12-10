// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** PUBLIC_STATS=0 dashboard in a real browser: signed-out shows only a sign-in card; signing in reveals totals and cards. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, seed } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try { ({ chromium } = await import("playwright")); if (!existsSync(chromium.executablePath())) skip = "no chromium"; } catch { skip = "no playwright"; }
let browser, nd, svc;
before(async () => {
  if (skip) return;
  browser = await chromium.launch();
  nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
  svc = await startService({ NAVIDROME_URL: nd.url, PUBLIC_STATS: "0" });
  await seed(svc.base);
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

test("PUBLIC_STATS=0: signed-out dashboard leaks nothing and still signs in", { skip: skip || false }, async () => {
  const page = await browser.newPage();
  await page.goto(svc.base + "/");
  await page.waitForSelector("[data-sign-in]");
  const html = await page.content();
  assert.ok(!/alice|bob/.test(await page.locator("#user-grid").innerText()));
  assert.equal(await page.locator("#server-totals").isVisible(), false);
  await page.click("[data-sign-in]");
  await page.fill("#dash-login-username", "alice");
  await page.fill("#dash-login-password", "pw-alice");
  await page.click("#dash-login-submit");
  await page.waitForSelector(".user-card");
  assert.equal(await page.locator("#server-totals").isVisible(), true);
  assert.equal(await page.locator("#your-stats").isVisible(), true);
  void html;
  await page.close();
});
