// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-audio.js — the Wrapped soundtrack engine, buffer based.
 *
 * Why it no longer streams through <audio> elements (the first version did, and "was not fixed" on phones):
 *  - /api/preview answers chunked with no Content-Length and no Range support. iOS Safari wants byte ranges for
 *    media elements; against such a response it stalls, re-requests (Navidrome logged every preview twice),
 *    ignores preload, and createMediaElementSource over a streaming element is a known source of silent output.
 *  - So each preview (~40 s, ~640 KB) is fetched whole, decoded with decodeAudioData and played from an
 *    AudioBufferSourceNode → GainNode → master GainNode. No media-element streaming, no priming tricks: gapless,
 *    sample-accurate, crossfades are AudioParam ramps on the audio clock.
 *  - Preloading = fetch + decode the NEXT slide's track while the current one plays (small LRU of decoded
 *    buffers). A cue whose buffer is ready starts in the same tick.
 *  - Unlock: the AudioContext is created and resumed, and a silent buffer is played, inside the "Drop the needle"
 *    tap. A looping silent <audio> (/silence.wav) is started in the same tap and navigator.audioSession is set to
 *    "playback", so iOS uses the playback audio session (the silent switch no longer mutes Web Audio).
 *  - Pause = ctx.suspend() (every voice and fade freezes), resume = ctx.resume().
 *  - Fast tapping: every cue carries a token; stale cues never start anything, fetches nobody wants any more are
 *    aborted (AbortController), so exactly one track is audible.
 *  - A preview is ~40 s but a slide sequence can keep one track longer: at TAIL_AT s the engine cues the next
 *    candidate (or the same track again) and crossfades.
 *  - Lock screen / headphones: Media Session metadata + play/pause/next/previous handlers.
 *  - Without AudioContext (or if constructing it throws) the old element engine (story-audio-el.js) is used.
 */
import { createElementDeck } from "/story-audio-el.js?v=20261210b";
import { installDebug } from "/story-audio-debug.js?v=20261210b";

const KEEP = 4;                      // decoded buffers kept (playing + next + a little history for back-taps)

const IOS = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} return null; };
/** Engine choice: buffer engine only on iOS/iPadOS (element streaming is what fails there); element engine everywhere else.
 *  ?audioengine=buffer|element overrides (kept in localStorage), ?audioengine=auto clears it. */
function pickEngine() {
  const q = new URLSearchParams(location.search).get("audioengine");
  if (q === "buffer" || q === "element") store("nw-audioengine", q); else if (q === "auto") store("nw-audioengine", null);
  const o = store("nw-audioengine");
  return o === "buffer" || o === "element" ? o : IOS ? "buffer" : "element";
}

export function createDeck(opts = {}) {
  const Ctx = "AudioContext" in opts ? opts.AudioContext : (window.AudioContext || window.webkitAudioContext);
  const engine = Ctx ? pickEngine() : "element";
  let impl = engine === "buffer" ? createWebDeck({ ...opts, AudioContext: Ctx }, () => swapToElements()) : createElementDeck(opts);
  function swapToElements() {
    const old = impl;
    impl = createElementDeck({ ...opts, AudioContext: null });
    impl.enabled = old.enabled; impl.muted = old.muted;
    return impl;
  }
  const deck = {};
  for (const k of ["enabled", "muted"]) Object.defineProperty(deck, k, { get: () => impl[k], set: (v) => { impl[k] = v; }, enumerable: true });
  for (const k of ["unlocked", "id", "wanted", "played", "bad", "mode"]) Object.defineProperty(deck, k, { get: () => impl[k], enumerable: true });
  for (const k of ["unlock", "poke", "plan", "cue", "preload", "prefetch", "pause", "resume", "stop", "setMuted", "snapshot"]) deck[k] = (...a) => impl[k]?.(...a);
  return installDebug(deck, engine);
}

