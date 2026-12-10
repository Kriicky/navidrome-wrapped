#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot5.mjs — round 5 polish shots (records-only user): ledger, comparison, timeline, hour chart, story. Output ../screenshots/round5 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "round5"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora", emil: "pw-emil" });
const svc = await startService({ NAVIDROME_URL: nd.url });
await postJson(svc.base, "/api/users-list", { users: [{ username: "dora" }, { username: "emil" }] });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const A = [["Aurora Skies", "First Light", "t1", "Dawn"], ["Marlowe & Finch", "Paper Boats", "t2", "Harbour"], ["Éloïse", "Sel", "t3", "Marée"], ["Night Ledger", "Ink", "t4", "Ruled Lines"], ["Quiet Orchard", "Windfall", "t5", "Pears"]];
let n = 0;
for (let m = 0; m < 12; m++) for (let d = 1; d < 25; d += 2) { const [ar, al, id, ti] = A[(m * 7 + d) % 5];
  await postJson(svc.base, "/api/event", { username: "dora", trackId: id, title: ti, artist: ar, album: al, albumId: "al" + id, durationSec: 210, playedMs: 200000, counted: true, genre: ["Folk", "Indie"][n++ % 2], playedAt: T(`2026-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}T${(d === 7 ? 23 : 8 + (d % 12))}:10:00Z`) }); }
for (const h of [9, 10, 11]) await postJson(svc.base, "/api/event", { username: "dora", trackId: "t2", title: "Harbour", artist: "Marlowe & Finch", album: "Paper Boats", albumId: "alt2", durationSec: 210, playedMs: 200000, counted: true, playedAt: T(`2026-11-02T${h}:10:00Z`) });
for (const [mo, n] of [[3, 6], [6, 2], [7, 9]]) for (let i = 0; i < n; i++) await postJson(svc.base, "/api/event", { username: "emil", trackId: "t1", title: "Dawn", artist: "Aurora Skies", album: "First Light", albumId: "alt1", durationSec: 200, playedMs: 190000, counted: true, playedAt: T(`2026-0${mo}-${10 + i}T12:00:00Z`) });
const browser = await chromium.launch();
for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  await page.addInitScript((t) => localStorage.setItem("nw-theme", t), theme);
  const S = (n) => page.screenshot({ path: join(OUT, `${theme}-${w}-${n}.png`), fullPage: true });
  const E = (sel, n) => page.locator(sel).first().screenshot({ path: join(OUT, `${theme}-${w}-${n}.png`) });
  await page.goto(svc.base + "/"); await page.waitForSelector("#top-artists-list .x-row"); await page.waitForTimeout(1500); await S("dash-year");
  await E("#stats-grid", "ledger"); await E("#timeline-card", "timeline-year"); await E("#histograms", "hour-day");
  await page.selectOption("#period-sub", "2026-11"); await page.waitForTimeout(1500); await S("dash-month");
  await E("#highlights", "compare");
  await page.selectOption("#period-sub", "2026-W45"); await page.waitForTimeout(1200); await E("#highlights", "compare-week"); await E("#timeline-card", "timeline-week");
  await page.selectOption("#period-sub", "2026-11"); await page.waitForTimeout(1200); await E("#timeline-card", "timeline-month");
  await page.goto(svc.base + "/#/artist/Night%20Ledger?period=2026"); await page.waitForSelector("h1.dv-title"); await page.waitForTimeout(1200); await S("detail-artist");
  await page.goto(svc.base + "/#/artist/Night%20Ledger?period=2025-03"); await page.waitForTimeout(1500); await S("detail-empty");
  await page.goto(svc.base + "/wrapped/dora"); await page.waitForTimeout(1800); await S("story-cover");
  for (let i = 0; i < 9; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(900); await page.screenshot({ path: join(OUT, `${theme}-${w}-story-${i + 1}.png`) }); }
  await ctx.close();
  const c2 = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
  await c2.request.post(svc.base + "/api/login", { data: { username: "emil", password: "pw-emil" } });
  const p2 = await c2.newPage(); await p2.addInitScript((t) => localStorage.setItem("nw-theme", t), theme);
  await p2.goto(svc.base + "/"); await p2.waitForSelector("#timeline .timeline-month"); await p2.waitForTimeout(1500);
  await p2.locator("#timeline-card").screenshot({ path: join(OUT, `${theme}-${w}-timeline-sparse.png`) });
  await p2.locator("#highlights").screenshot({ path: join(OUT, `${theme}-${w}-compare-sparse.png`) }).catch(() => {});
  await c2.close();
}
await browser.close(); svc.stop(); nd.close();
