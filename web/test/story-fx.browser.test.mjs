// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** story-fx.browser.test.mjs - slide transitions + "Drop the needle" turntable: state hygiene (no stacked slides / stuck panels). */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try { const pw = await import("playwright"); chromium = pw[process.env.PW_ENGINE || "chromium"]; if (!existsSync(chromium.executablePath())) skip = "browser not installed"; }
catch { skip = "playwright not installed"; }

let browser, nd, svc;
before(async () => {
  nd = await fakeNavidrome({ fay: "pw-fay" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  const events = [];
  for (let i = 0; i < 30; i++) events.push({ username: "fay", trackId: `t${i % 5}`, title: `Song ${i % 5}`, artist: `Artist ${i % 3}`, album: `Album ${i % 2}`, genre: "Folk", durationSec: 200, playedMs: 190000, counted: true, playedAt: Math.floor(Date.parse(`2026-0${1 + (i % 9)}-1${i % 9}T20:00:00Z`) / 1000) });
  await postJson(svc.base, "/api/events", { events });
  if (!skip) browser = await chromium.launch();
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

async function open(reduced) {
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 390, height: 844 }, reducedMotion: reduced ? "reduce" : "no-preference" });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "fay", password: "pw-fay" } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(e.message));
  await page.goto(svc.base + "/wrapped/fay");
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  return { ctx, page, errs };
}
const clean = (page) => page.evaluate(() => ({ wipe: document.querySelectorAll(".st-wipe").length, leaving: document.querySelectorAll(".is-leaving").length, pending: document.querySelectorAll(".is-pending").length, active: document.querySelectorAll(".st-slide.is-active").length, hold: document.getElementById("wrapped-container").dataset.hold || "", key: document.querySelector(".st-slide.is-active").dataset.key }));

test("needle drop: state is immediate, the cover is held, a second tap skips the hold, then everything settles", { skip: skip || false }, async () => {
  const { ctx, page, errs } = await open(false);
  try {
    await page.click("#start-btn");
    let s = await clean(page);
    assert.equal(s.key, "time", "first slide is active at once (audio + timer start in the gesture)");
    assert.equal(s.hold, "1"); assert.equal(s.pending, 1); assert.equal(s.leaving, 1); assert.equal(s.wipe, 1);
    await page.waitForTimeout(250);
    await page.mouse.click(300, 500); // second tap: skip the needle drop, must not advance past the first slide
    await page.waitForTimeout(1300);
    s = await clean(page);
    assert.deepEqual([s.key, s.wipe, s.leaving, s.pending, s.hold], ["time", 0, 0, 0, ""]);
  } finally { await ctx.close(); }
  assert.deepEqual(errs, []);
});

test("rapid taps interrupt cleanly: one active slide, no leftover panel, leaving or pending state", { skip: skip || false }, async () => {
  const { ctx, page, errs } = await open(false);
  try {
    await page.click("#start-btn");
    await page.waitForTimeout(1900);
    for (let i = 0; i < 6; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(70); }
    for (let i = 0; i < 3; i++) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(70); }
    let s = await clean(page);
    assert.equal(s.active, 1); assert.ok(s.wipe <= 1 && s.leaving <= 1);
    await page.waitForTimeout(1400);
    s = await clean(page);
    assert.deepEqual([s.wipe, s.leaving, s.pending, s.active], [0, 0, 0, 1]);
  } finally { await ctx.close(); }
  assert.deepEqual(errs, []);
});

test("reduced motion: short crossfade, still ends clean", { skip: skip || false }, async () => {
  const { ctx, page, errs } = await open(true);
  try {
    await page.click("#start-btn");
    await page.waitForTimeout(1200);
    const s = await clean(page);
    assert.deepEqual([s.key, s.wipe, s.leaving, s.pending], ["time", 0, 0, 0]);
  } finally { await ctx.close(); }
  assert.deepEqual(errs, []);
});
