// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-transitions.js - slide-to-slide choreography for the Wrapped story (sleeve pulled off the next record).
 *
 * Flat, print-like and transform/opacity only. The root (.st) already switches to the NEW background colour; a
 * `.st-wipe` panel in the OLD colour sits under the backdrop and slides away in the travel direction, so the new
 * colour is "pulled out" from under it. The outgoing slide stays mounted as `.is-leaving` (drifts + fades toward the
 * travel direction); the incoming slide keeps its normal [data-in] entrance, delayed by --st-lead and nudged sideways
 * by --fx-x. Back navigation mirrors everything. Reduced motion: the panel and both slides just crossfade.
 *
 * hold(ms): used by the cover's "Drop the needle". The incoming slide is mounted (is-active, so state, audio and
 * progress are immediate) but `is-pending` (hidden, animations paused) while the cover keeps playing the needle
 * animation; after ms (or skip()) the wipe starts. Interrupting (rapid taps) snaps any running transition first.
 */
export const LEAD = 240;          // ms after the wipe starts before the incoming content begins to enter
export const WIPE = 720;          // ms, the panel travel

export function createTransitions({ root, slides, reduceMotion }) {
  let panel = null, outgoing = null, incoming = null, timer = 0, safety = 0, queued = [], holdMs = 0, holding = false;
  const wipe = reduceMotion ? 320 : WIPE;

  function flush() { const q = queued; queued = []; for (const f of q) try { f(); } catch { /* ignore */ } }

  /** Snap any running transition to its end state. */
  function finish() {
    clearTimeout(timer); clearTimeout(safety);
    panel?.remove(); panel = null;
    for (const s of slides()) s.classList.remove("is-leaving", "is-pending");
    outgoing = incoming = null; holding = false;
    delete root.dataset.fx; delete root.dataset.hold;
    flush();
  }

  function begin() {
    holding = false; delete root.dataset.hold;
    incoming?.classList.remove("is-pending");
    panel?.classList.add("is-going");
    flush();
    safety = setTimeout(function chk() {
      if (root.classList.contains("is-paused")) { safety = setTimeout(chk, 400); return; }
      finish();
    }, wipe + (reduceMotion ? 120 : 900));
  }

  return {
    /** Ask the next run() to hold the cover for ms before wiping. */
    armHold(ms) { holdMs = ms; },
    holding: () => holding,
    skip() { if (holding) { clearTimeout(timer); begin(); } },
    /** Run fn once the incoming slide is visible (immediately when nothing is pending). */
    whenRevealed(fn) { if (holding) queued.push(fn); else fn(); },
    finish,
    run(from, to, dir, fromBg) {
      finish();
      if (!from || !to || from === to) { holdMs = 0; return; }
      root.dataset.fx = "1";
      root.style.setProperty("--fx-x", `${dir * 2.25}rem`);
      root.style.setProperty("--st-lead", `${LEAD}ms`);
      root.style.setProperty("--fx-dur", `${wipe}ms`);
      root.dataset.fxDir = dir > 0 ? "fwd" : "back";
      outgoing = from; incoming = to;
      from.classList.add("is-leaving");
      panel = document.createElement("div");
      panel.className = "st-wipe";
      panel.dataset.bg = fromBg || "0";
      panel.setAttribute("aria-hidden", "true");
      panel.addEventListener("animationend", (e) => { if (e.target === panel) finish(); });
      root.prepend(panel);
      const hold = holdMs; holdMs = 0;
      if (hold > 0) {
        holding = true; root.dataset.hold = "1";
        to.classList.add("is-pending");
        timer = setTimeout(begin, hold);
      } else begin();
    },
  };
}
