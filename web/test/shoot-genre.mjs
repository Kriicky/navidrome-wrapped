#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-dash.mjs — dashboard + detail views, full page, light/dark, 1440 + 390. Output ../screenshots/$SHOT_DIR (default dash2) */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", process.env.SHOT_DIR || "dash2"); mkdirSync(OUT, { recursive: true });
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
for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, deviceScaleFactor: 1 });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  await page.addInitScript((t) => localStorage.setItem("nw-theme", t), theme);
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(svc.base + "/");
  await page.waitForSelector("#top-artists-list .x-row");
  await page.waitForTimeout(1500);
  await page.locator("#top-genres-list").scrollIntoViewIfNeeded(); await page.waitForTimeout(800);
  await page.locator("#top-genres-list").screenshot({ path: join(OUT, `${theme}-${w}-genres.png`) });
  await page.click("#top-genres-list a.x-row >> nth=0");
  await page.waitForSelector("h1.dv-title"); await page.waitForSelector(".fx-rowplay"); await page.waitForTimeout(2000);
  console.log(theme, w, await page.locator("h1.dv-title").textContent(), await page.locator(".fx-rowplay").count());
  await page.screenshot({ path: join(OUT, `${theme}-${w}-genre.png`), fullPage: true });
  if (w === 1440 && theme === "light") {
    await page.click(".dv-item .fx-rowplay >> nth=1"); await page.waitForTimeout(2500);
    console.log("dock hidden?", await page.locator("#fx-dock").isHidden(), "pressed", await page.getAttribute(".dv-item .fx-rowplay >> nth=1", "aria-pressed"));
    await page.screenshot({ path: join(OUT, `${theme}-${w}-genre-playing.png`) });
  }
  await page.goto(svc.base + "/#/artist/" + encodeURIComponent("Night Ledger") + "?period=2026");
  await page.waitForSelector("h1.dv-title"); await page.waitForSelector(".fx-rowplay"); await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, `${theme}-${w}-artist.png`), fullPage: true });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
console.log("->", OUT);
