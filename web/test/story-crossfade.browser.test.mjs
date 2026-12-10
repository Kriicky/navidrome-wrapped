// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-crossfade.browser.test.mjs — measures the AUDIBLE result of soundtrack crossfades in a real browser.
 * Every voice's post-gain signal is tapped with an AnalyserNode (test hook around createBufferSource) and its RMS
 * is sampled every ~40 ms. The earlier tests only checked that ramp methods were called, which let a crossfade
 * that was a hard cut (or silent gap) pass. Here we assert on levels: both voices overlap, the outgoing level
 * falls and the incoming rises monotonically, and the summed level has no dip/jump.
 * PW_ENGINE=firefox to run in Firefox.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fakeNavidrome, startService, postJson, TONE_HZ } from "./helpers.mjs";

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
  const tracks = [["a1", "Alpha", "Ada"], ["b1", "Beta", "Bea"], ["c1", "Gamma", "Cy"], ["d1", "Delta", "Dee"], ["e1", "Eps", "Eve"]];
  tracks.forEach(([id, title, artist], i) => { for (let k = 0; k < 8 - i; k++) events.push({ username: "ivy", trackId: id, title, artist, album: artist + " LP", genre: "Rock", durationSec: 240, playedMs: 230000, counted: true, playedAt: T(`2026-0${1 + (k % 9)}-1${i}T20:00:00Z`) }); });
  await postJson(svc.base, "/api/events", { events });
  if (!skip) browser = await chromium.launch(process.env.PW_ENGINE ? {} : { args: ["--autoplay-policy=user-gesture-required"] });
});
after(async () => { await browser?.close(); svc?.stop(); nd?.close(); });

// Taps every sounding voice (source -> gain) with an analyser; __lv() returns [{i, level}] for every voice not yet ended.
const TAP = () => {
  window.__v = []; window.__log = [];
  const A = window.AudioContext.prototype;
  const cb = A.createBufferSource;
  A.createBufferSource = function () {
    const n = cb.call(this); const r = { n, ctx: this, an: null, stopAt: null, started: false };
    const con = n.connect; n.connect = function (g) { if (g && g.gain && !r.an) { r.an = this.context.createAnalyser(); r.an.fftSize = 1024; r.buf = new Float32Array(1024); g.connect(r.an); r.g = g; const c = this.context; if (!c.__sink) { c.__sink = c.createGain(); c.__sink.gain.value = 0; c.__sink.connect(c.destination); } r.an.connect(c.__sink); /* Firefox only processes analysers that reach the destination */ } return con.apply(this, arguments); };
    const st = n.start, sp = n.stop;
    n.start = function () { r.started = true; r.t0 = this.context.currentTime; return st.apply(this, arguments); };
    n.stop = function (t) { r.stopAt = t ?? 0; return sp.apply(this, arguments); };
    window.__v.push(r); return n;
  };
  window.__lv = () => window.__v.filter((r) => r.an && r.n.buffer && r.n.buffer.length > 100 && r.started).map((r) => {
    r.an.getFloatTimeDomainData(r.buf); let s = 0; for (const x of r.buf) s += x * x; return { i: window.__v.indexOf(r), level: Math.sqrt(s / r.buf.length), gone: r.stopAt !== null && r.stopAt <= r.ctx.currentTime };
  });
  // sampler: records {t, levels by voice index} every 30 ms
  window.__samples = [];
  setInterval(() => { const o = {}; for (const x of window.__lv()) o[x.i] = x.gone ? 0 : x.level; window.__samples.push({ t: performance.now(), lv: o, ct: window.__v[0]?.ctx.currentTime }); }, 30);
};

