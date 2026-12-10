#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-story.mjs — screenshots of every Wrapped story slide (1440 + 390), seeded records-only user. Output ../screenshots/story2 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "story2"); mkdirSync(OUT, { recursive: true });
const ROUTES = !!process.env.ROUTES;
const nd = await fakeNavidrome({ dora: "pw-dora", eli: "pw-eli", mo: "pw-mo" });
const svc = await startService({ NAVIDROME_URL: nd.url });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ART = [["Marlowe & Finch", "Paper Boats", "Folk"], ["Aurora Skies", "First Light", "Ambient"], ["Night Ledger", "Ruled Lines", "Post-Punk"], ["Quiet Orchard", "Windfall", "Indie"], ["Éloïse", "Marée", "Chanson"], ["The Long Weekend", "Sundays", "Indie"], ["Brass Tacks", "Horns", "Jazz"]];
const mk = (user, sh) => {
const events = [];
let n = 0;
for (let m = 0; m < 12; m++) for (let d = 1; d <= 27; d += 1) {
  if ((d * 7 + m) % 3 === 0) continue;
  const k = (m * 5 + d * 3) % 7, w = k < 2 ? 3 : k < 4 ? 2 : 1;
  for (let j = 0; j < w; j++) {
    const [ar, al, g] = ART[(k + sh + (j === 2 ? 1 : 0)) % 7];
    const t = (d + j) % 4;
    const hour = [22, 23, 8, 18, 21, 1, 13][(d + j) % 7];
    events.push({ username: user, trackId: `${al.replace(/\W/g, "")}-${t}`, title: ["Harbour", "Low Tide", "Paper Lanterns", "Undertow"][t] + (k ? ` ${k}` : ""), artist: ar, album: al, genre: g, durationSec: 215, playedMs: 200000, counted: true, playedAt: T(`2026-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(10 + j * 7).padStart(2, "0")}:00Z`) });
    n++;
  }
}
return events; };
const svc2 = ROUTES ? await startService({ NAVIDROME_URL: nd.url }) : null;
const post = async (sv, events) => { for (let i = 0; i < events.length; i += 400) await postJson(sv.base, "/api/events", { events: events.slice(i, i + 400) }); };
await post(svc, mk("dora", 0));
if (ROUTES) { await post(svc, mk("eli", 2).filter((_, i) => i % 2)); await post(svc, mk("mo", 3).filter((_, i) => i % 3)); await post(svc2, mk("dora", 0)); }
const OUTB = join(WEB, "..", "screenshots", "backdrop"); mkdirSync(OUTB, { recursive: true });
if (ROUTES) {
  const R = [["artist", "svc", "#/artist/Marlowe%20%26%20Finch"], ["album", "svc", "#/album/Paper%20Boats"], ["genre", "svc", "#/genre/Indie"], ["blend-alone", "svc2", "#/blend"], ["blend-pick", "svc", "#/blend"], ["blend-with", "svc", "#/blend?with=eli&period=all"]];
  const br = await chromium.launch();
  for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
    const ctx = await br.newContext({ viewport: { width: w, height: h } });
    await ctx.addInitScript((t) => { try { localStorage.setItem("nw-theme", t); } catch {} }, theme);
    for (const [name, which, hash] of R) {
      const sv = which === "svc2" ? svc2 : svc;
      await ctx.request.post(sv.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
      const page = await ctx.newPage();
      await page.goto(sv.base + "/"); await page.waitForTimeout(1200);
      await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForTimeout(2500);
      await page.screenshot({ path: join(OUTB, `routes-${name}-${w}-${theme}.png`), fullPage: true });
      await page.close();
    }
    await ctx.close();
  }
  await br.close(); svc.stop(); svc2.stop(); nd.close(); process.exit(0);
}
const only = process.env.ONLY ? process.env.ONLY.split(",") : ["cutpaper"];
const browser = await chromium.launch();
for (const v of only) for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  await ctx.addInitScript(([t, v]) => { try { localStorage.setItem("nw-theme", t); } catch {} try { if (v === "none") localStorage.setItem("nw-backdrop", "off"); } catch {} }, [theme, v]);
  const page = await ctx.newPage();
  await page.goto(svc.base + "/"); await page.waitForTimeout(2000);
  for (let y = 0; y < 8000; y += 400) { await page.evaluate((v) => window.scrollTo(0, v), y); await page.waitForTimeout(120); }
  await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUTB, `${v}-dashboard-${w}-${theme}.png`), fullPage: true });
  if (w === 390) {
    await page.goto(svc.base + "/wrapped/dora");
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    await page.waitForTimeout(2600);
    await page.screenshot({ path: join(OUTB, `${v}-story-${w}-${theme}.png`) });
  }
  if (w === 1440 && theme === "light" && v !== "none") { await page.goto(svc.base + "/#/blend"); await page.waitForTimeout(2500); await page.screenshot({ path: join(OUTB, `${v}-blend-1440-${theme}.png`), fullPage: true }); }
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
