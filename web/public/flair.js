// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * flair.js — the Wrapped story's flair on the dashboard and detail views, as a layer over app.js / extras.js /
 * detail.js (it never changes their data or logic; it watches what they render):
 *
 *   - Hero poster: the record sleeve shows your #1 album (600 px via /api/cover when the soundtrack is on, else
 *     the public thumbnail), "Play your Wrapped" and "Hear your #1 song".
 *   - Play buttons over the thumbnails of the top artists / albums / tracks, on the artist-of-the-period panel and
 *     on detail headers: ~40 s previews from your own library (/api/preview, same as the story) in a docked player.
 *   - Scroll reveal (staggered) and charts that grow in, via IntersectionObserver; off under reduced motion.
 *
 * Previews need a signed-in session that carries the Subsonic token (see SECURITY.md §L); /api/soundtrack says
 * whether it does ({enabled}). Without it the page is unchanged apart from the motion.
 */
import { getSession } from "/auth.js";

const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const thumb = (id, label = "") => `/api/artwork/${enc(id)}?v=2&name=${enc(String(label).slice(0, 8))}`;
const PLAY_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>`;
const EQ = `<span class="fx-eq" aria-hidden="true"><i></i><i></i><i></i></span>`;

// ── Scroll reveal + growing charts ───────────────────────────────────────────
const REVEAL = "#server-totals > .card, #user-grid > .card, #highlights > *, #stats-grid > .card, #top-section > .card, #histograms > .card, #timeline-card, #new-artists-card, .sort-bar, .dv-head, .dv-stats, .dv-section, .dv-grid > *";
const BARS = ".hour-bar, .weekday-bar-fill, .chart-bar, .timeline-bar-fill, .dv-bar";
function indexBars(root) {
  const groups = new Map();
  for (const b of root.querySelectorAll(BARS)) {
    const p = b.closest("#hour-histogram, #weekday-histogram, #timeline, .x-row, .list-row, .dv-bars") || root;
    const n = groups.get(p) || 0;
    groups.set(p, n + 1);
    b.style.setProperty("--fx-i", String(p.matches?.(".x-row, .list-row") ? [...p.parentElement.children].indexOf(p) : n));
  }
}
let io = null;
if (!reduce && "IntersectionObserver" in window) {
  document.documentElement.classList.add("fx-ready");
  io = new IntersectionObserver((entries) => {
    let k = 0;
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target;
      el.style.setProperty("--fx-d", `${Math.min(k++, 6) * 70}ms`);
      indexBars(el);
      el.classList.add("fx-in");
      io.unobserve(el);
    }
  }, { rootMargin: "0px 0px -6% 0px", threshold: 0.06 });
}
function watchReveal(root = document) {
  if (!io) return;
  const els = root.matches?.(REVEAL) ? [root] : [];
  els.push(...root.querySelectorAll?.(REVEAL) || []);
  for (const el of els) {
    if (el.classList.contains("fx-r")) continue;
    el.classList.add("fx-r");
    io.observe(el);
  }
}

// ── Preview dock ─────────────────────────────────────────────────────────────
const dock = {
  audio: $("fx-audio"), token: 0, key: null, bad: new Set(),
  play(cands, key, label) {
    const list = (cands || []).filter((c) => c?.id && !this.bad.has(c.id));
    if (!list.length || !this.audio) return;
    if (this.key === key && !this.audio.paused) { this.stop(); return; } // second click on the same button stops
    this.key = key;
    const token = ++this.token;
    const tryOne = (i) => {
      if (token !== this.token) return;
      const c = list[i];
      if (!c) { this.stop(); return; }
      const a = this.audio;
      a.onerror = () => { this.bad.add(c.id); tryOne(i + 1); };
      a.src = `/api/preview/${enc(c.id)}`;
      a.volume = 1;
      a.play().then(() => {
        if (token !== this.token) return;
        $("fx-dock-title").textContent = `${c.title || label || "Untitled"}${c.artist ? ` — ${c.artist}` : ""}`;
        $("fx-dock-art").src = thumb(c.id, c.title);
        this.show(true);
      }).catch((err) => { if (err?.name !== "AbortError" && err?.name !== "NotAllowedError") { this.bad.add(c.id); tryOne(i + 1); } });
    };
    tryOne(0);
    markPlaying();
  },
  stop() {
    this.token++; this.key = null;
    const a = this.audio;
    if (a) { a.pause(); a.removeAttribute("src"); a.load(); }
    this.show(false);
    markPlaying();
  },
  show(on) {
    const d = $("fx-dock");
    if (!d) return;
    d.hidden = !on;
    document.body.classList.toggle("fx-dock-open", on);
    syncPlaying();
  },
};
function syncPlaying() {
  const a = dock.audio, on = !!a && !a.paused && !!a.getAttribute("src");
  document.documentElement.classList.toggle("fx-playing", on);
  $("fx-dock-toggle")?.setAttribute("aria-label", on ? "Pause" : "Play");
  $("fx-dock-icon")?.setAttribute("d", on ? "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" : "M8 5.5v13l10.5-6.5z");
}
function markPlaying() {
  for (const b of document.querySelectorAll(".fx-play, [data-fx-key]")) {
    const on = !!dock.key && b.dataset.fxKey === dock.key;
    b.classList.toggle("is-playing", on);
    if (b.hasAttribute("aria-pressed")) b.setAttribute("aria-pressed", String(on));
  }
}
if (dock.audio) {
  for (const ev of ["play", "pause", "ended"]) dock.audio.addEventListener(ev, syncPlaying);
  dock.audio.addEventListener("ended", () => dock.stop());
  dock.audio.addEventListener("timeupdate", () => {
    const a = dock.audio, d = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 45;
    $("fx-dock-progress")?.style.setProperty("--p", String(Math.min(1, a.currentTime / d)));
  });
}
$("fx-dock-toggle")?.addEventListener("click", () => { const a = dock.audio; if (!a?.getAttribute("src")) return; if (a.paused) a.play().catch(() => {}); else a.pause(); });
$("fx-dock-close")?.addEventListener("click", () => dock.stop());
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("fx-dock")?.hidden) dock.stop(); });
document.addEventListener("visibilitychange", () => { if (document.hidden && dock.audio && !dock.audio.paused) dock.audio.pause(); });

// ── Soundtrack (candidate tracks) per period ─────────────────────────────────
let me = null, previews = false;
const tracks = new Map(); // period → soundtrack json (enabled only)
async function soundtrackFor(period) {
  if (!me) return null;
  const p = period && period !== "all-time" ? period : "all";
  if (tracks.has(p)) return tracks.get(p);
  const pr = fetch(`/api/soundtrack/${enc(me)}/${enc(p)}`, { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null)).then((j) => (j?.enabled ? j : null)).catch(() => null);
  tracks.set(p, pr);
  return pr;
}
const currentPeriod = () => document.querySelector("#filter-bar .filter-btn.active")?.dataset.period || "all";
/** Candidates for a kind/name from the period's soundtrack, then all-time as a fallback. */
async function candidates(kind, key, name) {
  const sts = [await soundtrackFor(currentPeriod()), await soundtrackFor("all")].filter(Boolean);
  const out = [], seen = new Set();
  const push = (arr) => { for (const c of arr || []) if (c?.id && !seen.has(c.id)) { seen.add(c.id); out.push(c); } };
  if (kind === "track") push([{ id: key, title: name }]);
  for (const st of sts) {
    if (kind === "track") push(st.tracks?.[key]);
    if (kind === "artist") push(st.byArtist?.[key]);
    if (kind === "album") push(st.byAlbum?.[name]);
    if (kind === "genre") push(st.byGenre?.[key.toLowerCase()]);
  }
  return out;
}
function parseHref(href) {
  const m = /#\/(artist|album|track|genre)\/([^?]+)/.exec(href || "");
  if (!m) return null;
  try { return { kind: m[1], key: decodeURIComponent(m[2]) }; } catch { return null; }
}

// ── Play buttons over list thumbnails ────────────────────────────────────────
const LISTS = ["top-artists-list", "top-albums-list", "top-tracks-list"];
async function decorateList(list) {
  if (!previews || !list) return;
  const rows = [...list.querySelectorAll("a.x-row")];
  let layer = list.querySelector(":scope > .fx-plays");
  if (!rows.length) { layer?.remove(); return; }
  if (!layer) { layer = document.createElement("div"); layer.className = "fx-plays"; list.appendChild(layer); list.classList.add("fx-has-plays"); }
  const sig = rows.map((r) => r.getAttribute("href")).join("|");
  if (layer.dataset.sig !== sig) {
    layer.dataset.sig = sig;
    layer.innerHTML = "";
    for (const row of rows) {
      const ref = parseHref(row.getAttribute("href"));
      const img = row.querySelector("img.x-art, img.x-art-sm, img.x-art-hero");
      if (!ref || !img) continue;
      const name = row.querySelector(".x-name-text, .x-hero-name")?.textContent?.trim() || ref.key;
      const cands = await candidates(ref.kind, ref.key, name);
      if (layer.dataset.sig !== sig) return; // re-rendered meanwhile
      if (!cands.length) continue;
      const key = `${ref.kind}:${ref.key}`;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "fx-play" + (img.classList.contains("x-art-hero") || ref.kind === "artist" && getComputedStyle(img).borderRadius.startsWith("50") ? " is-round" : "");
      b.dataset.fxKey = key;
      b.setAttribute("aria-label", `Play a preview: ${name}`);
      b.setAttribute("aria-pressed", "false");
      b.innerHTML = PLAY_SVG + EQ;
      b._img = img; b._row = row;
      b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); dock.play(cands, key, name); });
      row.addEventListener("mouseenter", () => b.classList.add("is-hot"));
      row.addEventListener("mouseleave", () => b.classList.remove("is-hot"));
      b.addEventListener("mouseenter", () => b.classList.add("is-hot"));
      b.addEventListener("mouseleave", () => b.classList.remove("is-hot"));
      layer.appendChild(b);
    }
    markPlaying();
  }
  placeButtons(list);
}
function placeButtons(list) {
  const layer = list.querySelector(":scope > .fx-plays");
  if (!layer) return;
  const box = list.getBoundingClientRect();
  for (const b of layer.children) {
    const r = b._img?.getBoundingClientRect();
    if (!r || !r.width) { b.style.display = "none"; continue; }
    b.style.display = "";
    Object.assign(b.style, { left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  }
}
const ro = "ResizeObserver" in window ? new ResizeObserver((es) => { for (const e of es) placeButtons(e.target); }) : null;

// ── Artist of the period panel ───────────────────────────────────────────────
async function decorateArtistCard() {
  const card = document.querySelector("#highlights .x-artist");
  if (!card || card.dataset.fx === "1") return;
  card.dataset.fx = "1";
  const name = card.querySelector(".x-artist-name")?.textContent?.trim();
  if (!name || !previews) return;
  const cands = await candidates("artist", name, name);
  if (!cands.length || !card.isConnected) return;
  const img = card.querySelector("img.x-art-lg");
  if (img) upgrade(img, cands[0].id, "artist");
  const wrap = document.createElement("div");
  wrap.className = "fx-artist-play";
  const key = `artist:${name}`;
  wrap.innerHTML = `<button class="fx-btn" type="button" data-fx-key="${key.replace(/"/g, "&quot;")}">${PLAY_SVG}<span></span></button>`;
  wrap.querySelector("span").textContent = `Play ${name}`;
  wrap.querySelector("button").addEventListener("click", () => dock.play(cands, key, name));
  (card.querySelector(".x-artist-main") || card).appendChild(wrap);
  markPlaying();
}
/** Swap a thumbnail for the 600 px cover (session proxy), keeping the thumbnail if that fails. */
function upgrade(img, trackId, kind) {
  if (!img || !trackId || img.dataset.fxHi) return;
  img.dataset.fxHi = "1";
  const hi = new Image();
  hi.onload = () => { img.src = hi.src; img.classList.add("fx-hi"); };
  hi.src = `/api/cover/${enc(trackId)}?kind=${kind}`;
}