async function openStory(opts = {}) {
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 1280, height: 800 }, ...opts });
  await ctx.addInitScript(() => { try { localStorage.setItem("nw-audioengine", "buffer"); } catch {} }); // TAP instruments the buffer engine
  await ctx.addInitScript(TAP);
  const page = await ctx.newPage();
  await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
  await page.goto(svc.base + "/wrapped/ivy");
  await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
  return { ctx, page };
}
const voices = (page) => page.evaluate(() => window.__v.filter((r) => r.n.buffer && r.n.buffer.length > 100 && r.started).length);
const waitVoices = (page, n) => page.waitForFunction((m) => window.__v.filter((r) => r.n.buffer && r.n.buffer.length > 100 && r.started).length >= m, n, { timeout: 12000 });
const mark = (page) => page.evaluate(() => performance.now());
const since = (page, t0) => page.evaluate((t) => window.__samples.filter((s) => s.t >= t), t0);
/** Steady level of the first voice: the reference for "full volume". */
const peak = (page) => page.evaluate(() => Math.max(0, ...window.__samples.map((s) => s.lv[window.__v.findIndex((r) => r.started && r.n.buffer?.length > 100)] || 0)));

/** Slide forward until a NEW voice starts; return the samples spanning the change. */
async function crossfadeSamples(page, key = "ArrowRight") {
  const n0 = await voices(page), t0 = await mark(page);
  for (let i = 0; i < 12 && (await voices(page)) === n0; i++) { await page.keyboard.press(key); await page.waitForTimeout(400); }
  await waitVoices(page, n0 + 1);
  await page.waitForTimeout(1800);
  return since(page, t0);
}
const series = (S, i) => S.map((s) => s.lv[i] ?? 0);

test("crossfade: outgoing falls, incoming rises, both audible together, no gap", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory();
  try {
    await page.click("#start-btn");
    await waitVoices(page, 1);
    await page.waitForTimeout(1600);
    const full = await peak(page);
    assert.ok(full > 0.02, "first voice audible, rms=" + full);
    const S = await crossfadeSamples(page);
    const idxs = await page.evaluate(() => window.__v.map((r, i) => (r.started && r.n.buffer?.length > 100 ? i : -1)).filter((i) => i >= 0));
    const [o, n] = idxs.slice(-2);
    const out = series(S, o), inc = series(S, n);
    // overlap window: samples where both are meaningfully audible
    const both = S.filter((s) => (s.lv[o] ?? 0) > full * 0.1 && (s.lv[n] ?? 0) > full * 0.1);
    assert.ok(both.length >= 6, `both tracks audible together for a while (>=~200ms), got ${both.length} samples`);
    // incoming must start quiet (not a hard start at full level)
    const first = inc.findIndex((x) => x > 0);
    assert.ok(inc[first] < full * 0.35, `incoming starts quiet (${inc[first]?.toFixed(3)} vs full ${full.toFixed(3)})`);
    // monotone-ish (allow 25% of full for waveform RMS jitter) on the fade segments
    const rise = inc.slice(first).filter((x, k, a) => k === 0 || a[k - 1] < full * 0.95);
    for (let k = 1; k < rise.length; k++) assert.ok(rise[k] >= rise[k - 1] - full * 0.25, "incoming rises monotonically");
    const fall = out.slice(out.findIndex((x, k) => k > 0 && x < out[k - 1] * 0.9 && out[k - 1] > full * 0.7) - 1).filter((x) => x > 0);
    for (let k = 1; k < fall.length; k++) assert.ok(fall[k] <= fall[k - 1] + full * 0.25, "outgoing falls monotonically");
    // the sum never dips or spikes badly
    const during = S.filter((s) => (s.lv[n] ?? 0) > 0 && (s.lv[o] ?? 0) > 0);
    for (const s of during) { const sum = (s.lv[o] || 0) + (s.lv[n] || 0); assert.ok(sum > full * 0.6 && sum < full * 1.6, `sum level sane during fade (${sum.toFixed(3)} vs ${full.toFixed(3)})`); }
    // the old voice finishes silent and one voice remains
    assert.equal(out.at(-1), 0, "outgoing ends silent");
    assert.ok(inc.at(-1) > full * 0.7, "incoming ends at full level");
  } finally { await ctx.close(); }
});


