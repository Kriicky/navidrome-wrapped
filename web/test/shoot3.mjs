#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot3.mjs — round-3 visual QA screenshots into ../screenshots/round3 (not part of npm test: no .test.) */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(WEB, "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(ROOT, "screenshots", "round3"); mkdirSync(OUT, { recursive: true });
const tag = process.argv[2] || "a";
const nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
const svc = await startService({ NAVIDROME_URL: nd.url });
await postJson(svc.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }, { username: "empty" }] });
const seed = spawnSync("node", [join(ROOT, "scripts", "seed-test-data.js")], { env: { ...process.env, SEED_URL: svc.base }, encoding: "utf8" });
if (seed.status) { console.error(seed.stderr); process.exit(1); }
const LONG = "The Extraordinarily Long-Winded Orchestra of Unnecessarily Verbose Names and Their Many Friends 🎷🎺🎻";
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ev = (o) => postJson(svc.base, "/api/event", { username: "alice", durationSec: 200, playedMs: 200000, counted: true, ...o });
for (let i = 0; i < 6; i++) {
  await ev({ artist: LONG, album: "Album " + LONG, albumId: "alL", trackId: "tL", title: "Track " + LONG, playedAt: T("2026-11-1" + i + "T10:00:00Z"), albumTrackCount: 12 });
  await ev({ artist: "مرحبا بالعالم موسيقى عربية طويلة جدا جدا جدا جدا جدا جدا", album: "ألبوم", albumId: "alR", trackId: "tR", title: "أغنية طويلة جدا جدا جدا جدا جدا جدا جدا جدا جدا", playedAt: T("2026-10-1" + i + "T10:00:00Z") });
  await ev({ artist: "A".repeat(90), album: "B".repeat(85), albumId: "alN", trackId: "tN", title: "C".repeat(88), playedAt: T("2026-09-1" + i + "T10:00:00Z") });
}
const browser = await chromium.launch();
const logs = [];
async function ctxFor(w, h, theme, user) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
  if (user) { const r = await ctx.request.post(svc.base + "/api/login", { data: { username: user, password: "pw-" + user } }); if (!r.ok()) throw new Error("login " + r.status()); }
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error" || m.type()==="warning") logs.push(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => logs.push("pageerror " + e.message));
  await page.addInitScript(([t, u]) => { localStorage.setItem("nw-theme", t); if (u) localStorage.setItem("nw-user", u); }, [theme, user]);
  return { ctx, page };
}
const only = process.argv[3];
for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
  const S = (page, n, o = {}) => page.screenshot({ path: join(OUT, `${tag}-${theme}-${w}-${n}.png`), fullPage: true, ...o });
  const svc2 = await startService({ NAVIDROME_URL: nd.url });
  await postJson(svc2.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }] });
  let { ctx, page } = await ctxFor(w, h, theme);
  await page.goto(svc2.base + "/"); await page.waitForSelector(".user-card"); await page.waitForTimeout(1200);
  await S(page, "signedout");
  await page.click("[data-sign-in=alice]"); await page.waitForSelector("#dash-signin:not([hidden])"); await page.waitForTimeout(400);
  await S(page, "signin-empty");
  await page.fill("#dash-login-password", "bad"); await page.click("#dash-login-submit");
  await page.waitForFunction(() => document.getElementById("dash-login-error").textContent); await page.waitForTimeout(300);
  await S(page, "signin-error");
  for (let i = 0; i < 5; i++) { await page.fill("#dash-login-password", "bad"); await page.click("#dash-login-submit"); await page.waitForTimeout(250); }
  await page.waitForTimeout(400); await S(page, "signin-429");
  await ctx.close(); svc2.stop();
  // focus ring via keyboard
  ({ ctx, page } = await ctxFor(w, h, theme));
  await page.goto(svc.base + "/"); await page.waitForSelector(".user-card");
  await page.click("[data-sign-in=bob]"); await page.waitForSelector("#dash-signin:not([hidden])");
  for (const n of ["tab-user", "tab-pass", "tab-submit"]) { await page.keyboard.press("Tab"); await page.waitForTimeout(150); await page.locator("#dash-signin").screenshot({ path: join(OUT, `${tag}-${theme}-${w}-${n}.png`) }); }
  await ctx.close();
  // signed in
  ({ ctx, page } = await ctxFor(w, h, theme, "alice"));
  await page.goto(svc.base + "/"); await page.waitForSelector("#your-stats", { state: "visible" }); await page.waitForTimeout(2000);
  await S(page, "dash-year");
  const pe = await page.$("#period-year");
  if (pe) { const opts = await page.$$eval("#period-year option", (o) => o.map((x) => x.value + "|" + x.textContent)); console.log(theme, w, "years", opts.join(",")); 
    const subs = await page.$$eval("#period-sub option", (o) => o.map((x) => x.value + "|" + x.textContent)); console.log("subs", subs.slice(0,6).join(",")); 
    const en = await page.$$eval("#period-sub option:not([disabled])", (o) => o.map((x) => x.value)); console.log("enabled subs", en.join(","));
    if (en.length > 1) { await page.selectOption("#period-sub", en[1]); await page.waitForTimeout(1500); await S(page, "dash-sub"); } }
  await page.evaluate(() => document.querySelector('.filter-btn[data-period="all"]')?.click()); await page.waitForTimeout(1800); await S(page, "dash-all");
  await page.evaluate(() => { const s = document.getElementById("period-year"); if (s) { s.value = [...s.options].map(o=>o.value).find(v=>/^\d{4}$/.test(v) && v!=="2026") || s.value; s.dispatchEvent(new Event("change", {bubbles:true})); } }); await page.waitForTimeout(1500); await S(page, "dash-other-year");
  for (const [n, hash] of [["artist", "artist/" + encodeURIComponent("Aurora Skies") + "?period=2026"], ["artist-long", "artist/" + encodeURIComponent(LONG) + "?period=all"], ["artist-rtl", "artist/" + encodeURIComponent("مرحبا بالعالم موسيقى عربية طويلة جدا جدا جدا جدا جدا جدا") + "?period=all"], ["artist-nospace", "artist/" + "A".repeat(90) + "?period=all"], ["album", "album/alL?period=all"], ["album-n", "album/alN?period=all"], ["track", "track/tL?period=all"], ["track-n", "track/tN?period=all"], ["track-r", "track/tR?period=all"]]) {
    await page.goto(svc.base + "/#/" + hash); await page.reload(); await page.waitForTimeout(1500);
    console.log(theme, w, n, "overflow", await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth));
    await S(page, "d-" + n);
  }
  await ctx.close();
  // empty
  ({ ctx, page } = await ctxFor(w, h, theme, "alice"));
  await page.goto(svc.base + "/#/artist/Nobody?period=2026-12"); await page.waitForTimeout(1500); await S(page, "d-empty"); await ctx.close();
  // story
  ({ ctx, page } = await ctxFor(w, h, theme, "alice"));
  await page.goto(svc.base + "/wrapped/alice"); await page.waitForTimeout(1800);
  for (let i = 0; i < 10; i++) { await S(page, "story-" + String(i).padStart(2, "0"), { fullPage: false }); await page.keyboard.press("ArrowRight"); await page.waitForTimeout(1200); }
  await ctx.close();
  // loading shift: slow API
  ({ ctx, page } = await ctxFor(w, h, theme, "alice"));
  await page.route("**/api/**", async (r) => { await new Promise((x) => setTimeout(x, 1200)); r.continue(); });
  await page.goto(svc.base + "/"); await page.waitForTimeout(500); await S(page, "loading", { fullPage: false });
  await ctx.close();
}
console.log([...new Set(logs)].join("\n"));
await browser.close(); svc.stop(); nd.close();
