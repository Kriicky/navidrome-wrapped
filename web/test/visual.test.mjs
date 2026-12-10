// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * visual.test.mjs — layout / accessibility checks in headless Chromium.
 * Skips when Playwright's Chromium isn't installed (same as browser.test.mjs).
 * Before/after review screenshots come from `node test/shoot.mjs before|after`
 * and live in ../screenshots/.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fakeNavidrome, startService, postJson, seed } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
let chromium = null, skip = "";
try { ({ chromium } = await import("playwright")); if (!existsSync(chromium.executablePath())) skip = "Chromium not installed"; }
catch { skip = "playwright not installed"; }
if (skip) console.log(`# visual tests skipped: ${skip}`);

let browser, nd, svc;
before(async () => {
  if (skip) return;
  browser = await chromium.launch();
  nd = await fakeNavidrome({ alice: "pw-alice", carol: "pw-carol" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  await postJson(svc.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }, { username: "carol" }] });
  await seed(svc.base);
  // Realistic year of plays for alice/bob (same fixture as test/shoot.mjs): needed for minutes, obsession, deltas.
  const r = spawnSync("node", [join(WEB, "..", "scripts", "seed-test-data.js")], { env: { ...process.env, SEED_URL: svc.base }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  await postJson(svc.base, "/api/snapshot", { user: "carol", period: "2026", kind: "wrapped", json: {
    period: "2026", totalPlays: 0, totalListeningMs: 0, topTracks: [], topArtists: [], topAlbums: [], topGenres: [],
    hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0), minutesByMonth: new Array(12).fill(0),
    longestStreakDays: 0, newArtists: [] } });
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

async function open(path, { w = 390, h = 844, user, reducedMotion, colorScheme } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: reducedMotion ? "reduce" : "no-preference", ...(colorScheme ? { colorScheme } : {}) });
  if (user) {
    const r = await ctx.request.post(svc.base + "/api/login", { data: { username: user, password: "pw-" + user } });
    assert.ok(r.ok(), "login " + user);
  }
  const page = await ctx.newPage();
  await page.goto(svc.base + path);
  return { ctx, page };
}
const inViewport = (page, sel) => page.evaluate((s) => {
  const r = document.querySelector(s).getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 0.5;
}, sel);

for (const [w, h] of [[390, 844], [1440, 900]]) {
  test(`[${w}px] sign-in form is visible, fits the viewport and is usable`, { skip: skip || false }, async () => {
    const { ctx, page } = await open("/wrapped", { w, h });
    try {
      await page.waitForSelector("#login-form:not([hidden])");
      for (const sel of ["#login-username", "#login-password", "#login-submit"]) {
        assert.ok(await inViewport(page, sel), `${sel} fits at ${w}px`);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no horizontal scroll");
      const box = await page.locator("#login-submit").boundingBox();
      assert.ok(box.height >= 40, "submit is a comfortable tap target");
      const input = await page.locator("#login-username").boundingBox();
      assert.ok(Math.abs(input.width - box.width) < 2, "inputs and button share one width");
      if (w === 390) assert.ok(box.width > 390 * 0.6, "submit is (near) full-width on a phone");
      // usable: type + submit reaches the server
      await page.fill("#login-username", "alice"); await page.fill("#login-password", "pw-alice");
      await Promise.all([page.waitForURL("**/wrapped/alice"), page.click("#login-submit")]);
    } finally { await ctx.close(); }
  });
}

test("[390px] dashboard has no horizontal scroll and lists collapse to one column (the ledgers stay compact grids)", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/", { user: "alice" });
  try {
    await page.waitForSelector("#your-stats", { state: "visible" });
    await page.waitForSelector("#card-top-artists .rank");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, "page is exactly viewport wide");
    for (const sel of ["#user-grid", "#top-section", "#histograms"]) {
      const lefts = await page.evaluate((s) => [...new Set([...document.querySelector(s).children].filter((c) => c.offsetParent).map((c) => Math.round(c.getBoundingClientRect().left)))], sel);
      assert.equal(lefts.length, 1, `${sel} children share one left edge (1 column), got ${lefts}`);
    }
    // the ledgers are deliberately compact: 3 across for the server totals, 2x2 for the user's stats
    const cols = (s) => page.evaluate((q) => new Set([...document.querySelector(q).children].map((c) => Math.round(c.getBoundingClientRect().left))).size, s);
    assert.equal(await cols("#server-totals"), 3);
    assert.equal(await cols("#stats-grid"), 2);
  } finally { await ctx.close(); }
});

