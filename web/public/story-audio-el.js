// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-audio.js — the Wrapped soundtrack engine (seamless on phones).
 *
 * Why it exists (what made the old two-<audio> deck stutter on mobile):
 *  - iOS Safari ignores HTMLMediaElement.volume, so "crossfades" were hard cuts. Here every track is an
 *    <audio> → MediaElementAudioSourceNode → GainNode → master GainNode → destination, and the fades are
 *    AudioParam ramps, which iOS honours. Without AudioContext it falls back to element.volume.
 *  - The next preview only started loading when its slide appeared (network + server transcode start = a gap or a
 *    late fade). Now the story calls preload() with the NEXT slide's candidates as soon as a slide begins, and
 *    that element is already buffered (iOS ignores preload="auto", so there it is primed: played silently at
 *    gain 0 for an instant and paused) when the cue arrives.
 *  - Autoplay: one fixed pool of elements is created and unlocked inside the first tap (the "Drop the needle"
 *    click), together with the AudioContext. Elements are reused for the whole story, never re-created, so
 *    Safari's per-element activation keeps applying. A tap anywhere re-resumes a context iOS interrupted.
 *  - Fast tapping: every cue carries a token; a stale cue never starts or fades anything, "starting" elements
 *    are released the moment a newer cue arrives, so exactly one track is audible and the pool stays at POOL
 *    elements (current + fading-out + preloaded). Released elements get src removed + load() so the server
 *    sees the hang-up and stops transcoding.
 *  - A preview is ~40 s but a slide sequence can keep one track for longer: at TAIL_AT s the engine cues the next
 *    candidate (or the same track again) and crossfades instead of cutting at the end.
 *  - Lock screen / headphones: Media Session metadata + play/pause/next/previous handlers.
 */
const IOS = typeof navigator !== "undefined" && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