/** Audible-now voices (level above a floor), using the latest few samples. */
const fmt = (S) => S.filter((s, k) => k % 3 === 0).map((s) => Math.round(s.t) + " " + JSON.stringify(s.lv, (k, v) => typeof v === "number" ? +v.toFixed(3) : v)).join("\n");
const audibleNow = (page) => page.evaluate(() => { const s = window.__samples.slice(-3); const ids = new Set(); for (const x of s) for (const [i, l] of Object.entries(x.lv)) if (l > 0.01) ids.add(i); return ids.size; });

test("back navigation crossfades too", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory();
  try {
    await page.click("#start-btn"); await waitVoices(page, 1); await page.waitForTimeout(1200);
    const fwd = await crossfadeSamples(page);          // forward until the track changes
    const n1 = await voices(page), t0 = await mark(page);
    for (let i = 0; i < 12 && (await voices(page)) === n1; i++) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(400); }
    await waitVoices(page, n1 + 1); await page.waitForTimeout(1800);
    const S = await since(page, t0);
    const idx = await page.evaluate(() => window.__v.map((r, i) => (r.started && r.n.buffer?.length > 100 ? i : -1)).filter((i) => i >= 0));
    const [o, n] = idx.slice(-2);
    const both = S.filter((s) => (s.lv[o] ?? 0) > 0.01 && (s.lv[n] ?? 0) > 0.01);
    assert.ok(both.length >= 6, "back: both audible together; got " + both.length + "\n" + fmt(S));
    assert.equal(await audibleNow(page), 1, "one voice after back crossfade");
  } finally { await ctx.close(); }
});

test("rapid skipping ends with exactly one audible voice, at full level", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory();
  try {
    await page.click("#start-btn"); await waitVoices(page, 1); await page.waitForTimeout(800);
    for (let i = 0; i < 10; i++) { await page.keyboard.press(i % 4 === 3 ? "ArrowLeft" : "ArrowRight"); await page.waitForTimeout(90); }
    await page.waitForTimeout(3000);
    assert.equal(await audibleNow(page), 1, "exactly one audible voice");
    const lv = await page.evaluate(() => Math.max(...Object.values(window.__samples.at(-1).lv)));
    assert.ok(lv > 0.04, "and it is at full level, got " + lv);
  } finally { await ctx.close(); }
});

test("pause/resume mid-fade: the fade freezes and then completes", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory();
  try {
    await page.click("#start-btn"); await waitVoices(page, 1); await page.waitForTimeout(1200);
    const n0 = await voices(page);
    for (let i = 0; i < 12 && (await voices(page)) === n0; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(400); }
    await waitVoices(page, n0 + 1);
    await page.waitForTimeout(250);                       // mid-fade
    await page.keyboard.press("Space");                   // pause
    await page.waitForTimeout(300);
    const a = await page.evaluate(() => window.__samples.at(-1).lv);
    await page.waitForTimeout(600);
    const b = await page.evaluate(() => window.__samples.at(-1).lv);
    for (const k of Object.keys(a)) assert.ok(Math.abs((a[k] || 0) - (b[k] || 0)) < 0.004, "levels frozen while paused " + JSON.stringify({ a, b }));
    await page.keyboard.press("Space");                   // resume
    await page.waitForTimeout(2000);
    assert.equal(await audibleNow(page), 1, "one voice after resume");
  } finally { await ctx.close(); }
});

test("tail crossfade near the end of the preview", { skip: skip || false }, async () => {
  const { ctx, page } = await openStory();
  try {
    await page.click("#start-btn"); await waitVoices(page, 1);
    const t0 = await mark(page);
    await page.waitForFunction(() => window.__v.filter((r) => r.started && r.n.buffer?.length > 100).length >= 2, null, { timeout: 60000 });
    await page.waitForTimeout(2000);
    const S = await since(page, t0);
    const [o, n] = await page.evaluate(() => window.__v.map((r, i) => (r.started && r.n.buffer?.length > 100 ? i : -1)).filter((i) => i >= 0).slice(0, 2));
    const both = S.filter((s) => (s.lv[o] ?? 0) > 0.01 && (s.lv[n] ?? 0) > 0.01);
    assert.ok(both.length >= 6, "tail: both audible together; got " + both.length);
    assert.equal(await audibleNow(page), 1);
  } finally { await ctx.close(); }
});

