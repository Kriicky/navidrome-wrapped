// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-audio.browser.test.mjs — the Wrapped soundtrack in a real browser: "Drop the needle" starts a preview
 * (a real MP3 served by the fake Navidrome), the now-playing strip shows it, the next slide crossfades to another
 * element, pause and mute work, deleted tracks fall back to the next candidate, and auto-advance moves on.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), WEB = join(HERE, "..");
if (existsSync(join(WEB, ".pw-browsers"))) process.env.PLAYWRIGHT_BROWSERS_PATH = join(WEB, ".pw-browsers");
process.env.FAKE_STREAM_MP3 = join(HERE, "fixtures", "tone.mp3");
let chromium = null, skip = "";
try { const pw = await import("playwright"); chromium = pw[process.env.PW_ENGINE || "chromium"]; if (!existsSync(chromium.executablePath())) skip = "browser not installed"; }
catch { skip = "playwright not installed"; }

const T = (s) => Math.floor(Date.parse(s) / 1000);
let browser, nd, svc;
before(async () => {
  nd = await fakeNavidrome({ ivy: "pw-ivy" });
  svc = await startService({ NAVIDROME_URL: nd.url });
  const events = [];
  // "gone" is the most played track but answers like a deleted one: the story must fall back to the next candidate.
  const tracks = [["gone", "Lost Song", "Ada"], ["a1", "Alpha", "Ada"], ["b1", "Beta", "Bea"], ["c1", "Gamma", "Cy"], ["d1", "Delta", "Dee"], ["e1", "Eps", "Eve"]];
  tracks.forEach(([id, title, artist], i) => { for (let k = 0; k < 8 - i; k++) events.push({ username: "ivy", trackId: id, title, artist, album: artist + " LP", genre: "Rock", durationSec: 240, playedMs: 230000, counted: true, playedAt: T(`2026-0${1 + (k % 9)}-1${i}T20:00:00Z`) }); });
  await postJson(svc.base, "/api/events", { events });
  if (!skip) browser = await chromium.launch(process.env.PW_ENGINE ? {} : { args: ["--autoplay-policy=user-gesture-required"] });
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

const state = (page) => page.evaluate(() => [...document.querySelectorAll("audio")].map((a) => ({ src: a.getAttribute("src") || "", paused: a.paused, t: a.currentTime, muted: a.muted, vol: a.volume })));

// Spies installed before the page loads: every AudioBufferSourceNode (what is audible = started, not yet stopped),
// decodeAudioData calls, gain ramps, and the /api/preview fetches (with abort state; optional artificial latency).
const SPY = (delay = 0) => {
  window.__ramps = []; window.__srcs = []; window.__decodes = 0; window.__fetches = []; window.__vol = 0;
  const A = window.AudioContext?.prototype;
  if (A) {
    const cb = A.createBufferSource; A.createBufferSource = function () { const n = cb.call(this); const r = { n, ctx: this, started: false, stopAt: null }; window.__srcs.push(r);
      const st = n.start, sp = n.stop; n.start = function (...a) { r.started = true; return st.apply(this, a); }; n.stop = function (t) { r.stopAt = t ?? 0; return sp.apply(this, arguments); }; return n; };
    const dd = A.decodeAudioData; A.decodeAudioData = function (...a) { window.__decodes++; return dd.apply(this, a); };
  }
  const P = window.AudioParam?.prototype;
  if (P) for (const m of ["linearRampToValueAtTime", "setTargetAtTime"]) { const o = P[m]; P[m] = function (...a) { window.__ramps.push([m, a[0], a[1]]); return o.apply(this, a); }; }
  const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "volume");
  Object.defineProperty(HTMLMediaElement.prototype, "volume", { get() { return d.get.call(this); }, set(v) { window.__vol++; d.set.call(this, v); } });
  const f = window.fetch;
  window.fetch = function (u, o) {
    if (!String(u).startsWith("/api/preview/")) return f.apply(this, arguments);
    const rec = { u: String(u), signal: o?.signal, ok: null }; window.__fetches.push(rec);
    const go = () => f.apply(window, [u, o]).then((r) => { rec.ok = r.ok; return r; });
    if (!delay) return go();
    return new Promise((res, rej) => { const t = setTimeout(() => go().then(res, rej), delay); o?.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); }); });
  };
};
/** Voices that are sounding now (started, not stopped yet): the 1-sample unlock buffer does not count. */
const audible = (page) => page.evaluate(() => window.__srcs.filter((r) => r.started && r.n.buffer && r.n.buffer.length > 100 && (r.stopAt === null || r.stopAt > r.ctx.currentTime)).length);
async function openStory(ctxOpts, init, arg) {
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 390, height: 844 }, hasTouch: true, ...ctxOpts });
  await ctx.addInitScript(() => { try { localStorage.setItem("nw-audioengine", "buffer"); } catch {} }); // these tests cover the buffer engine (default only on iOS)
  if (init) await ctx.addInitScript(init, arg);
  const page = await ctx.newPage();
  await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
  await page.goto(svc.base + "/wrapped/ivy");
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  return { ctx, page };
}
const sounding = (page, min = 1) => page.waitForFunction((m) => window.__srcs.filter((r) => r.started && r.n.buffer && r.n.buffer.length > 100).length >= m, min, { timeout: 8000 });