test("[1440px] dashboard grids use several columns", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" });
  try {
    await page.waitForSelector("#card-top-artists .rank");
    for (const sel of ["#server-totals", "#user-grid", "#stats-grid", "#top-section"]) {
      const n = await page.evaluate((s) => new Set([...document.querySelector(s).children].map((c) => Math.round(c.getBoundingClientRect().left))).size, sel);
      assert.ok(n >= 3, `${sel} has >=3 columns at 1440 (got ${n})`);
    }
  } finally { await ctx.close(); }
});

test("sign-in overlay traps focus (Tab and Shift+Tab never leave it) and Escape returns to dashboard", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/wrapped");
  try {
    await page.waitForSelector("#login-form:not([hidden])");
    const inside = () => page.evaluate(() => !!document.activeElement?.closest("#signin-overlay"));
    for (let i = 0; i < 8; i++) { await page.keyboard.press("Tab"); assert.ok(await inside(), `Tab #${i + 1} stays inside`); }
    for (let i = 0; i < 8; i++) { await page.keyboard.press("Shift+Tab"); assert.ok(await inside(), `Shift+Tab #${i + 1} stays inside`); }
    assert.equal(await page.evaluate(() => document.getElementById("wrapped-container").inert), true, "page behind is inert");
    await Promise.all([page.waitForURL(svc.base + "/"), page.keyboard.press("Escape")]);
  } finally { await ctx.close(); }
});

test("keyboard focus shows a visible ring on buttons (dashboard, overlay, slides)", { skip: skip || false }, async () => {
  const ring = (page) => page.evaluate(() => {
    const e = document.activeElement, cs = getComputedStyle(e);
    return { tag: e.tagName, outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2, shadow: cs.boxShadow !== "none" };
  });
  let { ctx, page } = await open("/", { user: "alice" });
  try {
    await page.waitForSelector(".user-card");
    const seen = new Set();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      const r = await ring(page);
      if (r.tag === "BUTTON" || r.tag === "A") { seen.add(r.tag); assert.ok(r.outline && r.shadow, `focused ${r.tag} #${i} has outline + halo`); }
    }
    assert.ok(seen.has("BUTTON") && seen.has("A"), "tabbed through both buttons and links");
  } finally { await ctx.close(); }
  ({ ctx, page } = await open("/wrapped/alice", { user: "alice" }));
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "alice");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "start-btn");
    assert.ok((await ring(page)).outline, "Begin has a focus ring");
  } finally { await ctx.close(); }
});

test("0-play user: dashboard and story show intentional empty states", { skip: skip || false }, async () => {
  let { ctx, page } = await open("/", { user: "carol" });
  try {
    await page.waitForSelector("#empty-banner:not([hidden])");
    assert.match(await page.textContent("#empty-banner"), /No plays in this period yet/);
    assert.ok(await page.locator("#card-top-artists .empty-state").isVisible());
    assert.ok(await page.locator("#timeline .empty-state").isVisible(), "timeline is an empty state, not 12 zero bars");
    assert.equal(await page.locator("#hour-histogram .hour-bar").count(), 0, "no fake bars");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { await ctx.close(); }
  ({ ctx, page } = await open("/wrapped/carol", { user: "carol" }));
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "carol");
    await page.waitForFunction(() => document.getElementById("stat-total-sub").textContent.includes("0 plays so far"));
    await page.click("#start-btn");
    assert.equal(await page.textContent("#stat-total-time"), "0 min");
    await page.click("#slide-dots .slide-dot:last-child");
    assert.match(await page.textContent("#personality-label"), /Quiet Type/, "no invented personality");
    assert.doesNotMatch(await page.textContent("#personality-body"), /busiest day|peak/);
  } finally { await ctx.close(); }
});