// ── what comes out of the speakers: a distinct pure tone per track, analysed at ctx.destination ──
const OUT = (hzs) => {
  window.__out = []; window.__lastOut = null;
  const P = AudioNode.prototype, con = P.connect;
  P.connect = function (d) {
    const c = this.context;
    if (d && c && d === c.destination && !this.__tapped && this !== c.__sink) {
      this.__tapped = true;
      if (!c.__an) {
        const an = c.__an = c.createAnalyser(); an.fftSize = 2048; const buf = new Float32Array(2048);
        c.__sink = c.createGain(); c.__sink.gain.value = 0; con.call(c.__sink, c.destination); con.call(an, c.__sink);
        const goertzel = (f) => { const w = 2 * Math.cos((2 * Math.PI * f) / c.sampleRate); let a = 0, b = 0; for (const x of buf) { const n = x + w * a - b; b = a; a = n; } return Math.sqrt(Math.max(0, a * a + b * b - w * a * b)) * 2 / buf.length; };
        setInterval(() => { an.getFloatTimeDomainData(buf); const m = {}; for (const [id, f] of Object.entries(hzs)) m[id] = goertzel(f); window.__out.push({ t: performance.now(), m }); }, 40);
      }
      con.call(this, c.__an); /* everything that reaches the destination is also mixed into one analyser */
    }
    return con.apply(this, arguments);
  };
};
const dom = (m) => Object.entries(m).sort((x, y) => y[1] - x[1])[0];

async function outputCase({ engine, reducedMotion, delay = 0, gap = 350, minBoth = 8 } = {}) {
  process.env.FAKE_STREAM_TONES = "1";
  const ctx = await browser.newContext({ bypassCSP: !!process.env.PW_ENGINE, viewport: { width: 1280, height: 800 }, ...(reducedMotion ? { reducedMotion: "reduce" } : {}) });
  let nreq = 0;
  if (delay) await ctx.route("**/api/preview/**", async (route) => { if (nreq++ > 0) await new Promise((r) => setTimeout(r, delay)); await route.continue(); });
  if (engine) await ctx.addInitScript((e) => { try { localStorage.setItem("nw-audioengine", e); } catch {} }, engine);
  await ctx.addInitScript(OUT, TONE_HZ);
  const page = await ctx.newPage();
  try {
    await ctx.request.post(svc.base + "/api/login", { data: { username: "ivy", password: "pw-ivy" } });
    await page.goto(svc.base + "/wrapped/ivy");
    await page.waitForFunction(() => document.getElementById("cover-year")?.textContent === "2026");
    await page.click("#start-btn");
    await page.waitForFunction(() => window.__out?.length && window.__out.at(-1).m && Math.max(...Object.values(window.__out.at(-1).m)) > 0.05, null, { timeout: 12000 });
    await page.waitForTimeout(1500);
    const first = await page.evaluate(() => Object.entries(window.__out.at(-1).m).sort((a, b) => b[1] - a[1])[0]);
    const t0 = await mark(page);
    for (let i = 0; i < 30; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(gap); const d = await page.evaluate(() => Object.entries(window.__out.at(-1).m).sort((a, b) => b[1] - a[1])[0]); if (d[0] !== first[0] && d[1] > 0.05) break; }
    await page.waitForTimeout(1800);
    const S = (await page.evaluate((t) => window.__out.filter((s) => s.t >= t), t0));
    const outId = first[0], full = first[1];
    const inId = dom(S.at(-1).m)[0];
    assert.notEqual(inId, outId, "the track changed");
    const o = S.map((s) => s.m[outId]), n = S.map((s) => s.m[inId]);
    const both = S.filter((s) => s.m[outId] > full * 0.1 && s.m[inId] > full * 0.1);
    assert.ok(both.length >= minBoth, `speaker signal holds both tones together for ~300ms+ (got ${both.length} samples of 40ms)\n` + S.filter((s, k) => k % 3 === 0).map((s) => Math.round(s.t) + " " + outId + "=" + s.m[outId].toFixed(3) + " " + inId + "=" + s.m[inId].toFixed(3)).join("\n"));
    // total energy never collapses (no silent gap) and the incoming never starts at full level
    const start = S.findIndex((s) => s.m[inId] > full * 0.1);
    assert.ok(n[start] < full * 0.4, "incoming begins quietly");
    for (const s of S.slice(S.findIndex((x) => x.m[outId] < full * 0.9))) { if (s.m[inId] > full * 0.1 && s.m[outId] > full * 0.1) assert.ok(s.m[outId] + s.m[inId] > full * 0.6, "no dip in the mix"); }
    assert.ok(o.at(-1) < full * 0.1, /* spectral leakage of the neighbouring tone is ~5% */ "outgoing tone gone at the end: " + JSON.stringify([outId, inId, full, o.at(-1), n.at(-1), S.at(-1).m]));
    assert.ok(n.at(-1) > full * 0.9, "incoming at full level at the end");
  } finally { await ctx.close(); delete process.env.FAKE_STREAM_TONES; }
}
test("output: tones overlap in the SPEAKER signal, fall/rise smoothly", { skip: skip || false }, () => outputCase());
test("output (buffer engine): tones overlap", { skip: skip || false }, () => outputCase({ engine: "buffer" }));
test("output: crossfades even with prefers-reduced-motion (visual preference only)", { skip: skip || false }, () => outputCase({ reducedMotion: true, minBoth: 6 }));
test("output: slow transcode (3 s per preview) still ends in a crossfade, not a cut", { skip: skip || false }, () => outputCase({ delay: 3000, gap: 1500 }));