test("soundtrack: plays on 'Drop the needle', crossfades per slide, pause/mute, deleted-track fallback", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory({ viewport: { width: 1280, height: 800 } }, SPY);
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  try {
    assert.equal(await page.textContent("#start-label"), "Drop the needle", "soundtrack available");
    assert.equal(await page.evaluate(() => window.__srcs.length), 0, "nothing plays before the click");
    assert.ok(await page.evaluate(() => window.__fetches.length <= 1), "at most the first track's bytes are prefetched before the click");
    await page.click("#start-btn");
    // A1 (time) cues top track #2 first ("a1": "gone" is #1 and only comes later) → a real preview plays.
    await sounding(page);
    assert.equal(await page.getAttribute("#wrapped-container", "data-audio"), "webaudio");
    assert.match(await page.evaluate(() => window.__fetches[0].u), /^\/api\/preview\//);
    assert.equal(await audible(page), 1);
    assert.ok(await page.isVisible("#now-playing"));
    assert.match(await page.textContent("#np-title"), /— /);
    assert.equal(await page.getAttribute("#wrapped-container", "data-playing"), "true");
    assert.ok(await page.isVisible("#mute-btn") && await page.isVisible("#pause-btn"));
    // The only media element is the silent keep-alive that holds iOS's playback session; no preview streams through one.
    assert.deepEqual((await state(page)).map((a) => a.src), ["/silence.wav"]);
    const first = await page.evaluate(() => window.__srcs.filter((r) => r.started && r.n.buffer.length > 100)[0].n.buffer.duration);
    assert.ok(first > 5, "a decoded multi-second buffer is playing");
    // genres → artists (Ada: "gone" is tried, fails, "a1" keeps playing) → spotlight → tracks → albums (all Ada / a1:
    // the current track carries on) → clock: cues tracks #4–#6, a different song → crossfade.
    for (let i = 0; i < 6; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(250); }
    assert.equal(await page.evaluate(() => document.querySelector(".st-slide.is-active").dataset.key), "clock");
    await sounding(page, 2);
    await page.waitForTimeout(1300); // fade finished
    assert.equal(await audible(page), 1, "exactly one voice audible after the crossfade");
    assert.ok(!(await page.evaluate(() => window.__fetches.some((f) => f.ok === true && f.u.endsWith("/gone")))), "the deleted track never plays");
    // Pause / resume suspends and resumes the context; mute (M)
    await page.click("#pause-btn");
    await page.waitForFunction(() => window.__srcs[0].ctx.state === "suspended");
    assert.equal(await page.getAttribute("#wrapped-container", "class"), "st is-paused");
    await page.click("#pause-btn");
    await page.waitForFunction(() => window.__srcs[0].ctx.state === "running");
    await page.keyboard.press("m");
    assert.equal(await page.getAttribute("#mute-btn", "aria-pressed"), "true", "mute");
    assert.deepEqual(problems, []);
  } finally { await ctx.close(); }
});

test("auto-advance: the progress segment is the timer", { skip: skip || false }, async () => {
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
  try {
    await page.goto(svc.base + "/wrapped/ivy");
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    await page.click("#start-btn");
    await page.evaluate(() => document.querySelector("#slide-dots .slide-dot.active").style.setProperty("--dur", "0.6s"));
    await page.evaluate(() => { const i = document.querySelector("#slide-dots .slide-dot.active > i"); i.style.animation = "none"; void i.offsetWidth; i.style.animation = ""; });
    await page.waitForFunction(() => document.querySelector(".st-slide.is-active")?.dataset.key === "genres", null, { timeout: 4000 });
    // Tap on the left third goes back
    await page.mouse.click(100, 400);
    assert.equal(await page.evaluate(() => document.querySelector(".st-slide.is-active").dataset.key), "time");
  } finally { await ctx.close(); }
});