// ── Detail views ─────────────────────────────────────────────────────────────
async function decorateDetail() {
  const head = document.querySelector(".dv-head:not(.fx-dv-head)");
  const title = head?.querySelector("h1.dv-title");
  if (!head || !title) return;
  const ref = parseHref(location.hash);
  if (!ref) return;
  head.classList.add("fx-dv-head");
  if (!previews) return;
  const name = title.textContent.trim();
  let cands = await candidates(ref.kind, ref.key, name);
  if (ref.kind === "genre") { // the genre's own top songs for the viewed period first, then the soundtrack's picks
    const seen = new Set(), own = [];
    for (const it of document.querySelectorAll(".dv-item[data-fx-track]")) {
      const id = it.dataset.fxTrack;
      if (!seen.has(id) && own.length < 8) { seen.add(id); own.push({ id, title: it.dataset.fxTitle, artist: it.dataset.fxArtist }); }
    }
    cands = [...own, ...cands.filter((c) => !seen.has(c.id))];
  }
  if (!cands.length || !head.isConnected) return;
  if (ref.kind !== "genre") upgrade(head.querySelector("img.dv-art-lg"), cands[0].id, ref.kind === "artist" ? "artist" : "album");
  const key = `${ref.kind}:${ref.key}`;
  const wrap = document.createElement("div");
  wrap.className = "fx-dv-play";
  wrap.innerHTML = `<button class="fx-btn" type="button" data-fx-key="${key.replace(/"/g, "&quot;")}">${PLAY_SVG}<span>Play a preview</span></button>`;
  wrap.querySelector("button").addEventListener("click", () => dock.play(cands, key, name));
  (head.querySelector(".dv-head-text") || head).appendChild(wrap);
  markPlaying();
}

