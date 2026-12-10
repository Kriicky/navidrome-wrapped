// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** sharecard.browser.test.mjs — "Save image" on the liner notes downloads a real PNG of the right size. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try { ({ chromium } = await import("playwright")); if (!existsSync(chromium.executablePath())) skip = "Chromium not installed"; }
catch { skip = "playwright not installed"; }

const T = (s) => Math.floor(Date.parse(s) / 1000);
let browser, nd, svc;
before(async () => {
  nd = await fakeNavidrome({ ivy: "pw-ivy" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  const events = [];
  const tracks = [["a1", "Alpha", "Ada"], ["b1", "Beta", "An Extraordinarily Long Artist Name That Will Never Fit On One Line Of The Card"], ["c1", "Gamma", "Cy"]];
  tracks.forEach(([id, title, artist], i) => { for (let k = 0; k < 6 - i; k++) events.push({ username: "ivy", trackId: id, title, artist, album: artist + " LP", genre: "Rock", durationSec: 240, playedMs: 230000, counted: true, playedAt: T(`2026-0${1 + (k % 9)}-1${i}T20:00:00Z`) }); });
  await postJson(svc.base, "/api/events", { events });
  if (!skip) browser = await chromium.launch();
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

const dims = (buf) => { assert.equal(buf.subarray(1, 4).toString(), "PNG"); return [buf.readUInt32BE(16), buf.readUInt32BE(20)]; };

test("share card: story and square PNG downloads", { skip: skip || false }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const problems = [];
  const page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(e.message));
  await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
  try {
    await page.goto(svc.base + "/wrapped/ivy");
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    for (const [btn, name, wh] of [["#card-btn", "wrapped-ivy-2026.png", [1080, 1920]], ["#card-square-btn", "wrapped-ivy-2026-square.png", [1080, 1080]]]) {
      await page.evaluate(() => document.getElementById("slide-10").classList.add("is-active"));
      const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), page.locator(btn).dispatchEvent("click")]);
      assert.equal(dl.suggestedFilename(), name);
      const buf = readFileSync(await dl.path());
      assert.deepEqual(dims(buf), wh);
      assert.ok(buf.length > 8000, "not a blank image");
    }
    assert.deepEqual(problems, []);
  } finally { await ctx.close(); }
});