test("a session without a token (e.g. PREVIEWS=0) runs the story silently", { skip: skip || false }, async () => {
  const s2 = await startService({ NAVIDROME_URL: nd.url, PREVIEWS: "0" });
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  try {
    await postJson(s2.base, "/api/event", { username: "ivy", trackId: "a1", title: "Alpha", artist: "Ada", album: "A", durationSec: 200, counted: true, playedAt: T("2026-05-01T10:00:00Z") });
    await ctx.request.post(s2.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
    await page.goto(s2.base + "/wrapped/ivy");
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    assert.equal(await page.textContent("#start-label"), "Start");
    assert.match(await page.textContent("#st-sound-note"), /turned off/);
    await page.click("#start-btn");
    await page.waitForTimeout(800);
    assert.ok((await state(page)).every((a) => a.paused && !a.src), "no audio requested");
    assert.ok(await page.isHidden("#mute-btn"));
  } finally { await ctx.close(); s2.stop(); }
});

// ── Seamless mobile playback: buffers, gain ramps, preload of the next track, fast tapping, aborted fetches ──────
test("seamless: buffer playback, gain-ramp crossfade, the next track is fetched + decoded before its slide", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory({}, SPY);
  try {
    await page.tap("#start-btn");
    await sounding(page);
    // Walk to the slide before "clock" (which cues a different song): by then that song is already decoded.
    for (let i = 0; i < 5; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(150); }
    assert.equal(await page.evaluate(() => document.querySelector(".st-slide.is-active").dataset.key), "albums");
    await page.waitForFunction(() => window.__decodes >= 2, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.__srcs.filter((r) => r.started && r.n.buffer.length > 100).length), 1, "next track decoded but not started yet");
    const before = await page.evaluate(() => window.__fetches.length);
    await page.keyboard.press("ArrowRight");
    await sounding(page, 2);
    // (the switch itself needed no request; at most the NEXT slide's track is being preloaded now)
    assert.ok(await page.evaluate((b) => window.__fetches.length <= b + 1, before));
    await page.waitForTimeout(1300);
    assert.equal(await audible(page), 1, "one audible track after the crossfade");
    const { ramps, vols } = await page.evaluate(() => ({ ramps: window.__ramps, vols: window.__vol }));
    assert.ok(ramps.filter((r) => r[0] === "linearRampToValueAtTime").length >= 3, "fade in + fade out ramp gains");
    assert.equal(vols, 0, "element.volume never touched");
    // No preview is requested twice (the old element path did, via iOS range probing)
    const urls = await page.evaluate(() => window.__fetches.map((f) => f.u));
    assert.equal(new Set(urls).size, urls.length, "each preview fetched once: " + urls);
    await page.keyboard.press("m");
    assert.ok((await page.evaluate(() => window.__ramps)).some((r) => r[0] === "setTargetAtTime" && r[1] === 0), "master gain to 0");
  } finally { await ctx.close(); }
});

test("seamless: rapid next/back leaves one audible voice, unwanted fetches are aborted, hidden tab pauses", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory({}, SPY, 700); // 700 ms of fake latency so skipping outruns the loads
  try {
    await page.tap("#start-btn");
    await sounding(page);
    for (let i = 0; i < 9; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(60); }
    await page.waitForTimeout(3000);
    assert.equal(await audible(page), 1, "exactly one audible voice");
    assert.ok(await page.evaluate(() => window.__fetches.some((f) => f.signal?.aborted)), "a fetch nobody wanted any more was aborted");
    for (let i = 0; i < 4; i++) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(60); }
    await page.waitForTimeout(3000);
    assert.equal(await audible(page), 1, "one audible voice after rapid back-taps");
    // Hidden tab pauses (context suspended), coming back resumes
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
    await page.waitForFunction(() => window.__srcs[0].ctx.state === "suspended");
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
    await page.waitForFunction(() => window.__srcs[0].ctx.state === "running", null, { timeout: 4000 });
    assert.equal(await audible(page), 1);
  } finally { await ctx.close(); }
});

test("seamless: without AudioContext the engine falls back to element.volume fades", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory({}, () => { delete window.AudioContext; delete window.webkitAudioContext; });
  try {
    await page.tap("#start-btn");
    assert.equal(await page.getAttribute("#wrapped-container", "data-audio"), "element");
    await page.waitForFunction(() => [...document.querySelectorAll("audio")].some((a) => !a.paused && a.currentTime > 0.3), null, { timeout: 8000 });
    await page.keyboard.press("m");
    assert.ok((await state(page)).every((a) => a.muted), "mute falls back to element.muted");
    for (let i = 0; i < 6; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(200); }
    await page.waitForTimeout(1500);
    assert.equal((await state(page)).filter((a) => !a.paused && a.src).length, 1);
  } finally { await ctx.close(); }
});
