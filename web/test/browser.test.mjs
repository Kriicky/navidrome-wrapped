// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * browser.test.mjs — drives the Wrapped sign-in flow in headless Chromium (Playwright).
 *
 * Skips (with a note) when Playwright or its Chromium isn't installed:
 *   cd web && npm install && PLAYWRIGHT_BROWSERS_PATH=$PWD/.pw-browsers npx playwright install chromium
 * Screenshots land in $SHOT_DIR (default: <tmp>/nw-shots).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeNavidrome, startService, postJson, seed } from "./helpers.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
// Prefer the workspace-local browser cache (installed by the steps above) over any ambient one.
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
const SHOTS = process.env.SHOT_DIR || join(tmpdir(), "nw-shots");
mkdirSync(SHOTS, { recursive: true });

let chromium = null, skipReason = "";
try {
  ({ chromium } = await import("playwright"));
  if (!existsSync(chromium.executablePath())) skipReason = "Chromium not installed (see header comment)";
} catch { skipReason = "playwright not installed (npm install)"; }
if (skipReason) console.log(`# browser tests skipped: ${skipReason}`);

let browser, nd, locked, open;

before(async () => {
  if (skipReason) return;
  browser = await chromium.launch();
  nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
  locked = await startService({ NAVIDROME_URL: nd.url });            // login required (default)
  open = await startService({ NAVIDROME_URL: nd.url, REQUIRE_LOGIN: "0" }); // picker fallback
  for (const s of [locked, open]) {
    await postJson(s.base, "/api/users-list", { users: [{ username: "alice" }, { username: "bob" }] });
    await seed(s.base);
  }
});
after(async () => { await browser?.close(); locked?.stop(); open?.stop(); nd?.close(); });

const VIEWPORTS = [["desktop", 1440, 900], ["phone", 390, 844]];

async function newPage(w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  const problems = [];
  page.on("console", (m) => {
    // 401/403 on the personal-data routes are the expected "not signed in" answers.
    if (m.type() === "error" && !/Failed to load resource.*(401|403)/.test(m.text())) problems.push("console: " + m.text());
  });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("requestfailed", (r) => { if (!/fonts\.(googleapis|gstatic)\.com/.test(r.url()) && r.failure()?.errorText !== "net::ERR_ABORTED") /* ERR_ABORTED = in-flight fetch cancelled by our own navigation/reload */ problems.push("requestfailed: " + r.url() + " " + r.failure()?.errorText); });
  return { ctx, page, problems };
}

const overlayVisible = (page) => page.evaluate(() => {
  const o = document.getElementById("signin-overlay");
  const r = o.getBoundingClientRect();
  return getComputedStyle(o).display !== "none" && r.width > 0 && r.height > 0;
});

async function waitCover(page) {
  await page.waitForFunction(() => {
    const t = document.getElementById("cover-title")?.textContent || "";
    return t === "Your year in music" && /^\d{4}$/.test(document.getElementById("cover-year")?.textContent || "");
  }, null, { timeout: 5000 });
}