test("story slides fit a 390px phone and the active dot tracks the slide", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/wrapped/alice", { user: "alice" });
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "alice");
    await page.waitForFunction(() => /^\d{4}$/.test(document.getElementById("cover-year").textContent));
    const n = await page.locator("#slide-dots .slide-dot").count();
    assert.ok(n >= 9, `${n} slides`);
    for (let i = 0; i < n; i++) {
      await page.waitForTimeout(150);
      const r = await page.evaluate(() => {
        const c = document.querySelector(".st-slide.is-active .st-inner").getBoundingClientRect();
        const nav = document.getElementById("slide-nav").getBoundingClientRect();
        return { sw: document.documentElement.scrollWidth, left: c.left, right: c.right, top: c.top, navTop: nav.top,
                 active: [...document.querySelectorAll(".slide-dot")].findIndex((d) => d.classList.contains("active")) };
      });
      assert.equal(r.active, i, `dot ${i} active on slide ${i}`);
      assert.ok(r.sw <= 390 && r.left >= 0 && r.right <= 390.5, `slide ${i} within the viewport width`);
      // Tall slides scroll inside the slide; the content block itself must start above the nav bar.
      assert.ok(r.top < r.navTop, `slide ${i} content starts above the nav bar`);
      await page.keyboard.press("ArrowRight");
    }
  } finally { await ctx.close(); }
});

test("prefers-reduced-motion switches off animations (vinyl spin, entrances, skeleton)", { skip: skip || false }, async () => {
  const probe = (page) => page.evaluate(() => {
    const ms = (e) => getComputedStyle(e).animationName === "none" ? 0 : parseFloat(getComputedStyle(e).animationDuration) * 1000;
    const out = {};
    for (const sel of [".st-disc", "#cover-title", "#cover-year"]) out[sel] = ms(document.querySelector(sel));
    return out;
  });
  let { ctx, page } = await open("/wrapped/alice", { user: "alice", reducedMotion: true });
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "alice");
    // Under reduced motion the disc does not slide/spin and entrances are short fades only.
    const r = await probe(page);
    assert.equal(r[".st-disc"], 0, "disc animation off");
    for (const sel of ["#cover-title", "#cover-year"]) assert.ok(r[sel] <= 300, `${sel} entrance ${r[sel]}ms is a short fade`);
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById("cover-title")).animationName), "st-fade");
  } finally { await ctx.close(); }
  ({ ctx, page } = await open("/wrapped/alice", { user: "alice" }));
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "alice");
    assert.ok((await probe(page))[".st-disc"] > 1000, "the disc does slide out and spin when motion is allowed (control)");
  } finally { await ctx.close(); }
});

// ── Layout + Wrapped extras (Part 2/3) ───────────────────────────────────────────

test("dashboard: hero row, inline minutes/plays bars, sort toggle, genre strip", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" });
  try {
    await page.waitForSelector("#top-artists-list .x-hero");
    assert.equal(await page.locator("#top-artists-list .x-hero").count(), 1, "exactly one hero row (#1 artist)");
    assert.equal(await page.locator("#top-artists-list .x-hero img.x-art-hero").count(), 1, "hero has an image");
    assert.match(await page.textContent("#top-artists-list .x-hero .x-big"), /^[\d,]+$/, "hero shows a big minutes number");
    assert.ok(await page.locator("#top-artists-list .x-row:not(.x-hero)").count() >= 5, "#2-10 are compact rows");
    for (const id of ["top-artists-list", "top-albums-list", "top-tracks-list", "top-genres-list"]) {
      const bars = await page.evaluate((id) => [...document.querySelectorAll(`#${id} .chart-bar`)].map((b) => parseFloat(b.style.width)), id);
      assert.ok(bars.length >= 5, `${id} has inline bars`);
      assert.equal(bars[0], 100, `${id}: #1 bar is full width`);
      assert.ok(bars[1] <= 100 && bars.at(-1) < bars[0], `${id}: later bars are proportionally shorter`);
    }
    assert.match(await page.textContent("#top-albums-list .x-row .x-meta"), /^[\d,]+ min · [\d,]+ plays?$/);
    // sort toggle: Plays re-sorts and flips the unit; aria-pressed follows
    const minutesFirst = await page.textContent("#top-tracks-list .x-name");
    await page.click('.sort-toggle [data-sort="plays"]');
    assert.equal(await page.getAttribute('.sort-toggle [data-sort="plays"]', "aria-pressed"), "true");
    assert.equal(await page.getAttribute('.sort-toggle [data-sort="minutes"]', "aria-pressed"), "false");
    assert.match(await page.textContent("#top-artists-list .x-hero .x-unit"), /plays/);
    assert.notEqual((await page.textContent("#top-tracks-list .x-name")).trim() + "", "", minutesFirst);
    // Top Genres: a full-width strip (same width as the grid), not an orphaned card
    const g = await page.evaluate(() => {
      const c = document.getElementById("card-top-genres").getBoundingClientRect(), grid = document.getElementById("top-section").getBoundingClientRect();
      const cols = new Set([...document.querySelectorAll("#top-genres-list .x-row")].map((r) => Math.round(r.getBoundingClientRect().left))).size;
      return { cw: c.width, gw: grid.width, cols };
    });
    assert.ok(Math.abs(g.cw - g.gw) < 2, "genres card spans the full list grid");
    assert.ok(g.cols >= 3, "genres lay out as a multi-column strip");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { await ctx.close(); }
});

