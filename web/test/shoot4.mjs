#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** shoot4.mjs — records-only user (no snapshots): dashboard year / month, story. Output ../screenshots/round4 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const { chromium } = await import("playwright");
const OUT = join(WEB, "..", "screenshots", "round4"); mkdirSync(OUT, { recursive: true });
const nd = await fakeNavidrome({ dora: "pw-dora" });
const svc = await startService({ NAVIDROME_URL: nd.url });
await postJson(svc.base, "/api/users-list", { users: [{ username: "dora" }] });
const T = (s) => Math.floor(Date.parse(s) / 1000);
const A = [["Aurora Skies", "First Light", "t1", "Dawn"], ["Marlowe & Finch", "Paper Boats", "t2", "Harbour"], ["Éloïse", "Sel", "t3", "Marée"], ["Night Ledger", "Ink", "t4", "Ruled Lines"], ["Quiet Orchard", "Windfall", "t5", "Pears"]];
let n = 0;
for (let m = 0; m < 12; m++) for (let d = 1; d < 25; d += 2) { const [ar, al, id, ti] = A[(m * 7 + d) % 5];
  await postJson(svc.base, "/api/event", { username: "dora", trackId: id, title: ti, artist: ar, album: al, albumId: "al" + id, durationSec: 210, playedMs: 200000, counted: true, genre: ["Folk", "Indie"][n++ % 2], playedAt: T(`2026-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}T${8 + (d % 12)}:10:00Z`) }); }
const browser = await chromium.launch();
for (const theme of ["light", "dark"]) for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
  await ctx.request.post(svc.base + "/api/login", { data: { username: "dora", password: "pw-dora" } });
  const page = await ctx.newPage();
  await page.addInitScript((t) => localStorage.setItem("nw-theme", t), theme);
  const S = (n) => page.screenshot({ path: join(OUT, `${theme}-${w}-${n}.png`), fullPage: true });
  await page.goto(svc.base + "/"); await page.waitForSelector("#top-artists-list .x-row"); await page.waitForTimeout(1500); await S("dash-year");
  await page.selectOption("#period-sub", "2026-11"); await page.waitForTimeout(1500); await S("dash-month");
  await page.goto(svc.base + "/wrapped/dora"); await page.waitForTimeout(1800); await S("story-cover");
  for (let i = 0; i < 3; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(1200); }
  await page.screenshot({ path: join(OUT, `${theme}-${w}-story-3.png`) });
  await ctx.close();
}
await browser.close(); svc.stop(); nd.close();