export function createElementDeck(opts = {}) {
  const {
    url = (id) => `/api/preview/${encodeURIComponent(id)}`,
    artwork = () => null,
    fadeMs: fadeOpt = 900, reduceMotion = false, pool = 3, tailAt = 38,
    onPlaying = () => {}, onStop = () => {}, controls = {},
  } = opts;
  const fadeMs = reduceMotion ? Math.min(fadeOpt, 400) : fadeOpt; // reduced motion is visual: shorter fade, never a hard cut
  const Ctx = "AudioContext" in opts ? opts.AudioContext : (window.AudioContext || window.webkitAudioContext);
  const prime = opts.prime ?? IOS;

  let ctx = null, master = null;
  const slots = [];                   // { el, gain, id, st: idle|loading|starting|live|out, tok, t, tm, iv, tail, onfail }
  let lastPreload = null, token = 0, pausedFlag = false, pendingCue = null, pendingId = null, cur = null;

  const deck = {
    enabled: false, unlocked: false, muted: false,
    id: null, wanted: null,
    played: new Set(),
    bad: new Set(),                   // ids that failed to load (deleted from the library…)
    get mode() { return ctx ? "webaudio" : "element"; },

    /** Must run inside the Begin tap. Creates + unlocks the AudioContext and the element pool. */
    unlock() {
      if (deck.unlocked) return;
      deck.unlocked = true;
      const build = (useCtx) => {
        for (const s of slots.splice(0)) { s.el.remove(); }
        ctx = null; master = null;
        if (useCtx && Ctx) { ctx = new Ctx(); master = ctx.createGain(); master.gain.value = deck.muted ? 0 : 1; master.connect(ctx.destination); }
        for (let i = 0; i < pool; i++) {
          const el = document.createElement("audio");
          el.preload = "auto"; el.setAttribute("playsinline", ""); el.setAttribute("aria-hidden", "true"); el.hidden = true;
          document.body.appendChild(el);
          const s = { el, gain: null, id: null, st: "idle", tok: 0, t: 0 };
          if (ctx) {
            const src = ctx.createMediaElementSource(el); s.gain = ctx.createGain(); s.gain.gain.value = 0;
            src.connect(s.gain); s.gain.connect(master);
          }
          slots.push(s);
        }
      };
      try { build(true); } catch { try { ctx?.close(); } catch {} build(false); }
      if (ctx) {
        ctx.resume?.().catch?.(() => {});
        try { const b = ctx.createBuffer(1, 1, 22050), n = ctx.createBufferSource(); n.buffer = b; n.connect(ctx.destination); n.start(0); } catch {}
        ctx.onstatechange = () => { if (!pausedFlag && ctx.state !== "running" && cur) ctx.resume().catch(() => {}); };
      }
      // Safari unlocks per element: a play() in the gesture (no src yet → rejects) marks it user-activated.
      for (const s of slots) {
        s.el.muted = true;
        const p = s.el.play(); if (p?.catch) p.catch(() => {});
        s.el.pause(); s.el.muted = deck.muted && !ctx;
      }
      // iOS interrupts the context (call, Siri, lock): any later tap gets it going again.
      document.addEventListener("pointerdown", () => deck.poke(), { capture: true, passive: true });
      mediaSession();
    },
    poke() { if (ctx && ctx.state !== "running") ctx.resume().catch(() => {}); },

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
      for (const s of slots) if (s.st === "starting") release(s); // fast tapping: drop unfinished older starts
      pendingId = order[0].id;
      tryPlay(order, my);
    },

    /** Warm the pool with the track the NEXT slide will most likely cue, so that cue is instant. */
    preload(cands, { allowRepeat = false } = {}) {
      if (!deck.enabled || !deck.unlocked) return;
      lastPreload = [cands, { allowRepeat }];
      const curId = pendingId || deck.id;
      const order = deck.plan(cands, allowRepeat, curId, new Set([...deck.played, curId]));
      const c = order?.[0];
      if (!c || c.id === curId || slots.some((s) => s.id === c.id && s.st !== "idle" && s.st !== "out")) return;
      const s = acquire(false);
      if (!s) return;
      load(s, c);
      if (prime && ctx) { // iOS ignores preload="auto": start it silently (gain 0) and park it at 0:00
        const p = s.el.play();
        p?.then?.(() => { if (s.st === "loading" && s.id === c.id) { s.el.pause(); try { s.el.currentTime = 0; } catch {} } }).catch?.(() => {});
      }
    },

    pause() {
      pausedFlag = true;
      for (const s of slots) if (s.st === "live" || s.st === "starting" || s.st === "out") s.el.pause();
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    },
    resume() {
      if (!pausedFlag && !pendingCue) return;
      pausedFlag = false;
      deck.poke();
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = cur ? "playing" : "none";
      if (pendingCue) {
        const q = pendingCue, switching = !!deck.plan(q.cands, q.allowRepeat);
        deck.cue(q.cands, { allowRepeat: q.allowRepeat });
        if (!switching && cur?.st === "live") play(cur, 250); // same track carries on
        return;
      }
      for (const s of slots) if (s.st === "live" || s.st === "out") play(s, s.st === "live" ? 250 : 0);
    },
    stop() {
      token++; pendingCue = null; pendingId = null; pausedFlag = false;
      for (const s of slots) release(s);
      cur = null; deck.id = null; onStop();
      if ("mediaSession" in navigator) { navigator.mediaSession.playbackState = "none"; navigator.mediaSession.metadata = null; }
    },
    setMuted(m) {
      deck.muted = m;
      if (ctx) master.gain.setTargetAtTime(m ? 0 : 1, ctx.currentTime, 0.03);
      else for (const s of slots) s.el.muted = m;
    },
    /** For tests / diagnostics: what the pool holds right now. */
    snapshot() { return slots.map((s) => ({ id: s.id, st: s.st, src: s.el.getAttribute("src") || "" })); },
  };

  // ── internals ──────────────────────────────────────────────────────────────
  function ramp(s, to, ms, done) {
    clearTimeout(s.tm); clearInterval(s.iv);
    const d = ms;
    if (s.gain) {
      const p = s.gain.gain, t = ctx.currentTime;
      p.cancelScheduledValues(t); p.setValueAtTime(p.value, t);
      if (d > 0) p.linearRampToValueAtTime(to, t + d / 1000); else p.setValueAtTime(to, t);
    } else if (d <= 0) s.el.volume = to;
    else {
      const from = s.el.volume, t0 = performance.now();
      s.iv = setInterval(() => {
        const k = Math.min(1, (performance.now() - t0) / d);
        s.el.volume = Math.max(0, Math.min(1, from + (to - from) * k));
        if (k >= 1) clearInterval(s.iv);
      }, 40);
    }
    if (done) s.tm = setTimeout(done, d + 40);
  }
  function setGainNow(s, v) { if (s.gain) { const t = ctx.currentTime; s.gain.gain.cancelScheduledValues(t); s.gain.gain.setValueAtTime(v, t); } else s.el.volume = v; }

  function release(s) {
    clearTimeout(s.tm); clearInterval(s.iv);
    const el = s.el;
    el.onerror = el.onended = el.ontimeupdate = null;
    s.onfail = null; s.tok = 0; s.tail = false;
    if (s === cur) { cur = null; deck.id = null; }
    setGainNow(s, 0);
    try { el.pause(); } catch {}
    if (el.getAttribute("src") !== null) { el.removeAttribute("src"); el.load(); } // drops the connection → server stops transcoding
    s.id = null; s.st = "idle";
  }

  /** A free element: idle, else (if allowed to evict playing ones) a stale preload, else the oldest fading one. */
  function acquire(forPlay) {
    const idle = slots.find((s) => s.st === "idle");
    if (idle) return idle;
    const pre = slots.find((s) => s.st === "loading");
    if (pre) { release(pre); return pre; }
    if (!forPlay) return null;
    const out = slots.filter((s) => s.st === "out").sort((a, b) => a.t - b.t)[0];
    if (out) { release(out); return out; }
    return null;
  }

  function load(s, c) {
    const el = s.el;
    s.id = c.id; s.st = "loading"; s.t = performance.now(); s.tail = false;
    setGainNow(s, 0);
    el.onerror = () => { deck.bad.add(c.id); const f = s.onfail; s.onfail = null; if (f) f(); else if (s.st === "loading") { release(s); if (lastPreload) deck.preload(...lastPreload); } else if (s === cur) rescue(); };
    el.onended = () => { if (s === cur && s.st === "live" && !pausedFlag) rescue(); };
    el.ontimeupdate = () => {
      if (s === cur && s.st === "live" && !s.tail && el.currentTime >= tailAt && !pausedFlag) { s.tail = true; deck.cue(deck.wanted, { allowRepeat: deck.wantedRepeat, force: true }); }
    };
    el.preload = "auto";
    el.src = url(c.id);
    el.load();
  }

  /** Current track died or ran out before a new cue: start the slide's candidates again. */
  function rescue() { const w = deck.wanted; if (cur) release(cur); if (w) deck.cue(w, { allowRepeat: deck.wantedRepeat, force: true }); }

  function play(s, fadeIn) {
    const p = s.el.play();
    if (p?.catch) p.catch(() => {});
    if (fadeIn && s.st === "live") { setGainNow(s, 0); ramp(s, 1, fadeIn); } else if (s.st === "live") ramp(s, 1, 0);
  }

  function tryPlay(list, tok) {
    if (tok !== token || !list.length) return;
    const [c, ...rest] = list;
    if (deck.bad.has(c.id)) return tryPlay(rest, tok);
    let s = slots.find((x) => x.id === c.id && x.st === "loading");
    if (!s) { s = acquire(true); if (!s) return; load(s, c); }
    s.st = "starting"; s.tok = tok;
    if (!ctx) s.el.muted = deck.muted;
    s.onfail = () => { if (tok === token && s.tok === tok) { release(s); tryPlay(rest, tok); } };
    const go = () => {
      if (tok !== token || s.tok !== tok || s.st !== "starting") return;
      if (pausedFlag) { s.st = "live"; s.el.pause(); setGainNow(s, 1); } // paused while it was loading: ready, silent
      else { s.st = "live"; ramp(s, 1, fadeMs); }
      s.t = performance.now(); s.onfail = null;
      for (const o of slots) if (o !== s && o.st === "live") { o.st = "out"; ramp(o, 0, fadeMs, () => { if (o.st === "out") release(o); }); }
      cur = s; deck.id = c.id; pendingId = null; deck.played.add(c.id);
      onPlaying(c); setMedia(c);
    };
    const p = s.el.play();
    if (p?.then) p.then(go).catch((err) => {
      if (err?.name === "NotAllowedError" || err?.name === "AbortError") return; // refused, or superseded
      deck.bad.add(c.id); s.onfail?.();
    });
    else go();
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