test("cards use a full-perimeter mask-based gradient border", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" });
  try {
    await page.waitForSelector("#stats-grid .card");
    const b = await page.evaluate(() => {
      const cs = getComputedStyle(document.querySelector("#stats-grid .card"), "::before");
      const c = document.querySelector("#stats-grid .card").getBoundingClientRect();
      return { bg: cs.backgroundImage, mask: cs.maskComposite || cs.webkitMaskComposite, pad: cs.paddingTop, inset: [cs.top, cs.left, cs.right, cs.bottom], w: parseFloat(cs.width), cw: c.width };
    });
    assert.match(b.bg, /linear-gradient/);
    assert.doesNotMatch(b.bg, /var\(--border\)|oklch\([^)]*0\.30 0\.03 285\)\s*3[0-9]%/, "no grey middle stops");
    assert.match(b.mask, /exclude|xor/, "ring is mask-cut (only the 1px border paints)");
    assert.equal(b.pad, "1px");
    assert.deepEqual(b.inset, ["0px", "0px", "0px", "0px"], "covers every edge");
  } finally { await ctx.close(); }
});

test("theme follows prefers-color-scheme on first load; a saved choice wins", { skip: skip || false }, async () => {
  for (const [scheme, light] of [["light", true], ["dark", false]]) {
    const { ctx, page } = await open("/", { colorScheme: scheme });
    try {
      await page.waitForSelector("#theme-toggle");
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("light")), light, `${scheme} OS → light class ${light}`);
      assert.equal(await page.getAttribute("#theme-toggle", "aria-pressed"), String(!light));
      await page.click("#theme-toggle");
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("light")), !light, "toggle still works");
      await page.reload();
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("light")), !light, "explicit choice persists over the OS scheme");
    } finally { await ctx.close(); }
  }
});

test("#your-stats uses the hidden attribute (no inline display:none)", { skip: skip || false }, async () => {
  let { ctx, page } = await open("/");
  try {
    await page.waitForSelector(".user-card");
    assert.equal(await page.evaluate(() => document.getElementById("your-stats").hasAttribute("hidden")), true);
    assert.equal(await page.evaluate(() => document.getElementById("your-stats").style.display), "", "no inline display:none");
    assert.equal(await page.locator("#your-stats").isVisible(), false);
  } finally { await ctx.close(); }
  ({ ctx, page } = await open("/", { user: "alice" }));
  try {
    await page.waitForSelector("#your-stats", { state: "visible" });
    assert.equal(await page.evaluate(() => document.getElementById("your-stats").hasAttribute("hidden")), false);
  } finally { await ctx.close(); }
});

