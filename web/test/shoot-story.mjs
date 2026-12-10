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
for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(svc.base + "/wrapped/dora");
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  await page.waitForTimeout(2600);
  await page.screenshot({ path: join(OUT, `${w}-00.png`) });
  const count = await page.locator("#slide-dots .slide-dot").count();
  for (let i = 1; i < count; i++) {
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(3000);
    await page.screenshot({ path: join(OUT, `${w}-${String(i).padStart(2, "0")}.png`) });
  }
  // playing state (real MP3 from the fake Navidrome when FAKE_STREAM_MP3 is set)
  const p2 = await ctx.newPage();
  await p2.goto(svc.base + "/wrapped/dora");
  await p2.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  await p2.click("#start-btn");
  await p2.waitForTimeout(3500);
  await p2.screenshot({ path: join(OUT, `${w}-playing.png`) });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
console.log("events", n, "->", OUT);