function createWebDeck(opts, fallback) {
  const {
    url = (id) => `/api/preview/${encodeURIComponent(id)}`,
    artwork = () => null,
    fadeMs: fadeOpt = 900, reduceMotion = false, tailAt = 38, fetchTimeoutMs = 30000,
    onPlaying = () => {}, onStop = () => {}, controls = {},
    AudioContext: Ctx,
  } = opts;

  // prefers-reduced-motion is a VISUAL preference: audio still crossfades (shorter), never a hard cut.
  const fadeMs = reduceMotion ? Math.min(fadeOpt, 400) : fadeOpt;
  let ctx = null, master = null, keep = null;
  const cache = new Map();            // id → { id, st: fetching|ready|failed, buf, ctrl, p, t }
  const raw = new Map();              // id → Promise<ArrayBuffer>: bytes fetched before the tap (decodeAudioData needs the unlocked context)
  const voices = new Set();           // { src, gain, id, startedAt, stopAt, tail }
  let token = 0, pausedFlag = false, pendingCue = null, pendingId = null, cur = null, wantPre = null, poll = 0;

  const deck = {
    enabled: false, unlocked: false, muted: false,
    id: null, wanted: null,
    played: new Set(),
    bad: new Set(),                   // ids that failed to load (deleted from the library…)
    get mode() { return "webaudio"; },

    /** Must run inside the Begin tap: creates + resumes the context, plays a silent buffer, starts the keep-alive. */
    unlock() {
      if (deck.unlocked) return;
      try {
        ctx = new Ctx();
        master = ctx.createGain(); master.gain.value = deck.muted ? 0 : 1; master.connect(ctx.destination);
      } catch { ctx = null; fallback().unlock(); return; }
      deck.unlocked = true;
      ctx.resume?.().catch?.(() => {});
      try { const n = ctx.createBufferSource(); n.buffer = ctx.createBuffer(1, 1, 22050); n.connect(ctx.destination); n.start(0); } catch {}
      // iOS routes Web Audio through the ringer/silent-switch category unless a media element is playing.
      try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
      try {
        keep = document.createElement("audio");
        keep.src = "/silence.wav"; keep.loop = true; keep.preload = "auto";
        keep.setAttribute("playsinline", ""); keep.setAttribute("aria-hidden", "true"); keep.hidden = true;
        document.body.appendChild(keep);
        keep.play()?.catch?.(() => {});
      } catch { keep = null; }
      ctx.onstatechange = () => { if (!pausedFlag && ctx.state !== "running" && cur) ctx.resume().catch(() => {}); };
      // iOS interrupts the context (call, Siri, lock): any later tap gets it going again.
      document.addEventListener("pointerdown", () => deck.poke(), { capture: true, passive: true });
      mediaSession();
    },
    poke() {
      if (ctx && !pausedFlag && ctx.state !== "running") ctx.resume().catch(() => {});
      if (keep && !pausedFlag && keep.paused) keep.play()?.catch?.(() => {});
    },

    /** The ordered candidates a cue would try, or null when the current track should carry on. */
    plan(cands, allowRepeat, curId = deck.id, played = deck.played) {
      const list = (cands || []).filter((c) => c && c.id && !deck.bad.has(c.id));
      if (!list.length) return null;
      if (list.some((c) => c.id === curId) && (allowRepeat || list[0].id === curId)) return null;
      const fresh = list.filter((c) => !played.has(c.id));
      return allowRepeat ? list : (fresh.length ? fresh : list);
    },

    /** Play the first usable candidate (crossfading from the current track); keep the current one if it is first. */
    cue(cands, { allowRepeat = false, force = false } = {}) {
      if (!deck.enabled || !deck.unlocked) return;
      deck.wanted = cands; deck.wantedRepeat = allowRepeat;
      if (pausedFlag) { pendingCue = { cands, allowRepeat }; deck.preload(cands, { allowRepeat }); return; }
      pendingCue = null;
      let order = deck.plan(cands, allowRepeat);
      if (!order && force) {
        const list = (cands || []).filter((c) => c && c.id && !deck.bad.has(c.id));
        const fresh = list.filter((c) => !deck.played.has(c.id));
        order = fresh.length ? fresh : list;
      }
      if (!order || !order.length) return; // nothing for this slide: let the current track carry on
      const my = ++token;
      pendingId = order[0].id;
      deck.poke();
      get(order[0]); prune();
      tryPlay(order, my);
    },

    /** Before the Begin tap: fetch the first track's bytes now; decode starts the moment the tap creates the context. */
    prefetch(cands) {
      const c = (cands || []).find((x) => x && x.id && !deck.bad.has(x.id));
      if (!deck.enabled || !c || ctx || raw.has(c.id)) return;
      const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), fetchTimeoutMs);
      const p = fetch(url(c.id), { credentials: "same-origin", signal: ctrl.signal }).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); });
      p.catch(() => raw.delete(c.id));
      raw.set(c.id, p);
    },

    /** Warm the cache with the track the NEXT slide will most likely cue, so that cue is instant. */
    preload(cands, { allowRepeat = false } = {}) {
      if (!deck.enabled || !deck.unlocked) return;
      const curId = pendingId || deck.id;
      const order = deck.plan(cands, allowRepeat, curId, new Set([...deck.played, curId]));
      const c = order?.[0];
      if (!c || c.id === curId) return;
      wantPre = c.id;
      get(c); prune();
    },

    pause() {
      pausedFlag = true;
      ctx?.suspend?.().catch?.(() => {});
      keep?.pause();
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    },
    resume() {
      if (!pausedFlag && !pendingCue) return;
      pausedFlag = false;
      ctx?.resume?.().catch?.(() => {});
      if (keep) keep.play()?.catch?.(() => {});
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = cur ? "playing" : "none";
      if (pendingCue) { const q = pendingCue; deck.cue(q.cands, { allowRepeat: q.allowRepeat }); }
    },
    stop() {
      token++; pendingCue = null; pendingId = null; wantPre = null; pausedFlag = false;
      for (const e of cache.values()) if (e.st === "fetching") e.ctrl.abort();
      cache.clear();
      for (const v of [...voices]) drop(v);
      cur = null; deck.id = null; clearInterval(poll); poll = 0;
      keep?.pause();
      ctx?.resume?.().catch?.(() => {});
      onStop();
      if ("mediaSession" in navigator) { navigator.mediaSession.playbackState = "none"; navigator.mediaSession.metadata = null; }
    },
    setMuted(m) {
      deck.muted = m;
      if (ctx) master.gain.setTargetAtTime(m ? 0 : 1, ctx.currentTime, 0.03);
    },
    /** For tests / diagnostics: the buffers held and the voices sounding. */
    snapshot() {
      return [...[...cache.values()].map((e) => ({ id: e.id, st: e.st, src: "" })), ...[...voices].map((v) => ({ id: v.id, st: "voice", src: "" }))];
    },
  };

  // ── fetch + decode ──────────────────────────────────────────────────────────
  /** The cache entry for a candidate, starting its fetch + decode if nobody has yet. */
  function get(c) {
    let e = cache.get(c.id);
    if (e && e.st !== "failed") { e.t = performance.now(); return e; }
    e = { id: c.id, st: "fetching", buf: null, ctrl: new AbortController(), p: null, t: performance.now() };
    cache.set(c.id, e);
    const timer = setTimeout(() => e.ctrl.abort(), fetchTimeoutMs);
    e.p = (async () => {
      let bytes = null;
      const pre = raw.get(c.id); raw.delete(c.id);
      if (pre) { try { bytes = await pre; } catch { bytes = null; } }
      if (!bytes) {
        const r = await fetch(url(c.id), { credentials: "same-origin", signal: e.ctrl.signal });
        if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { http: r.status });
        bytes = await r.arrayBuffer();
      }
      const buf = await decode(bytes);
      if (cache.get(c.id) !== e) throw new Error("dropped");
      e.buf = buf; e.st = "ready";
      return e;
    })().catch((err) => {
      if (cache.get(c.id) === e) {
        e.st = "failed";
        if (err?.http || !e.ctrl.signal.aborted) deck.bad.add(c.id); else cache.delete(c.id);
      }
      throw err;
    }).finally(() => clearTimeout(timer));
    e.p.catch(() => {}); // failures are handled by whoever awaits it (tryPlay)
    return e;
  }
  function decode(ab) { // promise form on modern engines, callback form for older Safari
    return new Promise((res, rej) => {
      try { const p = ctx.decodeAudioData(ab, res, rej); p?.then?.(res, rej); } catch (e) { rej(e); }
    });
  }
  /** Abort fetches nobody wants (fast skipping) and trim decoded buffers to the LRU. */
  function prune() {
    const keepIds = new Set([pendingId, wantPre, deck.id, ...[...voices].map((v) => v.id)]);
    for (const [id, e] of cache) if (e.st === "fetching" && !keepIds.has(id)) { e.ctrl.abort(); cache.delete(id); }
    for (const [id, e] of cache) if (e.st === "failed") cache.delete(id); // the id stays in deck.bad
    const ready = [...cache.values()].filter((e) => e.st === "ready" && !keepIds.has(e.id)).sort((a, b) => a.t - b.t);
    for (let n = cache.size; n > KEEP && ready.length; n--) cache.delete(ready.shift().id);
  }

  // ── voices ──────────────────────────────────────────────────────────────────
  function gainTo(g, to, sec) {
    const p = g.gain, t = ctx.currentTime;
    p.cancelScheduledValues(t); p.setValueAtTime(p.value, t);
    if (sec > 0) p.linearRampToValueAtTime(to, t + sec); else p.setValueAtTime(to, t);
  }
  function drop(v) {
    voices.delete(v);
    v.src.onended = null;
    try { v.src.stop(); } catch {}
    try { v.src.disconnect(); v.gain.disconnect(); } catch {}
  }
  function startVoice(e, c) {
    const src = ctx.createBufferSource(); src.buffer = e.buf;
    const gain = ctx.createGain(); gain.gain.value = 0;
    src.connect(gain); gain.connect(master);
    const v = { src, gain, id: c.id, startedAt: ctx.currentTime, stopAt: 0, tail: false };
    voices.add(v);
    src.onended = () => { if (!voices.has(v)) return; drop(v); if (v === cur && !pausedFlag) { cur = null; deck.id = null; rescue(); } };
    src.start(0);
    gainTo(gain, 1, fadeMs / 1000);
    const d = fadeMs / 1000;
    for (const o of voices) if (o !== v && !o.stopAt) {
      gainTo(o.gain, 0, d); o.stopAt = ctx.currentTime + d + 0.05;
      try { o.src.stop(o.stopAt); } catch {}
    }
    cur = v; deck.id = c.id; pendingId = null; deck.played.add(c.id);
    if (!poll) poll = setInterval(tick, 100);
  }
  /** On the audio clock (frozen while suspended): tail crossfade, and removal of faded-out voices. */
  function tick() {
    if (!ctx) return;
    const t = ctx.currentTime;
    for (const v of [...voices]) if (v.stopAt && t >= v.stopAt) drop(v);
    if (cur && !cur.tail && !pausedFlag && t - cur.startedAt >= tailAt) { cur.tail = true; deck.cue(deck.wanted, { allowRepeat: deck.wantedRepeat, force: true }); }
    if (!voices.size) { clearInterval(poll); poll = 0; }
  }

  /** Current track ran out before a new cue: start the slide's candidates again. */
  function rescue() { const w = deck.wanted; if (w) deck.cue(w, { allowRepeat: deck.wantedRepeat, force: true }); }

  async function tryPlay(list, tok) {
    for (const c of list) {
      if (tok !== token) return;
      if (deck.bad.has(c.id)) continue;
      let e;
      try { e = await get(c).p; } catch { continue; }
      if (tok !== token) return;
      startVoice(e, c); prune();
      onPlaying(c); setMedia(c);
      return;
    }
  }

  function setMedia(c) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    try {
      const art = artwork(c);
      navigator.mediaSession.metadata = new MediaMetadata({ title: c.title || "Untitled", artist: c.artist || "", album: "Navidrome Wrapped", artwork: art ? [{ src: art, sizes: "160x160" }] : [] });
      navigator.mediaSession.playbackState = pausedFlag ? "paused" : "playing";
    } catch {}
  }
  function mediaSession() {
    if (!("mediaSession" in navigator)) return;
    const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
    set("play", controls.play ? () => controls.play() : null);
    set("pause", controls.pause ? () => controls.pause() : null);
    set("nexttrack", controls.next ? () => controls.next() : null);
    set("previoustrack", controls.prev ? () => controls.prev() : null);
  }

  return deck;
}