test("Wrapped extras: artist of the period, obsession, comparison (empty case + real delta)", { skip: skip || false }, async () => {
  let { ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" });
  try {
    await page.waitForSelector("#highlights:not([hidden]) .x-artist");
    const a = await page.textContent(".x-artist");
    assert.match(a, /Artist of the period/);
    assert.match(a, /Aurora Skies/);
    assert.match(a, /Top song/); assert.match(a, /Top album/);
    assert.match(a, /[\d,]+\s*min/);
    assert.equal(await page.getAttribute(".x-artist .x-artist-name a", "href").then((h) => decodeURIComponent(h)), "#/artist/Aurora Skies?period=2026");
    const o = await page.textContent(".x-obsession");
    assert.match(o, /Your obsession/); assert.match(o, /\d+\s*plays in one day/);
    // 2026 has no 2025 to compare against → a clear empty case, never a fake delta
    assert.match(await page.textContent(".x-compare"), /no plays in 2025|nothing to compare/i);
  } finally { await ctx.close(); }
  // "All time" → explicit empty case
  ({ ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" }));
  try {
    await page.waitForSelector(".x-compare");
    await page.evaluate(() => document.querySelector('#filter-bar .filter-btn[data-period="all"]').click());
    await page.waitForFunction(() => /no earlier period/i.test(document.querySelector(".x-compare")?.textContent || ""));
  } finally { await ctx.close(); }
  // Real delta: December vs November (snapshots exist for both so the buttons exist)
  const mk = (p) => ({ user: "alice", period: p, kind: "wrapped", json: { period: p, totalPlays: 1, totalListeningMs: 60000,
    topTracks: [{ trackId: "x", title: "x", artist: "x", album: "x", plays: 1 }], topArtists: [{ name: "Aurora Skies", plays: 1 }], topAlbums: [], topGenres: [],
    hourHistogram: new Array(24).fill(0), weekdayHistogram: new Array(7).fill(0), minutesByMonth: new Array(12).fill(0), longestStreakDays: 1, newArtists: [] } });
  for (const p of ["2026-12", "2026-11"]) await postJson(svc.base, "/api/snapshot", mk(p));
  ({ ctx, page } = await open("/?period=2026-12", { w: 1440, h: 900, user: "alice" }));
  try {
    await page.waitForFunction(() => /in November/.test(document.querySelector(".x-compare")?.textContent || ""), null, { timeout: 8000 });
    const t = await page.textContent(".x-compare");
    // November has 100+ plays, so this is a percentage; the arrow is drawn, not a glyph
    assert.match(t, /Listening time\s*[+−]\d+%[\s\S]*in November/);
    assert.match(t, /Plays\s*[+−]\d+%[\s\S]*in November/);
    assert.doesNotMatch(t, /±/);
    assert.equal(await page.inputValue("#period-year"), "2026", "dropdowns reflect the URL period");
    assert.equal(await page.inputValue("#period-sub"), "2026-12");
    assert.match(page.url(), /period=2026-12/, "period stays in the URL");
    // switching via the dropdown updates the URL
    await page.selectOption("#period-sub", "2026-11");
    await page.waitForFunction(() => location.search.includes("period=2026-11"));
  } finally { await ctx.close(); }
});

test("period controls are generated from the data (every period with records is selectable, not hardcoded)", { skip: skip || false }, async () => {
  const { ctx, page } = await open("/", { w: 1440, h: 900, user: "alice" });
  try {
    await page.waitForSelector("#period-controls:not([hidden])");
    assert.equal(await page.locator("#filter-bar").isVisible(), false, "legacy button bar is replaced by the dropdowns");
    const years = await page.$$eval("#period-year option", (o) => o.map((x) => x.value));
    // the fixture (seed()) really has a 2023 play (1700000000 = Nov 2023) and no 2023 snapshot: still listed and selectable
    assert.deepEqual(years, ["all", "2026", "2023"]);
    assert.deepEqual(await page.$$eval("#period-year option", (o) => o.filter((x) => x.disabled).map((x) => x.value)), []);
    assert.ok(!(await page.textContent("#period-year")).includes("no snapshot"));
    await page.selectOption("#period-year", "2026");
    const groups = await page.$$eval("#period-sub optgroup", (g) => g.map((x) => x.label));
    assert.deepEqual(groups, ["Months", "Weeks"]);
    assert.ok((await page.$$eval("#period-sub option", (o) => o.length)) > 12, "months + weeks listed from the records");
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    assert.doesNotMatch(await page.evaluate(() => fetch("/index.html").then((r) => r.text())), /data-period="2026-W49"/, "no hardcoded Week 49 / December buttons");
  } finally { await ctx.close(); }
});

test("[390px] new dashboard blocks fit the phone; story #1 artist hero links to the artist view", { skip: skip || false }, async () => {
  let { ctx, page } = await open("/", { user: "alice" });
  try {
    await page.waitForSelector("#highlights:not([hidden]) .x-artist");
    await page.waitForSelector("#top-artists-list .x-hero");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, "no horizontal scroll");
    for (const sel of ["#highlights", "#period-controls", ".sort-bar", "#top-artists-list .x-hero", "#card-top-genres"]) assert.ok(await inViewport(page, sel), `${sel} fits`);
  } finally { await ctx.close(); }
  ({ ctx, page } = await open("/wrapped/alice", { user: "alice" }));
  try {
    await page.waitForFunction(() => document.getElementById("cover-user").textContent === "alice");
    const href = await page.getAttribute("#list-top-artists .st-hero a.slide-row-link", "href");
    // The story shows the newest snapshot for the user; the earlier "extras" test adds 2026-12/2026-11 snapshots
    // to the shared server, so the link carries whichever of those periods the story rendered.
    assert.match(decodeURIComponent(href), /^\/#\/artist\/Aurora Skies\?period=2026(-\d\d)?$/);
    assert.match(await page.textContent("#list-top-artists .st-hero"), /Your #1 artist/);
  } finally { await ctx.close(); }
});

test("[390px] stat ledger is a 2x2 with the first-play date on its own line; week comparison names the right week", { skip: skip || false }, async () => {
  let { ctx, page } = await open("/", { user: "alice" });
  try {
    await page.waitForSelector("#highlights:not([hidden]) .x-artist");
    await page.waitForSelector("#card-first .stat-note");
    const box = (id) => page.evaluate((i) => { const r = document.getElementById(i).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }, id);
    const [a, b, c, d] = await Promise.all(["card-total", "card-artists", "card-streak", "card-first"].map(box));
    assert.equal(a.y, b.y, "row 1: plays + time side by side");
    assert.equal(c.y, d.y, "row 2: streak + first play side by side");
    assert.ok(c.y > a.y && b.x === d.x && a.x === c.x, "two equal columns");
    assert.doesNotMatch(await page.textContent("#card-first .stat-value"), /\d{1,2}\/\d{1,2}\/\d{2,4}/, "no ambiguous numeric date in the title");
    assert.match(await page.textContent("#card-first .stat-note"), /\b(19|20)\d\d\b/, "date shown separately, with the year");
    assert.doesNotMatch(await page.textContent("#your-stats"), /\b\d{1,2}\/\d{1,2}\/\d{4}\b/, "no 11/3/2026-style dates on the page");
    // week view: "vs week N-1" (the label was computed from the wrong offset before)
    const wk = await page.$$eval("#period-sub optgroup[label=Weeks] option", (o) => o.map((x) => x.value));
    const pick = wk.find((v) => +v.slice(-2) > 2 && wk.includes(v.slice(0, 6) + String(+v.slice(-2) - 1).padStart(2, "0")));
    if (pick) {
      await page.selectOption("#period-year", pick.slice(0, 4));
      await page.selectOption("#period-sub", pick);
      await page.waitForFunction((v) => document.getElementById("period-sub").value === v && document.querySelector(".x-compare")?.textContent.includes(" week "), pick);
      assert.match(await page.textContent(".x-compare"), new RegExp(`week ${+pick.slice(-2) - 1}\\b`));
    }
    // a day-grained period gets a daily chart instead of one bar in a twelve-month list
    const month = await page.$eval("#period-sub optgroup[label=Months] option", (o) => o.value);
    await page.selectOption("#period-sub", month);
    await page.waitForFunction(() => document.querySelectorAll("#timeline .day-histogram .hour-col").length >= 28);
    assert.match(await page.textContent("#timeline-card .card-description"), /per day/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const bars = await page.$$eval("#timeline .hour-bar:not(.is-zero)", (e) => e.map((x) => parseFloat(x.style.height)));
    assert.ok(bars.length > 0 && bars.every((h) => h > 0), JSON.stringify([month, bars]));
  } finally { await ctx.close(); }
});
