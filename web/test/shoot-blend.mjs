#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-blend.mjs — screenshots of #/blend (1440 + 390 + dark), two seeded users. Output ../screenshots/blend */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "blend"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ carol: "pw-c", dave: "pw-d" });
const svc = await startService({ NAVIDROME_URL: nd.url });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ARTISTS = ["Marlowe & Finch", "Aurora Skies", "Night Ledger", "Quiet Orchard", "Éloïse", "The Long Weekend", "Brass Tacks", "Lil Uzi Vert", "Sigur Rós", "A Very Long Artist Name That Keeps Going Past Any Reasonable Column Width Indeed", "Hollow Pines", "Paper Lanterns Orchestra", "Cold Harbour", "Sundial", "Tin Roof Choir", "Wren", "Ferris & The Wheels"];
const GENRES = ["Folk", "Ambient", "Post-Punk", "Indie", "Jazz"];
const events = [];
const add = (user, ai, n, tag) => {
  for (let i = 0; i < n; i++) {
    const t = i % 4;
    events.push({ username: user, trackId: `${ai}-${t}`, title: ["Harbour", "Low Tide", "Paper Lanterns, Remastered Deluxe Edition With A Very Long Title", "Undertow"][t], artist: ARTISTS[ai], album: "Album " + ai, genre: GENRES[ai % 5], durationSec: 215, playedMs: 200000, counted: true, playedAt: T("2026-01-01T10:00:00Z") + (ai * 400 + i) * 3600 + (user === "carol" ? 60 : 0) });
  }
};
ARTISTS.forEach((_, ai) => { if (ai < 13) add("dave", ai, 260 - ai * 17 + (ai > 9 ? 60 : 0)); });
[0, 1, 2, 4, 7, 9, 13, 14, 15, 16].forEach((ai, k) => add("carol", ai, 80 - k * 6));
for (let i = 0; i < events.length; i += 400) await postJson(svc.base, "/api/events", { events: events.slice(i, i + 400) });
const browser = await chromium.launch();
for (const [w, h, dark] of [[1440, 900, false], [390, 844, false], [1440, 900, true]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: dark ? "dark" : "light" });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "carol", password: "pw-c" } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(svc.base + "/#/blend");
  await page.waitForSelector(".bl-big", { timeout: 8000 });
  await page.waitForTimeout(800);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  console.log(w, dark ? "dark" : "light", "horizontal overflow px:", overflow, "buttons:", await page.locator(".fx-rowplay").count());
  await page.screenshot({ path: join(OUT, `${w}${dark ? "-dark" : ""}.png`), fullPage: true });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
console.log("->", OUT);