// ── real transcoded previews (chunked, throttled, no Content-Length) ──
async function realCase({ auto = false, kbps = "400" } = {}) {
  process.env.FAKE_STREAM_REAL = join(HERE, "fixtures", "real"); process.env.FAKE_STREAM_KBPS = kbps;
  const { ctx, page } = await openStory();
  const logs = [];
  page.on("console", (m) => logs.push(m.type() + ": " + m.text())); page.on("pageerror", (e) => logs.push("pageerror: " + e.message));
  try {
    await page.click("#start-btn");
    await waitVoices(page, 1);
    const engine = await page.evaluate(() => document.getElementById("wrapped-container").dataset.audio);
    const t0 = 0;
    const n0 = await voices(page);
    if (auto) await page.waitForFunction((m) => window.__v.filter((r) => r.started && r.n.buffer?.length > 100).length > m, n0, { timeout: 60000 });
    else for (let i = 0; i < 30 && (await voices(page)) === n0; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(1500); }
    await page.waitForTimeout(1800);
    const S = await since(page, t0);
    const idx = await page.evaluate(() => window.__v.map((r, i) => (r.started && r.n.buffer?.length > 100 ? i : -1)).filter((i) => i >= 0));
    const [o, n] = idx.slice(-2);
    const full = Math.max(...S.map((s) => s.lv[o] ?? 0));
    const both = S.filter((s) => (s.lv[o] ?? 0) > full * 0.1 && (s.lv[n] ?? 0) > full * 0.1);
    assert.equal(engine, "webaudio");
    assert.ok(both.length >= 6, `real audio: both voices audible together (got ${both.length}); engine=${engine}; logs=${logs.join(" | ")}\n` + fmt(S));
  } finally { await ctx.close(); delete process.env.FAKE_STREAM_REAL; }
}
test("real previews (buffer engine, diagnostic; REAL=1): tap crossfade", { skip: skip || !process.env.REAL || false }, () => realCase());
test("real previews (buffer engine, diagnostic; REAL=1): auto-advance crossfade", { skip: skip || !process.env.REAL || false }, () => realCase({ auto: true }));
