#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot-story-streak.mjs — the B3 streak slide at 390 light/dark + 1440 (dense user "dora", sparse user "kri"). Usage: node shoot-story-streak.mjs <label> → ../screenshots/story-streak/<label>-*.png */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { overlaps } from "./story-overlap.mjs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const label = process.argv[2] || "after";
const OUT = join(WEB, "..", "screenshots", "story-streak"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora", kri: "pw-kri" });
const svc = await startService({ NAVIDROME_URL: nd.url });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const ART = [["Marlowe & Finch", "Paper Boats", "Folk"], ["Aurora Skies", "First Light", "Ambient"], ["Night Ledger", "Ruled Lines", "Post-Punk"], ["Quiet Orchard", "Windfall", "Indie"]];
const ev = (username, iso, j = 0) => { const [ar, al, g] = ART[j % 4]; return { username, trackId: `${al.replace(/\W/g, "")}-${j % 3}`, title: `Song ${j % 3}`, artist: ar, album: al, genre: g, durationSec: 215, playedMs: 200000, counted: true, playedAt: T(iso) }; };
const pad = (n) => String(n).padStart(2, "0");
const dora = [], kri = [];
for (let m = 0; m < 12; m++) for (let d = 1; d <= 27; d++) { if ((d * 7 + m) % 3 === 0) continue; const w = 1 + ((m * 5 + d * 3) % 4); for (let j = 0; j < w; j++) dora.push(ev("dora", `2026-${pad(m + 1)}-${pad(d)}T${pad(8 + j * 3)}:10:00Z`, d + j)); }
for (let d = 18; d <= 30; d++) for (let j = 0; j < 2 + (d % 3); j++) dora.push(ev("dora", `2026-09-${pad(d)}T1${j}:30:00Z`, j)); // a 2-week run
for (const [mo, d] of [[3, 4], [3, 5], [3, 6], [5, 12], [7, 1], [7, 2], [10, 9], [11, 20], [12, 8], [12, 9]]) for (let j = 0; j < 3; j++) kri.push(ev("kri", `2026-${pad(mo)}-${pad(d)}T1${j}:00:00Z`, j));
for (const [u, arr] of [["dora", dora], ["kri", kri]]) for (let i = 0; i < arr.length; i += 400) await postJson(svc.base, "/api/events", { events: arr.slice(i, i + 400) });
let fails = 0;
const browser = await chromium.launch();
for (const [user, pw, shots] of [["dora", "pw-dora", [[390, 844, "light"], [390, 844, "dark"], [1440, 900, "light"]]], ["kri", "pw-kri", [[390, 844, "light"]]]]) for (const [w, h, scheme] of shots) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme });
  await ctx.request.post(svc.base + "/api/login", { data: { username: user, password: pw } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(svc.base + `/wrapped/${user}`);
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  await page.waitForTimeout(800);
  for (let i = 0; i < 12 && (await page.evaluate(() => document.querySelector(".st-slide.is-active")?.dataset.key)) !== "streak"; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(150); }
  await page.waitForTimeout(2800);
  { const bad = await overlaps(page); if (bad.length) { fails++; console.log(`OVERLAP ${user}-${w}-${scheme}:`, bad.join(" | ")); } }
  await page.screenshot({ path: join(OUT, `${label}-${user}-${w}-${scheme}.png`) });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
console.log("->", OUT, fails ? `OVERLAP FAILURES: ${fails}` : "overlap check clear"); process.exit(fails ? 1 : 0);
