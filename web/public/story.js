// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story.js — the Wrapped story: a record in eleven tracks, with a soundtrack from your own library.
 *
 * Slides (skipped when they would be empty: genres without tags, discovery without new artists):
 *   cover · time · genres · artists (countdown) · spotlight (#1 artist) · tracks · albums · clock · streak
 *   · discovery · outro (liner notes)
 *
 * Playback: "Drop the needle" starts auto-advance (story-style progress bar; tap the left third to go
 * back, elsewhere to go forward, press and hold or Space to pause, M to mute) and the soundtrack: each
 * slide cues a ~40 s preview of a track tied to what it shows (the #1 artist's most played song on the
 * artist slides, …), crossfading between two <audio> elements unlocked by that first click. Previews come
 * from /api/preview (the service streams them from Navidrome with your session's own token); candidates
 * come from /api/soundtrack and are tried in order, since history holds tracks since deleted. Without a
 * soundtrack (old session, PREVIEWS=0) the story runs silently. Arrow keys / buttons always work.
 *
 * Session rules (unchanged): /wrapped/<user> renders only for that user's session; otherwise the
 * sign-in form (or, with REQUIRE_LOGIN=0, the user picker).
 */
import { fmtDate } from "/format.js";
import { getSession, login, logout, preferredUser, rememberUser } from "/auth.js";
import { detailHref, ensureDetailCss } from "/detail.js";
import { renderCardBlob, shareOrDownload, cardFilename } from "/sharecard.js";
import { renderStreakCalendar } from "/story-calendar.js";
import { createDeck } from "/story-audio.js?v=20261210b";
import { createTransitions, LEAD } from "/story-transitions.js";
ensureDetailCss();

const CHEVRON = `<svg class="dv-chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ── Resolve user: URL path + server session ──────────────────────────────────
const pathParts = window.location.pathname.split("/").filter(Boolean);
let pathUser = null;
try { pathUser = pathParts[1] ? decodeURIComponent(pathParts[1]) : null; } catch { pathUser = null; }
let user = null;

function esc(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const enc = encodeURIComponent;
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;
const artUrl = (id, label) => `/api/artwork/${enc(id)}?v=2&name=${enc(String(label || "").slice(0, 8))}`;
/** Hero images: a 600px cover through the session-gated proxy (needs the soundtrack token and a track from your
 *  own history), falling back to the public 160px thumbnail. */
function heroImg(img, trackId, kind, fallback) {
  if (!img || !fallback) return;
  if (deck.enabled && trackId) {
    img.onerror = () => { img.onerror = null; img.src = fallback; };
    img.src = `/api/cover/${enc(trackId)}?kind=${kind}`;
  } else img.src = fallback;
}

// ── Sign-in overlay (unchanged behaviour) ────────────────────────────────────
let focusTrapInstalled = false;
function trapFocus(modal) {
  const sel = 'button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])';
  const bg = $("wrapped-container");
  if (bg) { bg.setAttribute("aria-hidden", "true"); bg.inert = true; }
  (modal.querySelector("#login-username") || modal.querySelector(sel) || modal.querySelector(".signin-card"))?.focus();
  if (focusTrapInstalled) return;
  focusTrapInstalled = true;
  modal.addEventListener("keydown", e => {
    if (e.key === "Escape") { window.location.href = "/"; return; }
    if (e.key !== "Tab") return;
    const items = [...modal.querySelectorAll(sel)].filter(el => el.offsetParent !== null);
    if (items.length === 0) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
}
function setLoginError(msg) { const el = $("login-error"); if (el) el.textContent = msg || ""; }
function showSignInOverlay({ loginRequired = true, prefill = "", message = "" } = {}) {
  const overlay = $("signin-overlay");
  if (!overlay) return;
  overlay.style.display = "flex";
  const form = $("login-form"), picker = $("picker-section");
  if (form) form.hidden = !loginRequired;
  if (picker) picker.hidden = loginRequired;
  const title = $("signin-title"), sub = $("signin-sub");
  if (!loginRequired) {
    if (title) title.textContent = "Who's listening?";
    if (sub) sub.hidden = true;
    loadPicker();
  } else if (prefill) {
    const u = $("login-username");
    if (u) u.value = prefill;
  }
  if (message) setLoginError(message);
  trapFocus(overlay);
  if (prefill && loginRequired) $("login-password")?.focus();
}
function loadPicker() {
  fetch("/api/users").then(r => r.json()).then(data => {
    const list = $("signin-user-list");
    if (!list) return;
    if (data.users.length === 0) {
      list.innerHTML = `<div class="empty-state"><span class="empty-disc" aria-hidden="true"></span><div><strong>No listeners yet</strong>Play some tracks and the plugin will start pushing events.</div></div>`;
      return;
    }
    list.innerHTML = data.users.map(u => `
      <button class="signin-user-btn" data-user="${esc(u.username)}">
        <span>${esc(u.username)}</span>
        <span class="plays">${u.plays.toLocaleString()} play${u.plays !== 1 ? "s" : ""}</span>
      </button>`).join("");
    list.querySelectorAll(".signin-user-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const chosen = btn.dataset.user;
        rememberUser(chosen);
        window.location.href = `/wrapped/${enc(chosen)}`;
      });
    });
    (list.querySelector("button"))?.focus();
  }).catch(() => {
    const list = $("signin-user-list");
    if (list) list.innerHTML = `<div class="text-sm text-muted">Could not load users.</div>`;
  });
}
$("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("login-submit");
  const username = $("login-username").value.trim();
  const passEl = $("login-password");
  const password = passEl.value;
  setLoginError("");
  if (btn) btn.disabled = true;
  try {
    const r = await login(username, password);
    if (r.ok) {
      rememberUser(r.user);
      window.location.assign(`/wrapped/${enc(r.user)}`);
      return;
    }
    passEl.value = "";
    setLoginError(r.error);
    passEl.focus();
  } catch {
    passEl.value = "";
    setLoginError("Could not reach the server. Check your connection and try again.");
  } finally {
    if (btn) btn.disabled = false;
  }
});
$("signin-cancel")?.addEventListener("click", () => { window.location.href = "/"; });
$("logout-btn")?.addEventListener("click", async () => {
  deck.stop();
  await logout();
  rememberUser(null);
  window.location.assign("/wrapped");
});

// ── Soundtrack: Web Audio crossfades, next-slide preload, Media Session (public/story-audio.js) ──
const deck = createDeck({
  reduceMotion,
  artwork: (c) => new URL(artUrl(c.id, c.title), location.href).href,
  onPlaying: (c) => setPlaying(true, c),
  onStop: () => setPlaying(false),
  controls: { play: () => setPaused(false), pause: () => setPaused(true), next: () => next(), prev: () => prev() },
});

function setPlaying(on, c) {
  const root = $("wrapped-container"), np = $("now-playing");
  root.dataset.playing = on ? "true" : "false";
  if (!np) return;
  if (on && c) {
    $("np-title").textContent = `${c.title || "Untitled"} — ${c.artist || "Unknown artist"}`;
    const img = $("np-art");
    img.src = artUrl(c.id, c.title);
    np.hidden = false;
  } else if (!on) np.hidden = true;
}

// ── Slide engine ─────────────────────────────────────────────────────────────
const ALL_SLIDES = [...document.querySelectorAll(".st-slide")];
let slides = ALL_SLIDES.slice();      // active sequence (empty slides removed after data loads)
let current = 0;
let auto = false;                     // auto-advance + soundtrack (after "Drop the needle")
let paused = false;
const NEEDLE_CONTACT = 480;                       // ms after the tap when the stylus touches the record
const NEEDLE_HOLD = reduceMotion ? 380 : 1500;   // ms the cover plays "needle drops" before the first wipe
const tx = createTransitions({ root: $("wrapped-container"), slides: () => ALL_SLIDES, reduceMotion });
let statsData = null, soundtrack = null;
const DURATIONS = { time: 9, genres: 9, artists: 12, spotlight: 10, tracks: 11, albums: 10, clock: 10, streak: 8, discovery: 10 };

const TRACK_NO = ["", "A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "B5"];
function buildDots() {
  const c = $("slide-dots");
  if (!c) return;
  c.innerHTML = "";
  slides.forEach((sl, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "slide-dot";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-label", `Go to ${sl.getAttribute("aria-label") || `slide ${i + 1}`}`);
    b.innerHTML = `<i></i><b>${i === 0 ? "Sleeve" : i === slides.length - 1 ? "Notes" : TRACK_NO[i] || ""}</b>`;
    b.addEventListener("click", (e) => { e.stopPropagation(); goTo(i); });
    c.appendChild(b);
  });
}
function updateDots() {
  const key = slides[current]?.dataset.key;
  document.querySelectorAll("#slide-dots .slide-dot").forEach((d, i) => {
    d.classList.toggle("active", i === current);
    d.classList.toggle("done", i < current);
    d.classList.toggle("static", !DURATIONS[key]);
    if (i === current) { d.setAttribute("aria-selected", "true"); d.setAttribute("aria-current", "true"); d.style.setProperty("--dur", `${DURATIONS[key] || 9}s`); }
    else { d.removeAttribute("aria-current"); d.setAttribute("aria-selected", "false"); }
    // restart the fill animation on the active segment
    const fill = d.firstElementChild;
    if (i === current && fill) { fill.style.animation = "none"; void fill.offsetWidth; fill.style.animation = ""; }
  });
}

function show(i) {
  const sl = slides[i];
  if (!sl) return;
  const from = slides[current], fromBg = $("wrapped-container").dataset.bg;
  for (const s of ALL_SLIDES) s.classList.toggle("is-active", s === sl);
  if (i !== current) tx.run(from, sl, i < current ? -1 : 1, fromBg); // story-transitions.js: sleeve-pull wipe
  document.dispatchEvent(new CustomEvent("nw:slide", { detail: { index: i, dir: i < current ? -1 : 1 } })); // backdrop.js animates its pieces
  current = i;
  $("wrapped-container").dataset.bg = sl.dataset.bg || "0";
  updateDots();
  $("prev-btn").disabled = i === 0;
  $("next-btn").disabled = i === slides.length - 1;
  sl.scrollTop = 0;
  onEnter(sl.dataset.key);
}
function goTo(i) { if (i >= 0 && i < slides.length) show(i); }
const next = () => goTo(Math.min(current + 1, slides.length - 1));
const prev = () => goTo(Math.max(current - 1, 0));

// The active segment's fill animation is the timer: when it ends, advance (pausing pauses it too).
$("slide-dots")?.addEventListener("animationend", (e) => {
  if (!auto || paused || e.animationName !== "st-fill") return;
  if (e.target.parentElement?.classList.contains("active")) next();
});

function setPaused(p) {
  paused = p;
  $("wrapped-container").classList.toggle("is-paused", p);
  const btn = $("pause-btn");
  if (btn) {
    btn.setAttribute("aria-label", p ? "Play" : "Pause");
    $("pause-icon")?.setAttribute("d", p ? "M8 5.5v13l10.5-6.5z" : "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z");
  }
  if (p) deck.pause(); else deck.resume();
}

function startPlayback() {
  auto = true;
  const root = $("wrapped-container");
  root.dataset.auto = "true";
  if (deck.enabled) { deck.unlock(); root.dataset.audio = deck.mode; }
  $("pause-btn").hidden = false;
  $("mute-btn").hidden = !deck.enabled;
  setPaused(false);
  tx.armHold(NEEDLE_HOLD); // cover keeps playing the needle drop, then the first slide wipes in
  next();
}

// Controls
$("start-btn")?.addEventListener("click", (e) => { e.stopPropagation(); startPlayback(); });
$("prev-btn")?.addEventListener("click", (e) => { e.stopPropagation(); prev(); });
$("next-btn")?.addEventListener("click", (e) => { e.stopPropagation(); next(); });
$("restart-btn")?.addEventListener("click", (e) => { e.stopPropagation(); deck.played.clear(); goTo(auto ? 1 : 0); });
$("pause-btn")?.addEventListener("click", (e) => { e.stopPropagation(); setPaused(!paused); });
$("mute-btn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  deck.setMuted(!deck.muted);
  $("mute-btn").setAttribute("aria-pressed", String(deck.muted));
  $("mute-btn").setAttribute("aria-label", deck.muted ? "Unmute" : "Mute");
  $("mute-waves")?.setAttribute("d", deck.muted ? "M16 9.5l5 5M21 9.5l-5 5" : "M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11");
});

document.addEventListener("keydown", (e) => {
  if ($("signin-overlay")?.style.display === "flex") return;
  if (e.target.closest?.("input, textarea")) return;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") next();
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") prev();
  else if ((e.key === " " || e.key === "k") && auto && !e.target.closest?.("button, a")) { e.preventDefault(); setPaused(!paused); }
  else if (e.key === "m" && deck.enabled) $("mute-btn")?.click();
});

// Tap / hold on the stage (only once playing; links and buttons keep their own behaviour).
(() => {
  const root = $("wrapped-container");
  let down = null, holdTimer = 0, held = false;
  root.addEventListener("pointerdown", (e) => {
    if (!auto || e.button !== 0 || e.target.closest("a, button, input, .st-top, .st-foot")) return;
    down = { x: e.clientX, y: e.clientY, t: Date.now() }; held = false;
    holdTimer = setTimeout(() => { held = true; if (!paused) { setPaused(true); down.resumeOnUp = true; } }, 260);
  });
  root.addEventListener("pointermove", (e) => {
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12) { clearTimeout(holdTimer); if (!held) down = null; }
  });
  const end = (e) => {
    clearTimeout(holdTimer);
    if (!down) return;
    const d = down; down = null;
    if (held) { if (d.resumeOnUp) setPaused(false); return; }
    if (e.type !== "pointerup") return;
    if (tx.holding()) { tx.skip(); return; } // a second tap skips the needle drop
    if (e.clientX < root.clientWidth * 0.3) prev(); else next();
  };
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
})();

// Tab hidden / screen locked: pause the story clock and the music, and pick both up again on return.
let hiddenPause = false;
document.addEventListener("visibilitychange", () => {
  if (document.hidden && auto && !paused) { hiddenPause = true; setPaused(true); }
  else if (!document.hidden && hiddenPause) { hiddenPause = false; if (paused) setPaused(false); }
});
window.addEventListener("pagehide", () => deck.stop());


// Share card: the liner notes as a PNG (story 1080x1920 or square 1080x1080), made in the browser.
async function saveCard(format, btn) {
  if (!statsData || !user) return;
  const status = $("share-status"), label = btn.dataset.label || btn.textContent;
  btn.dataset.label = label; btn.disabled = true; btn.textContent = "Making image…";
  let msg = "";
  try {
    const a = statsData.topAlbums?.[0], t = statsData.topTracks?.[0], art = statsData.topArtists?.[0];
    const sample = (a && soundtrack?.byAlbum?.[a.name]?.[0]?.id) || t?.trackId || null;
    const coverUrls = [];
    if (deck.enabled && sample) coverUrls.push(`/api/cover/${enc(sample)}?kind=album`);
    if (a) coverUrls.push(artUrl(a.albumId || sample || a.name, a.name));
    else if (t) coverUrls.push(artUrl(t.trackId || t.title, t.title));
    else if (art) coverUrls.push(artUrl(art.name, art.name));
    const { blob } = await renderCardBlob(statsData, { user, format, coverUrls });
    const how = await shareOrDownload(blob, cardFilename(user, statsData.period || "all", format), { preferShare: matchMedia("(pointer: coarse)").matches });
    msg = how === "downloaded" ? "Image saved." : how === "shared" ? "Image shared." : "";
    btn.textContent = how === "downloaded" ? "✓ Saved" : label;
  } catch (e) {
    console.error("[wrapped] share card:", e);
    msg = "Couldn't make the image."; btn.textContent = label;
  }
  if (status) status.textContent = msg;
  btn.disabled = false;
  setTimeout(() => { btn.textContent = label; if (status) status.textContent = ""; }, 2500);
}
$("card-btn")?.addEventListener("click", (e) => { e.stopPropagation(); saveCard("story", $("card-btn")); });
$("card-square-btn")?.addEventListener("click", (e) => { e.stopPropagation(); saveCard("square", $("card-square-btn")); });

// Share: copy the page URL
$("share-btn")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  const btn = $("share-btn"), status = $("share-status");
  const url = user ? `${location.origin}/wrapped/${enc(user)}` : location.href;
  let ok = false;
  try {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) { await navigator.share({ title: document.title, url }); ok = true; }
    else { await navigator.clipboard.writeText(url); ok = true; }
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = url; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); ta.remove();
    } catch { ok = false; }
  }
  if (status) status.textContent = ok ? "Link copied!" : "Couldn't copy — copy the address bar URL.";
  if (btn) {
    const label = btn.dataset.label || btn.textContent;
    btn.dataset.label = label;
    btn.textContent = ok ? "✓ Copied" : label;
    setTimeout(() => { btn.textContent = label; if (status) status.textContent = ""; }, 2500);
  }
});

// ── Per-slide entrance: count-ups + soundtrack cue ──────────────────────────
function countUp(el, to, fmt, ms = 1500, delay = 250) {
  if (!el) return;
  clearInterval(el._cu); clearTimeout(el._cuT);
  if (reduceMotion || !(to > 0)) { el.innerHTML = fmt(to); return; }
  el.innerHTML = fmt(0);
  tx.whenRevealed(() => { el._cuT = setTimeout(() => {
    const t0 = performance.now();
    el._cu = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      const eased = 1 - Math.pow(1 - k, 3);
      el.innerHTML = fmt(Math.round(to * eased));
      if (k >= 1) clearInterval(el._cu);
    }, 33);
  }, delay + (reduceMotion ? 0 : LEAD)); });
}

const top = (arr, i = 0) => (Array.isArray(arr) ? arr[i] : null);
function cueFor(key) {
  const d = statsData, st = soundtrack;
  if (!d || !st) return { cands: [] };
  const trackCands = (i) => { const t = top(d.topTracks, i); return t?.trackId ? (st.tracks?.[t.trackId] || [{ id: t.trackId, title: t.title, artist: t.artist }]) : []; };
  const artistCands = (name) => (name && st.byArtist?.[name]) || [];
  switch (key) {
    case "time": return { cands: [...trackCands(1), ...trackCands(2), ...trackCands(0)] };
    case "genres": return { cands: (top(d.topGenres)?.name && st.byGenre?.[top(d.topGenres).name.toLowerCase()]) || trackCands(2) };
    case "artists": return { cands: artistCands(top(d.topArtists)?.name) };
    case "spotlight": return { cands: artistCands(top(d.topArtists)?.name), allowRepeat: true };
    case "tracks": return { cands: [...trackCands(0), ...trackCands(1)], allowRepeat: true };
    case "albums": return { cands: (top(d.topAlbums)?.name && st.byAlbum?.[top(d.topAlbums).name]) || [] };
    case "clock": return { cands: [...trackCands(3), ...trackCands(4), ...trackCands(5)] };
    case "streak": return { cands: [...trackCands(4), ...trackCands(5), ...trackCands(6)] };
    case "discovery": return { cands: (d.newArtists || []).slice(0, 6).flatMap((a) => artistCands(a.name)) };
    case "outro": return { cands: trackCands(0), allowRepeat: true };
    default: return { cands: [] };
  }
}

function onEnter(key) {
  const d = statsData;
  if (d) {
    if (key === "time") {
      const mins = Math.round((d.totalListeningMs || 0) / 60000);
      countUp($("stat-total-time"), mins, (n) => `${n.toLocaleString()}<span class="st-unit">min</span>`, 1700);
      if (!(mins > 0)) $("stat-total-time").textContent = "0 min";
    }
    if (key === "streak") {
      const s = d.longestStreakDays || 0;
      countUp($("stat-streak"), s, (n) => `${n.toLocaleString()}<span class="st-unit">${n === 1 ? "day" : "days"}</span>`, 1100);
    }
  }
  if (auto && deck.enabled) {
    const { cands, allowRepeat } = cueFor(key);
    const doCue = () => deck.cue(cands, { allowRepeat });
    // First cue of "Drop the needle": start the fade-in when the stylus touches (~44% of the 1.15 s arm swing).
    if (tx.holding() && !reduceMotion) { deck.preload(cands, { allowRepeat }); setTimeout(() => { if (slides[current]?.dataset.key === key) doCue(); }, NEEDLE_CONTACT); }
    else doCue();
    // Warm the next slide's track now so that cue is instant (no network / transcode-start gap).
    const nk = slides[current + 1]?.dataset.key;
    if (nk) { const n = cueFor(nk); deck.preload(n.cands, { allowRepeat: n.allowRepeat }); }
  }
}

// B3: the year grid (new files story-calendar.js/.css; same data as the dashboard calendar). Best effort: slide keeps its number without it.
function drawStreakCalendar(data, period, streak) {
  if (!document.getElementById("story-calendar-css")) {
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "/story-calendar.css"; l.id = "story-calendar-css"; document.head.appendChild(l);
  }
  const t = new Date(), today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  const fetchJson = async (u) => { const r = await fetch(u, { credentials: "same-origin" }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
  renderStreakCalendar($("sc"), { user, period: data.period || "all-time", today, allTimeStreak: streak, fetchJson }).catch(() => {});
}

// ── Render ───────────────────────────────────────────────────────────────────
const MONTHS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];
const hourLabel = (h) => new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(new Date(2000, 0, 1, h));

function rows(listId, items, { name, sub, href, art, round = false, hero = null, stagger = true } = {}) {
  const el = $(listId);
  if (!el) return;
  if (!items || items.length === 0) {
    el.innerHTML = `<li class="st-row is-empty">Nothing here yet. No plays in this period.</li>`;
    return;
  }
  el.innerHTML = items.slice(0, 5).map((it, i) => {
    const nm = name(it) || "—", sb = sub ? sub(it) : "", plays = it.plays || 0, h = href ? href(it) : null;
    const img = art ? `<img class="st-art${round ? " round" : ""}" src="${esc(art(it))}" alt="" loading="lazy" decoding="async" />` : "";
    const wrap = (inner) => h ? `<a class="slide-row-link" href="${esc(h)}">${inner}${CHEVRON}</a>` : `<div class="slide-row-link">${inner}</div>`;
    if (hero && i === 0) {
      return `<li class="st-row st-hero" data-in style="--i:${i}">${wrap(`${img}<span><span class="st-hero-k">${esc(hero)}</span><span class="st-hero-name">${esc(nm)}</span><span class="st-hero-sub">${esc(sb ? `${sb} · ` : "")}${plural(plays, "play")}</span></span>`)}</li>`;
    }
    return `<li class="st-row" data-in style="--i:${i}${stagger ? `;--d:${280 + i * 140}` : ""}">${wrap(`<span class="st-rank">${i + 1}</span>${img}<span class="st-name">${esc(nm)}${sb ? `<span class="st-sub">${esc(sb)}</span>` : ""}</span><span class="st-plays">${plural(plays, "play")}</span>`)}</li>`;
  }).join("");
}

function renderClock(hist) {
  const el = $("hour-histogram");
  if (!el) return;
  const h = Array.isArray(hist) && hist.length === 24 ? hist : new Array(24).fill(0);
  const max = Math.max(...h), peak = max > 0 ? h.indexOf(max) : -1;
  const C = 150, r0 = 58, r1 = 136;
  let svg = `<svg viewBox="0 0 300 300" aria-hidden="true"><circle class="st-face" cx="${C}" cy="${C}" r="${r0 - 8}"/><circle class="st-face" cx="${C}" cy="${C}" r="${r1 + 4}"/>`;
  h.forEach((v, i) => {
    const a = ((i + 0.5) / 24) * Math.PI * 2 - Math.PI / 2;
    const len = max > 0 ? Math.max(2, (v / max) * (r1 - r0)) : 2;
    const x1 = C + Math.cos(a) * r0, y1 = C + Math.sin(a) * r0, x2 = C + Math.cos(a) * (r0 + len), y2 = C + Math.sin(a) * (r0 + len);
    svg += `<line class="hour-bar${i === peak ? " peak" : ""}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" style="--i:${i};--len:${len.toFixed(1)}"/>`;
  });
  for (const [hr, lbl] of [[0, "MIDNIGHT"], [6, "6 AM"], [12, "NOON"], [18, "6 PM"]]) {
    const a = (hr / 24) * Math.PI * 2 - Math.PI / 2, rr = r1 + 20;
    svg += `<text x="${(C + Math.cos(a) * rr).toFixed(1)}" y="${(C + Math.sin(a) * rr + 4).toFixed(1)}" text-anchor="middle">${lbl}</text>`;
  }
  if (peak >= 0) svg += `<text class="st-clock-big" x="${C}" y="${C + 10}" text-anchor="middle">${esc(hourLabel(peak))}</text>`;
  el.innerHTML = svg + "</svg>";
}

function personality(d) {
  const hourHist = d.hourHistogram || new Array(24).fill(0);
  if (!hourHist.some((n) => n > 0)) {
    return ["The Quiet Type", "No plays yet, so no personality yet. Press play on something and your listening habits will show up here."];
  }
  const peakHour = hourHist.indexOf(Math.max(...hourHist));
  const wk = d.weekdayHistogram || new Array(7).fill(0);
  const peakDay = wk.indexOf(Math.max(...wk));
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  let label, body;
  if (peakHour < 6) { label = "The Night Owl"; body = `You listen most around ${hourLabel(peakHour)}. The quiet hours are when the music speaks loudest.`; }
  else if (peakHour < 12) { label = "The Morning Listener"; body = `Your peak is around ${hourLabel(peakHour)}. You start the day with music and it sets the tone for the rest.`; }
  else if (peakHour < 18) { label = "The Afternoon Devotee"; body = `Music carries you through the afternoon, peaking around ${hourLabel(peakHour)}, when focus matters and sound helps.`; }
  else { label = "The Evening Immerser"; body = `You unwind with music. Your peak is around ${hourLabel(peakHour)}: the end of the day belongs to sound.`; }
  if (peakDay >= 0 && wk[peakDay] > 0) body += ` ${days[peakDay]}s are your busiest day.`;
  return [label, body];
}

function renderAll(data) {
  statsData = data;
  const period = data.period && data.period !== "all-time" ? data.period : String(new Date().getFullYear());
  const lp = data.period || "all";
  const link = (type, id) => `/${detailHref(type, id, lp)}`;
  const tTop = data.topTracks || [], aTop = data.topArtists || [], alTop = data.topAlbums || [], gTop = data.topGenres || [];
  const albumArtId = (it) => it.albumId || soundtrack?.byAlbum?.[it.name]?.[0]?.id || it.name;
  const plays = data.totalPlays || 0, ms = data.totalListeningMs || 0;

  // Cover
  $("cover-year").textContent = period;
  const coverAlbum = alTop[0], coverTrack = tTop[0];
  const albumSample = (it) => soundtrack?.byAlbum?.[it?.name]?.[0]?.id || null;
  const sleeveSrc = coverAlbum ? artUrl(albumArtId(coverAlbum), coverAlbum.name) : coverTrack ? artUrl(coverTrack.trackId, coverTrack.title) : null;
  if (sleeveSrc) {
    heroImg($("cover-sleeve"), coverAlbum ? albumSample(coverAlbum) : coverTrack?.trackId, "album", sleeveSrc);
    heroImg($("cover-label"), coverTrack?.trackId || albumSample(coverAlbum), "album", coverTrack ? artUrl(coverTrack.trackId, coverTrack.title) : sleeveSrc);
  }
  $("cover-lede").textContent = plays > 0
    ? `${plural(plays, "play")} in ${period}. Eleven tracks, one record, all from what you actually played.`
    : "Nothing played yet. Press play somewhere and come back.";

  // A1 time
  const mins = Math.round(ms / 60000);
  $("stat-total-time").textContent = mins > 0 ? `${mins.toLocaleString()} min` : "0 min";
  const days = mins / 1440;
  $("stat-total-sub").innerHTML = plays > 0
    ? `That's <strong>${days >= 1 ? `${days.toFixed(1)} days` : `${(mins / 60).toFixed(1)} hours`}</strong> of sound across <strong>${plural(plays, "play")}</strong>.`
    : "0 plays so far. Press play and come back.";
  const mbm = Array.isArray(data.minutesByMonth) && data.minutesByMonth.some((v) => v > 0) && /^\d{4}$/.test(period) ? data.minutesByMonth : null;
  const monthsEl = $("st-months");
  if (mbm) {
    const mx = Math.max(...mbm), pk = mbm.indexOf(mx);
    monthsEl.innerHTML = mbm.map((v, i) => `<div class="st-month${i === pk ? " peak" : ""}" title="${Math.round(v)} min"><i style="--h:${Math.max(v > 0 ? 3 : 0, Math.round((v / mx) * 100))}%;--i:${i}"></i><span>${MONTHS[i]}</span></div>`).join("");
    monthsEl.hidden = false;
  } else monthsEl.hidden = true;

  // A2 genres
  const gTotal = gTop.reduce((s, g) => s + (g.plays || 0), 0);
  $("list-top-genres").innerHTML = gTop.slice(0, 5).map((g, i) => {
    const share = gTotal ? Math.round((g.plays / gTotal) * 100) : 0;
    const fs = `clamp(${(2.6 - i * 0.35).toFixed(2)}rem, ${(8 - i * 1.15).toFixed(2)}vw, ${(6.5 - i * 0.95).toFixed(2)}rem)`;
    return `<li class="st-genre" data-in="left" style="--d:${200 + i * 170};--fs:${fs}"><b>${esc(g.name)}</b><span>${share}%</span></li>`;
  }).join("");
  const cov = data.genreCoverage;
  $("st-genre-note").textContent = cov && cov.of ? `Share of the ${plural(cov.plays, "play")} that carry a genre tag.` : "Share among plays with a genre tag.";

  // A3 artists (countdown)
  rows("list-top-artists", aTop, { name: (it) => it.name, href: (it) => link("artist", it.name), art: (it) => artUrl(it.name, it.name), round: true, hero: "Your #1 artist", stagger: false });

  // A4 spotlight
  const a1 = aTop[0];
  if (a1) {
    $("spot-name").textContent = a1.name;
    heroImg($("spot-art"), soundtrack?.byArtist?.[a1.name]?.[0]?.id, "artist", artUrl(a1.name, a1.name));
    const share = plays ? Math.round((a1.plays / plays) * 100) : 0;
    const song = soundtrack?.byArtist?.[a1.name]?.[0] || tTop.find((t) => t.artist === a1.name);
    $("spot-lede").innerHTML = song ? `The one you kept coming back to: <strong>${esc(song.title)}</strong>.` : "Nobody else came close.";
    $("spot-facts").innerHTML = `<div class="st-fact"><b>${a1.plays.toLocaleString()}</b><span>plays</span></div>` +
      (share ? `<div class="st-fact"><b>${share}%</b><span>of everything</span></div>` : "") +
      (aTop[1] ? `<div class="st-fact"><b>${(a1.plays - aTop[1].plays).toLocaleString()}</b><span>ahead of #2</span></div>` : "");
  }

  // A5 tracks
  rows("list-top-tracks", tTop, { name: (it) => it.title, sub: (it) => it.artist, href: (it) => it.trackId ? link("track", it.trackId) : null, art: (it) => artUrl(it.trackId || it.title, it.title), hero: "Your #1 song" });

  // B1 albums
  if (alTop[0]) {
    const src = artUrl(albumArtId(alTop[0]), alTop[0].name);
    heroImg($("album-sleeve"), albumSample(alTop[0]), "album", src);
    heroImg($("album-label"), albumSample(alTop[0]), "album", src);
  }
  rows("list-top-albums", alTop, { name: (it) => it.name, sub: (it) => it.artist, href: (it) => link("album", it.albumId || it.name), art: (it) => artUrl(albumArtId(it), it.name) });

  // B2 clock
  renderClock(data.hourHistogram);
  const hh = data.hourHistogram || [];
  const hmax = hh.length ? Math.max(...hh) : 0;
  if (hmax > 0) {
    const pk = hh.indexOf(hmax);
    const night = hh.slice(0, 6).reduce((a, b) => a + b, 0), all = hh.reduce((a, b) => a + b, 0);
    $("peak-hour-title").textContent = `Peak hour: ${hourLabel(pk)}`;
    $("peak-hour-label").textContent = `${plural(hmax, "play")} started in that hour.` + (all && night / all > 0.15 ? ` And ${Math.round((night / all) * 100)}% of your listening happened after midnight.` : "");
  } else {
    $("peak-hour-title").textContent = "No pattern yet";
    $("peak-hour-label").textContent = "No plays recorded yet. Your listening hours will chart here.";
  }

  // B3 streak
  const streak = data.longestStreakDays || 0;
  $("stat-streak").textContent = `${streak} day${streak !== 1 ? "s" : ""}`;
  $("stat-streak-sub").textContent = streak > 0 ? "in a row with at least one play." : "Start listening to build a streak.";
  drawStreakCalendar(data, period, streak);

  // B4 discovery
  const na = data.newArtists || [];
  $("new-artists-title").textContent = na.length ? `${plural(na.length, "new artist")}` : "No new artists";
  $("new-artists-body").textContent = na.length ? na.slice(0, 8).map((a) => a.name).join(", ") + (na.length > 8 ? ` and ${na.length - 8} more.` : ".") : "No new artists discovered this period.";
  const fp = data.firstPlayOfPeriod;
  $("first-play-body").innerHTML = fp ? `It started with <strong>${esc(fp.title)}</strong> by ${esc(fp.artist)}, on ${esc(fmtDate(fp.playedAt))}.` : "No plays recorded for this period.";
  $("st-new").innerHTML = na.slice(0, 12).map((a, i) => `<li data-in style="--d:${450 + i * 90}">${esc(a.name)}${a.firstPlayAt ? `<span>${esc(fmtDate(a.firstPlayAt))}</span>` : ""}</li>`).join("");

  // Outro
  const [pl, pb] = personality(data);
  $("personality-label").textContent = pl;
  $("personality-body").textContent = pb;
  $("liner-sub").textContent = `${user || ""} · ${period}`;
  const facts = [
    ["Minutes", mins.toLocaleString()],
    ["Top artist", a1?.name],
    ["Top song", tTop[0] ? `${tTop[0].title}` : null],
    ["Top album", alTop[0]?.name],
    ["Top genre", gTop[0]?.name],
    ["Peak hour", hmax > 0 ? hourLabel(hh.indexOf(hmax)) : null],
    ["Longest streak", streak ? plural(streak, "day") : null],
    ["New artists", na.length ? na.length.toLocaleString() : null],
  ].filter(([, v]) => v);
  $("liner-facts").innerHTML = facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("");

  // Drop slides that would be empty (genres without tags, discovery without new artists).
  slides = ALL_SLIDES.filter((s) => {
    if (s.dataset.key === "genres") return gTop.length > 0;
    if (s.dataset.key === "spotlight") return !!a1;
    if (s.dataset.key === "discovery") return na.length > 0 || !!fp;
    return true;
  });
  buildDots();
  show(Math.min(current, slides.length - 1));
}

function setSoundNote(st) {
  const note = $("st-sound-note"), label = $("start-label");
  deck.enabled = !!st?.enabled;
  if (deck.enabled) { note.hidden = true; label.textContent = "Drop the needle"; return; }
  label.textContent = "Start";
  note.hidden = false;
  note.textContent = st?.reason === "disabled" ? "The soundtrack is turned off on this server." : "Sign out and back in to hear a soundtrack from your library.";
}

function showNoData() {
  $("cover-title").textContent = "No Wrapped data yet";
  $("cover-year").textContent = "";
  $("cover-lede").textContent = "Play some tracks and wait for the plugin to push a WrappedReport.";
}

// ── Load data ────────────────────────────────────────────────────────────────
async function loadWrapped() {
  if (!user) return;
  try {
    const res = await fetch("/api/snapshots");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const keys = await res.json();
    const wrappedKeys = keys.filter(k => k.user === user && k.kind === "wrapped").sort((a, b) => b.period.localeCompare(a.period));
    const authLost = (r) => {
      if (r.status !== 401 && r.status !== 403) return false;
      showSignInOverlay({ loginRequired: true, prefill: user, message: "Your session has ended. Please sign in again." });
      return true;
    };
    let data;
    if (wrappedKeys.length === 0) {
      const allRes = await fetch(`/api/summary/${enc(user)}/all`, { credentials: "same-origin" });
      if (authLost(allRes)) return;
      if (!allRes.ok) throw new Error(`HTTP ${allRes.status}`);
      const all = await allRes.json();
      if (!(all.recordCount > 0) || !all.lastRecordAt) { showNoData(); return; }
      const year = String(new Date(all.lastRecordAt * 1000).getFullYear());
      const yearRes = await fetch(`/api/summary/${enc(user)}/${year}`, { credentials: "same-origin" });
      if (authLost(yearRes)) return;
      if (!yearRes.ok) throw new Error(`HTTP ${yearRes.status}`);
      data = await yearRes.json();
    } else {
      const period = wrappedKeys[0].period;
      const statsRes = await fetch(`/api/stats/${enc(user)}/${enc(period)}`, { credentials: "same-origin" });
      if (authLost(statsRes)) return;
      if (!statsRes.ok) throw new Error(`HTTP ${statsRes.status}`);
      const statsMap = await statsRes.json();
      data = statsMap["wrapped"] || Object.values(statsMap)[0];
    }
    if (!data) throw new Error("No wrapped data found");
    // Soundtrack (best effort: the story works without it).
    try {
      const p = data.period && data.period !== "all-time" ? data.period : "all";
      const sr = await fetch(`/api/soundtrack/${enc(user)}/${enc(p)}`, { credentials: "same-origin" });
      soundtrack = sr.ok ? await sr.json() : null;
    } catch { soundtrack = null; }
    setSoundNote(soundtrack);
    renderAll(data);
    // Fetch the first track's bytes now so the tap only has to decode (fetch is the slow part).
    if (deck.enabled && slides[1]) deck.prefetch(cueFor(slides[1].dataset.key).cands);
  } catch (e) {
    console.error("[wrapped] load error:", e);
    $("cover-title").textContent = "Could not load Wrapped data";
    $("cover-lede").textContent = e.message;
  }
}

// ── Init ─────────────────────────────────────────────────────────────────────
async function init() {
  buildDots();
  show(0);
  const session = await getSession();
  if (!session.loginRequired) {
    user = pathUser || preferredUser() || null;
    if (user) { $("cover-user").textContent = user; loadWrapped(); }
    else showSignInOverlay({ loginRequired: false });
    return;
  }
  if (session.user && (!pathUser || pathUser === session.user)) {
    user = session.user;
    if (!pathUser) history.replaceState(null, "", `/wrapped/${enc(user)}`);
    $("cover-user").textContent = user;
    loadWrapped();
    return;
  }
  showSignInOverlay({
    loginRequired: true,
    prefill: pathUser || "",
    message: session.user && pathUser ? `You're signed in as ${session.user}. Sign in as ${pathUser} to see their Wrapped.` : "",
  });
}
init();