// ── Per-song preview buttons on detail pages ─────────────────────────────────
// Detail rows are <a>s; the button is a sibling inside the row's .dv-item wrapper (never nested in the link).
function decorateSongs() {
  if (!previews) return;
  for (const it of document.querySelectorAll(".dv-item[data-fx-track]")) {
    if (it.querySelector(":scope > .fx-rowplay")) continue;
    const id = it.dataset.fxTrack, title = it.dataset.fxTitle || "Untitled", key = `track:${id}`;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "fx-rowplay";
    b.dataset.fxKey = key;
    b.setAttribute("aria-label", `Play a preview: ${title}`);
    b.setAttribute("aria-pressed", String(dock.key === key));
    b.innerHTML = PLAY_SVG + EQ;
    b.addEventListener("click", () => dock.play([{ id, title, artist: it.dataset.fxArtist }], key, title));
    it.appendChild(b);
    it.classList.add("has-play");
  }
  markPlaying();
}

// ── Hero record ──────────────────────────────────────────────────────────────
function setImg(img, src, fallback) {
  if (!img || !src) return;
  img.onload = () => img.classList.add("is-loaded");
  img.onerror = fallback ? () => { img.onerror = null; img.src = fallback; } : null;
  img.src = src;
}
async function decorateHero(session) {
  if (!session.user) return;
  $("fx-hero-actions").hidden = false;
  $("fx-wrapped-link").href = `/wrapped/${enc(session.user)}`;
  const st = await soundtrackFor("all");
  if (st) {
    const albumName = Object.keys(st.byAlbum || {})[0], album = albumName && st.byAlbum[albumName]?.[0];
    const topId = Object.keys(st.tracks || {})[0], top = topId && st.tracks[topId]?.[0];
    if (album) setImg($("fx-sleeve-img"), `/api/cover/${enc(album.id)}?kind=album`, thumb(album.id, albumName));
    if (top) {
      setImg($("fx-label-img"), thumb(top.id, top.title));
      const b = $("fx-hero-play");
      b.hidden = false;
      b.dataset.fxKey = `track:${topId}`;
      b.innerHTML = `${PLAY_SVG}<span></span>`;
      b.querySelector("span").textContent = `Hear your #1: ${top.title}`;
      b.addEventListener("click", () => dock.play(st.tracks[topId], `track:${topId}`, top.title));
    }
  } else {
    // No soundtrack token: use the #1 album thumbnail once the top lists render.
    const tryList = () => {
      const img = document.querySelector("#top-albums-list a.x-row img");
      if (img && !$("fx-sleeve-img").src) setImg($("fx-sleeve-img"), img.src);
      const t = document.querySelector("#top-tracks-list a.x-row img");
      if (t && !$("fx-label-img").src) setImg($("fx-label-img"), t.src);
    };
    new MutationObserver(tryList).observe($("main"), { childList: true, subtree: true });
  }
}

