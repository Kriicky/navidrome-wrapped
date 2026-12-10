#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-sharecard.mjs — saves the share card PNGs (story + square) for a seeded user, incl. long names. Output ../screenshots/sharecard */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "sharecard"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora" });
const svc = await startService({ NAVIDROME_URL: nd.url });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ART = [["Marlowe & Finch", "Paper Boats", "Folk"], ["The Extraordinarily Long-Named Orchestra of Quiet Orchards", "Windfall Suite for Strings and Distant Weather", "Indie"], ["Night Ledger", "Ruled Lines", "Post-Punk"], ["Éloïse", "Marée", "Chanson"], ["Brass Tacks", "Horns", "Jazz"], ["Aurora Skies", "First Light", "Ambient"]];
const events = [];
for (let m = 0; m < 12; m++) for (let d = 1; d <= 27; d++) {
  if ((d * 7 + m) % 3 === 0) continue;
  const k = (m * 5 + d * 3) % 6, w = k < 2 ? 3 : 1;
  for (let j = 0; j < w; j++) {
    const [ar, al, g] = ART[k], t = (d + j) % 5;
    events.push({ username: "dora", trackId: `${al.replace(/\W/g, "").slice(0, 12)}-${t}`, title: ["Harbour", "Low Tide", "A Track Title That Is Considerably Too Long To Fit On A Single Line Here", "Undertow", "Marée Haute"][t], artist: ar, album: al, genre: g, durationSec: 215, playedMs: 200000, counted: true, playedAt: T(`2026-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}T20:${String(10 + j).padStart(2, "0")}:00Z`) });
  }
}
for (let i = 0; i < events.length; i += 400) await postJson(svc.base, "/api/events", { events: events.slice(i, i + 400) });
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
await page.goto(svc.base + "/wrapped/dora");
await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
for (const [btn, name] of [["#card-btn", "story.png"], ["#card-square-btn", "square.png"]]) {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator(btn).dispatchEvent("click")]);
  await dl.saveAs(join(OUT, name));
}
await browser.close(); svc.stop(); nd.close();
console.log("->", OUT);
