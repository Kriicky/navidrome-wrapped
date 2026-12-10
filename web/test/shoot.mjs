#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * shoot.mjs — screenshot every page at 390 / 768 / 1440px against a throwaway
 * fixture (fake Navidrome + companion service seeded with scripts/seed-test-data.js).
 *
 *   node test/shoot.mjs before   → ../screenshots/before-*.png
 *   node test/shoot.mjs after    → ../screenshots/after-*.png
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(WEB, "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");

const prefix = process.argv[2] === "after" ? "after" : "before";
const OUT = join(ROOT, "screenshots");
mkdirSync(OUT, { recursive: true });
const WIDTHS = [["390", 390, 844], ["768", 768, 1024], ["1440", 1440, 900]];

const nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob", carol: "pw-carol" });
const svc = await startService({ NAVIDROME_URL: nd.url });
await postJson(svc.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }, { username: "carol" }] });
const seed = spawnSync("node", [join(ROOT, "scripts", "seed-test-data.js")], { env: { ...process.env, SEED_URL: svc.base }, encoding: "utf8" });
if (seed.status !== 0) { console.error(seed.stdout, seed.stderr); process.exit(1); }
// carol: a user with 0 plays and 0 minutes (snapshot exists but is empty)
await postJson(svc.base, "/api/snapshot", { user: "carol", period: "2026", kind: "wrapped", json: {
  period: "2026", totalPlays: 0, totalListeningMs: 0, topTracks: [], topArtists: [], topAlbums: [], topGenres: [],
  hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0), minutesByMonth: new Array(12).fill(0),
  longestStreakDays: 0, newArtists: [] } });

const browser = await chromium.launch();
const shot = (page, name, opts = {}) => page.screenshot({ path: join(OUT, `${prefix}-${name}.png`), ...opts });

async function ctxFor(w, h, user) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  if (user) {
    const r = await ctx.request.post(svc.base + "/api/login", { data: { username: user, password: "pw-" + user } });
    if (!r.ok()) throw new Error("login failed " + r.status());
  }
  const page = await ctx.newPage();
  if (user) await page.addInitScript((u) => localStorage.setItem("nw-user", u), user);
  return { ctx, page };
}

for (const [label, w, h] of WIDTHS) {
  // / signed out
  let { ctx, page } = await ctxFor(w, h);
  await page.goto(svc.base + "/"); await page.waitForSelector(".user-card"); await page.waitForTimeout(1300);
  await shot(page, `dashboard-signedout-${label}`, { fullPage: true });
  await ctx.close();

  // / signed in (alice) and carol (0 plays)
  for (const u of ["alice", "carol"]) {
    ({ ctx, page } = await ctxFor(w, h, u));
    await page.goto(svc.base + "/"); await page.waitForSelector(".user-card");
    await page.waitForSelector("#your-stats", { state: "visible" }); await page.waitForTimeout(1800);
    await shot(page, `dashboard-signedin-${u}-${label}`, { fullPage: true });
    await ctx.close();
  }

  // /wrapped sign-in overlay
  ({ ctx, page } = await ctxFor(w, h));
  await page.goto(svc.base + "/wrapped"); await page.waitForSelector("#login-form:not([hidden])"); await page.waitForTimeout(700);
  await shot(page, `wrapped-login-${label}`);
  await page.fill("#login-username", "alice"); await page.fill("#login-password", "wrong");
  await page.click("#login-submit"); await page.waitForFunction(() => document.getElementById("login-error").textContent);
  await shot(page, `wrapped-login-error-${label}`);
  await ctx.close();

  // /wrapped/<user> story slides
  for (const u of ["alice", "carol"]) {
    ({ ctx, page } = await ctxFor(w, h, u));
    await page.goto(svc.base + `/wrapped/${u}`);
    await page.waitForFunction(() => document.getElementById("cover-title")?.textContent !== "Your Year in Music" || document.getElementById("cover-user")?.textContent);
    await page.waitForTimeout(1500);
    for (let i = 0; i < 10; i++) {
      await shot(page, `story-${u}-${String(i).padStart(2, "0")}-${label}`);
      if (i < 9) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(1300); }
    }
    await ctx.close();
  }
}
await browser.close(); svc.stop(); nd.close();
console.log(`wrote ${prefix}-*.png to ${OUT}`);