// ── Wiring ───────────────────────────────────────────────────────────────────
let pending = false;
function refresh() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    watchReveal(document);
    for (const id of LISTS) { const l = $(id); if (l) { decorateList(l); ro?.observe(l); } }
    decorateArtistCard();
    decorateDetail();
    decorateSongs();
  });
}
new MutationObserver((muts) => {
  // Ignore our own overlay/dock changes; react to what app/extras/detail render.
  if (muts.every((m) => m.target.closest?.(".fx-plays, .fx-dock, .fx-artist-play, .fx-dv-play, .fx-rowplay"))) return;
  refresh();
}).observe($("main") || document.body, { childList: true, subtree: true });
// The hero band sits outside <main>, so detail routes (#/artist/…) hide it here like detail.js hides main's children.
const syncBand = () => { const b = $("fx-hero"); if (b) b.hidden = /^#\/(artist|album|track|genre|blend)\b/.test(location.hash); };
syncBand();
window.addEventListener("hashchange", () => { syncBand(); refresh(); });
window.addEventListener("resize", () => { for (const id of LISTS) { const l = $(id); if (l) placeButtons(l); } });

(async () => {
  watchReveal(document);
  const session = await getSession();
  me = session.user;
  if (me) previews = !!(await soundtrackFor("all"));
  decorateHero(session);
  refresh();
})();