for (const [name, w, h] of VIEWPORTS) {
  test(`[${name}] login flow: overlay → wrong pw → login → closes, loads, persists, logout`, { skip: skipReason || false }, async () => {
    const { ctx, page, problems } = await newPage(w, h);
    try {
      await page.goto(locked.base + "/wrapped");
      await page.waitForSelector("#login-form:not([hidden])");
      assert.ok(await overlayVisible(page), "overlay shown with no session");
      assert.ok(await page.locator("#picker-section").isHidden(), "picker hidden when login is required");
      await page.screenshot({ path: join(SHOTS, `after-${name}-1-login.png`) });

      // wrong password
      await page.fill("#login-username", "alice");
      await page.fill("#login-password", "wrong");
      await page.click("#login-submit");
      await page.waitForFunction(() => document.getElementById("login-error").textContent.length > 0);
      assert.match(await page.textContent("#login-error"), /Invalid username or password/);
      assert.ok(await overlayVisible(page), "overlay stays after a failed login");
      assert.equal(await page.inputValue("#login-password"), "", "password field cleared");
      await page.screenshot({ path: join(SHOTS, `after-${name}-2-error.png`) });

      // correct password
      await page.fill("#login-password", "pw-alice");
      await Promise.all([page.waitForURL("**/wrapped/alice"), page.click("#login-submit")]);
      await waitCover(page);
      assert.ok(!(await overlayVisible(page)), "overlay closes after login");
      assert.equal(await page.textContent("#cover-user"), "alice");
      await page.click("#start-btn");
      // A1 counts up to the total in minutes (42 plays of ~3 min ≈ 2 h)
      await page.waitForFunction(() => { const m = /^([\d,]+)\s*min$/.exec(document.getElementById("stat-total-time").textContent); return m && +m[1].replace(/,/g, "") >= 100; }, null, { timeout: 5000 });
      assert.match(await page.textContent("#stat-total-sub"), /42 plays/);
      await page.waitForTimeout(1200); // let the slide-enter animation finish
      await page.screenshot({ path: join(SHOTS, `after-${name}-3-stats.png`) });

      // persistence: reload, bare /wrapped redirects to own page
      await page.reload();
      await waitCover(page);
      assert.ok(!(await overlayVisible(page)), "still signed in after reload");
      await page.goto(locked.base + "/wrapped");
      await page.waitForURL("**/wrapped/alice");
      assert.ok(!(await overlayVisible(page)));

      // another user's URL → login form, none of bob's data in the DOM
      await page.goto(locked.base + "/wrapped/bob");
      await page.waitForSelector("#login-form:not([hidden])");
      assert.ok(await overlayVisible(page));
      assert.equal(await page.inputValue("#login-username"), "bob");
      assert.match(await page.textContent("#login-error"), /signed in as alice/);
      assert.ok(!(await page.content()).includes("bob-secret-track"));
      await page.screenshot({ path: join(SHOTS, `after-${name}-4-other-user.png`) });

      // logout
      await page.goto(locked.base + "/wrapped/alice");
      await waitCover(page);
      await page.click("#slide-dots .slide-dot:last-child");
      await Promise.all([page.waitForURL("**/wrapped"), page.click("#logout-btn")]);
      await page.waitForSelector("#login-form:not([hidden])");
      assert.ok(await overlayVisible(page));
      assert.equal((await ctx.cookies()).filter((c) => c.name === "nw_session" && c.value).length, 0);

      // deep link without a session, then "← Back to dashboard"
      await page.goto(locked.base + "/wrapped/alice");
      await page.waitForSelector("#login-form:not([hidden])");
      await Promise.all([page.waitForURL(locked.base + "/"), page.click("#signin-cancel")]);

      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  });

  test(`[${name}] picker fallback (REQUIRE_LOGIN=0): pick closes overlay, loads, persists`, { skip: skipReason || false }, async () => {
    const { ctx, page, problems } = await newPage(w, h);
    try {
      await page.goto(open.base + "/wrapped");
      await page.waitForSelector(".signin-user-btn");
      assert.ok(await page.locator("#login-form").isHidden(), "login form hidden in open mode");
      await page.screenshot({ path: join(SHOTS, `after-${name}-5-picker.png`) });
      await Promise.all([page.waitForURL("**/wrapped/alice"), page.locator(".signin-user-btn", { hasText: "alice" }).click()]);
      await waitCover(page);
      assert.ok(!(await overlayVisible(page)), "overlay closes after picking");
      assert.equal(await page.evaluate(() => localStorage.getItem("nw-user")), "alice");
      await page.goto(open.base + "/wrapped"); // remembered pick, no overlay
      await waitCover(page);
      assert.ok(!(await overlayVisible(page)));
      assert.equal(await page.textContent("#cover-user"), "alice");
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  });
}

test("malformed percent-encoding in /wrapped/<user> doesn't crash the page", { skip: skipReason || false }, async () => {
  const { ctx, page, problems } = await newPage(1440, 900);
  try {
    await page.goto(locked.base + "/wrapped/%E0%A4%A");
    await page.waitForSelector("#login-form:not([hidden])");
    assert.ok(await overlayVisible(page));
    assert.deepEqual(problems.filter((p) => p.startsWith("pageerror")), []);
  } finally { await ctx.close(); }
});

// ── Dashboard "Use my stats": real server session, no localStorage-only access ─────────────
for (const [name, w, h] of VIEWPORTS) {
  test(`[${name}] dashboard sign-in: wrong password errors and stays signed out; correct one reveals stats; sign-out hides them`, { skip: skipReason || false }, async () => {
    const { ctx, page, problems } = await newPage(w, h);
    try {
      await page.goto(locked.base + "/");
      await page.waitForSelector(".user-card");
      assert.equal(await page.locator("#your-stats").isVisible(), false);
      assert.equal(await page.locator("#dash-signin").isVisible(), false);
      await page.locator('[data-sign-in="alice"]').click();
      await page.locator("#dash-signin").waitFor({ state: "visible" });
      assert.equal(await page.inputValue("#dash-login-username"), "alice", "username prefilled from the clicked card");
      assert.equal(await page.evaluate(() => document.activeElement.id), "dash-login-password", "focus lands on the password");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no horizontal scroll");
      // wrong password → error text, still signed out, nothing personal in the DOM
      await page.fill("#dash-login-password", "nope");
      await page.click("#dash-login-submit");
      await page.locator("#dash-login-error", { hasText: /invalid|wrong|incorrect/i }).waitFor();
      assert.equal(await page.locator("#your-stats").isVisible(), false);
      assert.equal((await ctx.cookies()).filter((c) => c.name === "nw_session" && c.value).length, 0);
      assert.ok(!(await page.content()).includes("alice-secret-track"));
      // correct password → stats appear with the real data
      await page.fill("#dash-login-password", "pw-alice");
      await page.click("#dash-login-submit");
      await page.waitForSelector("#your-stats", { state: "visible" });
      await page.locator("#card-total", { hasText: "42" }).waitFor();
      assert.equal(await page.locator("#dash-signin").isVisible(), false, "form closes");
      assert.equal(await page.evaluate(() => document.getElementById("your-stats").hasAttribute("hidden")), false);
      assert.equal(await page.evaluate(() => document.getElementById("your-stats").style.display), "");
      // survives a reload through the session cookie, not through localStorage
      await page.reload();
      await page.waitForSelector("#your-stats", { state: "visible" });
      await page.locator("#card-total", { hasText: "42" }).waitFor();
      // sign out → stats hidden, cookie gone, reload stays signed out
      await page.locator("#signout-btn").click();
      await page.waitForSelector("#your-stats", { state: "hidden" });
      assert.equal(await page.locator("#signout-btn").isVisible(), false);
      assert.equal((await ctx.cookies()).filter((c) => c.name === "nw_session" && c.value).length, 0);
      assert.equal(await page.locator("#top-artists-list").innerHTML(), "", "personal lists wiped");
      await page.reload();
      await page.waitForSelector(".user-card");
      assert.equal(await page.locator("#your-stats").isVisible(), false);
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  });
}

test("locked mode: a localStorage 'nw-user' alone never reveals or loads personal stats", { skip: skipReason || false }, async () => {
  const { ctx, page } = await newPage(1440, 900);
  try {
    await page.addInitScript(() => localStorage.setItem("nw-user", "alice"));
    const personal = [];
    page.on("response", (r) => { if (/\/api\/(stats|events)\//.test(r.url()) && r.status() === 200) personal.push(r.url()); });
    await page.goto(locked.base + "/");
    await page.waitForSelector(".user-card");
    await page.waitForTimeout(500);
    assert.equal(await page.locator("#your-stats").isVisible(), false);
    assert.ok(!(await page.content()).includes("alice-secret-track"));
    assert.deepEqual(personal, []);
    // the remembered name only prefills the form
    await page.locator('[data-sign-in="bob"]').click();
    assert.equal(await page.inputValue("#dash-login-username"), "bob");
  } finally { await ctx.close(); }
});

test("a rate-limited sign-in (429) shows a readable message", { skip: skipReason || false }, async () => {
  const { ctx, page } = await newPage(1440, 900);
  try {
    await page.route("**/api/login", (r) => r.fulfill({ status: 429, headers: { "Retry-After": "120", "Content-Type": "application/json" }, body: '{"error":"rate limited"}' }));
    await page.goto(locked.base + "/");
    await page.locator('[data-sign-in="alice"]').click();
    await page.fill("#dash-login-password", "x");
    await page.click("#dash-login-submit");
    await page.locator("#dash-login-error", { hasText: /Too many failed attempts.*2 minutes/ }).waitFor();
  } finally { await ctx.close(); }
});

test("open mode (REQUIRE_LOGIN=0): 'Use my stats' is frictionless, no form", { skip: skipReason || false }, async () => {
  const { ctx, page } = await newPage(1440, 900);
  try {
    await page.goto(open.base + "/");
    await page.locator('[data-sign-in="alice"]').click();
    await page.waitForSelector("#your-stats", { state: "visible" });
    assert.equal(await page.locator("#dash-signin").isVisible(), false);
    assert.equal(await page.evaluate(() => localStorage.getItem("nw-user")), "alice");
    await page.reload();
    await page.waitForSelector("#your-stats", { state: "visible" });
  } finally { await ctx.close(); }
});
