#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-calendar.mjs — dashboard listening calendar at 1440 / 390 (+ day panel). Output ../screenshots/calendar */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "calendar"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora" });
const svc = await startService({ NAVIDROME_URL: nd.url, TZ: "America/New_York" });
const ART = ["Marlowe & Finch", "Aurora Skies", "Night Ledger", "Quiet Orchard", "Éloïse"];
const events = [];
const start = Date.parse("2026-06-16T12:00:00Z");
for (let i = 0; i < 177; i++) {
  if ((i * 7) % 11 < 3 || (i > 60 && i < 75)) continue; // gaps
  const n = 1 + ((i * 5) % 9) + (i % 23 === 0 ? 14 : 0);
  for (let j = 0; j < n; j++) {
    const t = ["Harbour", "Low Tide", "Paper Lanterns", "Undertow"][(i + j) % 4];
    events.push({ username: "dora", trackId: `${t}-${i % 3}`, title: t, artist: ART[(i + j) % 5], album: "A", durationSec: 200, playedMs: 190000, counted: true, playedAt: Math.floor((start + i * 864e5 + j * 36e5) / 1000) });
  }
}
for (let i = 0; i < events.length; i += 400) await postJson(svc.base, "/api/events", { events: events.slice(i, i + 400) });
const browser = await chromium.launch();
for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(svc.base + "/");
  await page.waitForSelector("#calendar-card[data-ready]");
  const card = page.locator("#calendar-card");
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  await card.screenshot({ path: join(OUT, `${w}-calendar.png`) });
  const cell = page.locator(".cal-d[data-l]").nth(60);
  await cell.click();
  await page.waitForSelector("#cal-day:not([hidden]) ol");
  await page.waitForTimeout(300);
  await card.screenshot({ path: join(OUT, `${w}-calendar-day.png`) });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
console.log("events", events.length, "->", OUT);
