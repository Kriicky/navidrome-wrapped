// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** story-audio-debug.js — opt-in audio event log. ?audiodebug=1 turns it on (kept in localStorage), ?audiodebug=0 clears it.
 *  Off: this module does nothing. On: small fixed panel + console.log of deck calls, preview fetches, decodes, gain ramps. */
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };
const q = new URLSearchParams(location.search).get("audiodebug");
if (q === "1") store.set("nw-audiodebug", "1"); else if (q === "0") store.set("nw-audiodebug", null);
export const debugOn = store.get("nw-audiodebug") === "1";
const lines = [], t0 = performance.now();
let box = null;
export function dbg(msg) {
  if (!debugOn) return;
  const l = `${((performance.now() - t0) / 1000).toFixed(3)} ${msg}`;
  lines.push(l); console.log("[audio]", l);
  if (box) { box.textContent += l + "\n"; box.scrollTop = box.scrollHeight; }
}
export function installDebug(deck, engine) {
  if (!debugOn) return deck;
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:fixed;right:6px;bottom:6px;z-index:99999;width:min(46ch,92vw);font:10px/1.3 monospace;background:#000c;color:#9f9;border-radius:6px;padding:4px";
  box = document.createElement("pre"); box.style.cssText = "margin:0;height:9em;overflow:auto;white-space:pre-wrap"; box.textContent = lines.join("\n") + "\n";
  const b = document.createElement("button"); b.textContent = "Copy log"; b.style.cssText = "font:11px sans-serif;margin-top:3px";
  b.onclick = async () => { const t = lines.join("\n"); try { await navigator.clipboard.writeText(t); b.textContent = "Copied"; } catch { const r = document.createRange(); r.selectNodeContents(box); getSelection().removeAllRanges(); getSelection().addRange(r); b.textContent = "Select+copy manually"; } };
  wrap.append(box, b); document.body.appendChild(wrap);
  dbg(`engine=${engine} ua=${navigator.userAgent}`);
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    const P = AC.prototype, ctor = window.AudioContext;
    const dd = P.decodeAudioData; P.decodeAudioData = function (ab, ...r) { const n = ab?.byteLength; dbg(`decode start ${n} B state=${this.state} sr=${this.sampleRate}`); const t = performance.now(); const p = dd.call(this, ab, ...r); p?.then?.((b) => dbg(`decode ok ${(performance.now() - t) | 0}ms ${b.duration.toFixed(1)}s`), (e) => dbg(`decode ERROR ${e?.message || e}`)); return p; };
    const cg = P.createGain; P.createGain = function () { const g = cg.call(this); for (const m of ["linearRampToValueAtTime", "setValueAtTime", "setTargetAtTime", "cancelScheduledValues"]) { const o = g.gain[m]; g.gain[m] = (...a) => { dbg(`gain.${m}(${a.map((x) => +x.toFixed?.(3) ?? x).join(",")}) value=${g.gain.value.toFixed(3)} now=${this.currentTime.toFixed(3)}`); return o.apply(g.gain, a); }; } return g; };
    const cb = P.createBufferSource; P.createBufferSource = function () { const n = cb.call(this); const s = n.start, p = n.stop; n.start = (...a) => { dbg(`voice start ${a} now=${this.currentTime.toFixed(3)} len=${n.buffer?.duration?.toFixed(1)}`); return s.apply(n, a); }; n.stop = (...a) => { dbg(`voice stop ${a} now=${this.currentTime.toFixed(3)}`); return p.apply(n, a); }; return n; };
  }
  const f = window.fetch;
  window.fetch = function (u, o) { const s = String(u); if (!s.includes("/api/preview/")) return f.apply(this, arguments); const t = performance.now(); dbg(`fetch start ${s}`); return f.apply(this, arguments).then((r) => { dbg(`fetch headers ${r.status} ${(performance.now() - t) | 0}ms`); return r; }, (e) => { dbg(`fetch FAIL ${e?.name} ${(performance.now() - t) | 0}ms`); throw e; }); };
  for (const k of ["unlock", "cue", "preload", "prefetch", "pause", "resume", "stop", "setMuted"]) {
    const o = deck[k]; deck[k] = (...a) => { dbg(`deck.${k}(${k === "cue" || k === "preload" || k === "prefetch" ? (a[0] || []).map((c) => c.id).join(",") : a.join(",")})`); return o?.apply(deck, a); };
  }
  return deck;
}
