// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-story-fx.mjs - story backdrop: 3 consecutive slides + a mid-transition frame, 390 light/dark. Output ../screenshots/story-fx */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { overlaps } from "./story-overlap.mjs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "story-fx"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora" });
const svc = await startService({ NAVIDROME_URL: nd.url });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ART = [["Marlowe & Finch", "Paper Boats", "Folk"], ["Aurora Skies", "First Light", "Ambient"], ["Night Ledger", "Ruled Lines", "Post-Punk"], ["Quiet Orchard", "Windfall", "Indie"], ["Éloïse", "Marée", "Chanson"], ["The Long Weekend", "Sundays", "Indie"], ["Brass Tacks", "Horns", "Jazz"]];
const events = [];
let n = 0;
for (let m = 0; m < 12; m++) for (let d = 1; d <= 27; d += 1) {
  if ((d * 7 + m) % 3 === 0) continue;
  const k = (m * 5 + d * 3) % 7, w = k < 2 ? 3 : k < 4 ? 2 : 1;
  for (let j = 0; j < w; j++) {
    const [ar, al, g] = ART[(k + (j === 2 ? 1 : 0)) % 7];
    const t = (d + j) % 4;
    const hour = [22, 23, 8, 18, 21, 1, 13][(d + j) % 7];
    events.push({ username: "dora", trackId: `${al.replace(/\W/g, "")}-${t}`, title: ["Harbour", "Low Tide", "Paper Lanterns", "Undertow"][t] + (k ? ` ${k}` : ""), artist: ar, album: al, genre: g, durationSec: 215, playedMs: 200000, counted: true, playedAt: T(`2026-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(10 + j * 7).padStart(2, "0")}:00Z`) });
    n++;
  }
}
for (let i = 0; i < events.length; i += 400) await postJson(svc.base, "/api/events", { events: events.slice(i, i + 400) });
const browser = await chromium.launch();
for (const [vw, vh, theme] of [[390, 844, "light"], [1440, 900, "light"]]) {
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
  await ctx.addInitScript((t) => { try { localStorage.setItem("nw-theme", t); } catch {} }, theme);
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.goto(svc.base + "/wrapped/dora");
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  await page.waitForTimeout(2400);
  const shot = (n) => page.screenshot({ path: join(OUT, `${vw}-${theme}-${n}.png`) });
  await shot("needle0-before");
  await page.evaluate(() => document.getElementById("start-btn").click());
  const t0 = Date.now();
  for (const [ms, n] of [[300, "needle1-swing"], [620, "needle2-contact"], [1100, "needle3-spinup"], [1650, "needle4-wipe"], [2400, "needle5-first"]]) {
    await page.waitForTimeout(Math.max(0, ms - (Date.now() - t0)));
    await shot(n);
  }
  await page.waitForTimeout(800);
  // forward transition (slide 1 -> 2) and back (2 -> 1): mid frames
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(330); await shot("tx-fwd-mid");
  await page.waitForTimeout(1400); await shot("tx-fwd-end");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(330); await shot("tx-back-mid");
  await page.waitForTimeout(1400); await shot("tx-back-end");
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
