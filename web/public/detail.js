// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * detail.js — artist / album / track / genre detail view (one component, four modes) + hash router.
 *
 * Routes (hash based, so the static server needs no changes and deep links survive reloads):
 *   #/artist/<id>[?period=<p>][&user=<u>]     id = artist name (URL-encoded)
 *   #/album/<id>[?period=<p>][&user=<u>]      id = albumId, or album name for old records
 *   #/track/<id>[?period=<p>][&user=<u>]      id = trackId
 *   #/genre/<name>[?period=<p>][&user=<u>]    name = genre (case-insensitive; the dashboard's canonical spelling)
 *   period = all | YYYY | YYYY-MM | YYYY-Www   (default: all)
 *   user   = optional; when present and different from the signed-in user, a sign-in
 *            prompt for that user is shown instead of data.
 * Anything else (including "" and "#/") is the dashboard.
 *
 * The view lives inside <main id="main"> of the dashboard page; while a detail route is
 * active every other child of <main> is hidden (not destroyed) so Back restores the
 * dashboard exactly as it was. Data comes from GET /api/<type>/:id?user=&period=
 * (session-gated); artwork from /api/artwork/:id (never a Navidrome token in a URL).
 *
 * Exports: detailHref(type, id, period), parseRoute(hash), initDetailRouter().
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_CHART_PERIODS = 60;

// ── Public helpers ────────────────────────────────────────────────────────────

/** encodeURIComponent that never throws: lone UTF-16 surrogates (e.g. a name cut mid-emoji) become U+FFFD first. */
export function encodeSafe(s) {
  return encodeURIComponent(String(s).replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd"));
}

/** First two code points of a label (never splits a surrogate pair). */
export const artLabel = (label) => Array.from(String(label)).slice(0, 2).join("");

/** Href for a detail route, e.g. detailHref("artist", "Foo & Bar", "2026") → "#/artist/Foo%20%26%20Bar?period=2026". */
export function detailHref(type, id, period) {
  const q = period && period !== "all" ? `?period=${encodeSafe(period)}` : "?period=all";
  return `#/${type}/${encodeSafe(id)}${q}`;
}

/** Parse a location hash → { type, id, period, user } or null when it is not a detail route. */
export function parseRoute(hash) {
  const m = /^#\/(artist|album|track|genre)\/([^?]+)(?:\?(.*))?$/.exec(hash || "");
  if (!m) return null;
  let id;
  try { id = decodeURIComponent(m[2]); } catch { return null; }
  if (!id) return null;
  const params = new URLSearchParams(m[3] || "");
  const period = params.get("period") || "all";
  return { type: m[1], id, period: /^(all|\d{4}|\d{4}-\d{2}|\d{4}-W\d{2})$/.test(period) ? period : "all", user: params.get("user") || null };
}

// ── Formatting ────────────────────────────────────────────────────────────────

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
import { fmtDate as fmtDateSec } from "./format.js";
const fmtDate = (sec) => fmtDateSec(sec);
const num = (n) => Math.round(n || 0).toLocaleString("en-US");

/** "4,812 min" (+ "about 80 h" for big values); "<1 min" for a sliver; "0 min" for nothing. */
export function fmtMin(m) {
  if (!(m > 0)) return "0 min";
  if (m < 1) return "<1 min";
  return `${num(m)} min`;
}
const fmtHours = (m) => (m >= 120 ? `about ${num(m / 60)} h` : "");
const plays = (n) => `${num(n)} play${n === 1 ? "" : "s"}`;
const monthLabel = (k) => { const [y, m] = k.split("-"); return `${MONTHS[+m - 1] || m} ${y}`; };

function periodLabel(p) {
  if (p === "all") return "all time";
  const w = /^(\d{4})-W(\d{2})$/.exec(p); if (w) return `week ${+w[2]} of ${w[1]}`;
  const mo = /^(\d{4})-(\d{2})$/.exec(p); if (mo) return `${MONTHS[+mo[2] - 1] || mo[2]} ${mo[1]}`;
  return p;
}

// ── Markup pieces ─────────────────────────────────────────────────────────────

const CHEVRON = `<svg class="dv-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

const art = (id, label, cls = "") =>
  `<img class="dv-art ${cls}" src="/api/artwork/${encodeSafe(id)}?v=2&name=${encodeSafe(artLabel(label))}" alt="" width="64" height="64" loading="lazy" decoding="async" />`;

function stat(label, value, sub = "") {
  return `<div class="card dv-stat"><div class="stat-label">${esc(label)}</div><div class="stat-value stat-value-sm tabular-nums">${value}</div>${sub ? `<div class="text-xs text-muted">${esc(sub)}</div>` : ""}</div>`;
}

function row({ href, art: artHtml = "", title, sub = "", meta = "", extra = "" }) {
  return `<a class="dv-row" href="${esc(href)}">${artHtml}<span class="dv-row-main"><span class="dv-row-title">${esc(title)}</span>${sub ? `<span class="dv-row-sub">${sub}</span>` : ""}</span><span class="dv-row-meta tabular-nums">${meta}</span>${extra}${CHEVRON}</a>`;
}

/** A row that may carry a preview button: flair.js adds a sibling <button> to `.dv-item[data-fx-track]` (never inside the <a>). */
const songItem = (t, artist, html) =>
  `<div class="dv-item" data-fx-track="${esc(t.trackId)}" data-fx-title="${esc(t.title || "Untitled")}" data-fx-artist="${esc(artist || "")}">${html}</div>`;

const emptyBlock = (title, hint) =>
  `<div class="empty-state"><span class="empty-disc" aria-hidden="true"></span><div><strong>${esc(title)}</strong>${esc(hint)}</div></div>`;

const skeleton = () => `
  <div class="dv-head"><div class="skeleton dv-art dv-art-lg"></div><div class="dv-head-text"><div class="skeleton sk-label"></div><div class="skeleton sk-value sk-w55"></div></div></div>
  <div class="dv-stats"><div class="card"><div class="skeleton sk-label"></div><div class="skeleton sk-value sk-w40"></div></div>
  <div class="card"><div class="skeleton sk-label"></div><div class="skeleton sk-value sk-w40"></div></div>
  <div class="card"><div class="skeleton sk-label"></div><div class="skeleton sk-value sk-w40"></div></div></div>
  <div class="card"><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div></div>`;

// ── State ─────────────────────────────────────────────────────────────────────

let host = null;          // <section id="detail-view">
let renderToken = 0;      // drops responses of superseded renders
let periodsCache = null;  // { user, periods }
let songSort = "minutes";

/** Link /detail.css once (row/chevron styles are shared with the dashboard and the story). */
export function ensureDetailCss() {
  if (document.getElementById("detail-css")) return;
  const l = document.createElement("link");
  l.rel = "stylesheet"; l.href = "/detail.css"; l.id = "detail-css";
  const t = document.querySelector('link[href="/theme.css"]'); // keep theme.css last so it wins
  document.head.insertBefore(l, t);
}

function ensureHost() {
  if (host && host.isConnected) return host;
  ensureDetailCss();
  host = document.createElement("section");
  host.id = "detail-view";
  host.className = "detail-view";
  host.setAttribute("aria-live", "polite");
  host.tabIndex = -1;
  document.getElementById("main")?.appendChild(host);
  return host;
}

/** Hide every other child of <main> while a detail route is active (detail.css: [data-dv-hid] wins over inline display). */
function setDashboardHidden(hidden) {
  const main = document.getElementById("main");
  if (!main) return;
  for (const el of main.children) if (el !== host) el.toggleAttribute("data-dv-hid", hidden);
}

// ── Session ───────────────────────────────────────────────────────────────────

async function getSession() {
  try {
    const r = await fetch("/api/session", { credentials: "same-origin" });
    if (r.ok) return await r.json();
  } catch { /* offline */ }
  return { user: null, loginRequired: true };
}

/** Which user may this view show? { user } or { prompt: {prefill,message,loginRequired} }. */
function resolveUser(route, session) {
  if (!session.loginRequired) {
    const u = route.user || localStorage.getItem("nw-user");
    return u ? { user: u } : { prompt: { loginRequired: false, message: "Pick your account on the dashboard to see personal details." } };
  }
  if (session.user && (!route.user || route.user === session.user)) return { user: session.user };
  return {
    prompt: {
      loginRequired: true,
      prefill: route.user || "",
      message: session.user && route.user ? `You're signed in as ${session.user}. Sign in as ${route.user} to view this.` : "Sign in to view your stats.",
    },
  };
}

function signInPrompt({ prefill = "", message = "", loginRequired = true }) {
  if (!loginRequired) {
    return `<div class="card dv-signin" id="detail-signin" role="dialog" aria-labelledby="dv-signin-title"><h2 id="dv-signin-title" class="card-title">Sign in to view</h2><p class="text-sm text-muted">${esc(message)}</p><a class="btn btn-primary btn-sm" href="#/">Go to dashboard</a></div>`;
  }
  return `<div class="card dv-signin" id="detail-signin" role="dialog" aria-labelledby="dv-signin-title" aria-describedby="dv-signin-sub">
    <h2 id="dv-signin-title" class="card-title">Sign in to view</h2>
    <p id="dv-signin-sub" class="text-sm text-muted">${esc(message)} Use your Navidrome username and password.</p>
    <form id="dv-login-form" class="login-form" method="post" action="/api/login" autocomplete="on">
      <label class="login-label" for="dv-login-username">Username</label>
      <input class="login-input" id="dv-login-username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="128" value="${esc(prefill)}" />
      <label class="login-label" for="dv-login-password">Password</label>
      <input class="login-input" id="dv-login-password" name="password" type="password" autocomplete="current-password" required maxlength="256" />
      <div class="login-error" id="dv-login-error" role="alert" aria-live="assertive"></div>
      <button class="btn btn-brand" id="dv-login-submit" type="submit">Sign in</button>
    </form>
  </div>`;
}

function wireSignIn(root, route) {
  const form = root.querySelector("#dv-login-form");
  if (!form) return;
  (form.username.value ? form.password : form.username).focus();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = root.querySelector("#dv-login-error");
    const btn = root.querySelector("#dv-login-submit");
    err.textContent = ""; btn.disabled = true;
    try {
      const r = await fetch("/api/login", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: form.username.value, password: form.password.value }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) { err.textContent = body.error || `Sign-in failed (HTTP ${r.status})`; btn.disabled = false; return; }
      localStorage.setItem("nw-user", body.user);
      renderRoute(route); // re-check against the new session
    } catch { err.textContent = "Could not reach the server."; btn.disabled = false; }
  });
}

// ── Period bar ────────────────────────────────────────────────────────────────

async function loadPeriods(user) {
  if (periodsCache?.user === user) return periodsCache.periods;
  let periods = [];
  try {
    const r = await fetch(`/api/users/${encodeURIComponent(user)}/periods`);
    if (r.ok) periods = ((await r.json()).periods || []).filter((p) => p && p !== "all" && p !== "all-time");
  } catch { /* fall back to All time only */ }
  periods = [...new Set(periods)].slice(0, MAX_CHART_PERIODS);
  periodsCache = { user, periods };
  return periods;
}

function periodBar(route, periods) {
  const all = ["all", ...periods];
  if (!all.includes(route.period)) all.push(route.period); // a deep-linked period not in the list still shows as active
  const label = (p) => (p === "all" ? "All time" : /^\d{4}-W\d{2}$/.test(p) ? `Week ${+p.slice(-2)}` : /^\d{4}-\d{2}$/.test(p) ? `${MONTHS[+p.slice(5) - 1]} ${p.slice(0, 4)}` : p);
  return `<div class="filter-bar dv-periods" role="group" aria-label="Period">${all.map((p) =>
    `<button type="button" class="filter-btn${p === route.period ? " active" : ""}" data-dv-period="${esc(p)}" aria-pressed="${p === route.period}">${esc(label(p))}</button>`).join("")}</div>`;
}

// ── Views ─────────────────────────────────────────────────────────────────────

function backLink() {
  return `<a class="dv-back" href="#/" data-dv-back>← Back to dashboard</a>`;
}

function patternBars(values, labels, every = 1) {
  const max = Math.max(...values, 0);
  if (!(max > 0)) return emptyBlock("No pattern yet", "Appears once there are plays.");
  const peak = values.indexOf(max);
  return `<div class="dv-bars" role="img" aria-label="Peak: ${esc(labels[peak])}">${values.map((v, i) =>
    `<div class="dv-bar-col" title="${esc(labels[i])} — ${esc(fmtMin(v))}"><div class="dv-bar${i === peak ? " peak" : ""}" style="height:${Math.max(Math.round((v / max) * 100), v > 0 ? 3 : 0)}%"></div><div class="dv-bar-axis">${i % every === 0 ? esc(labels[i]) : ""}</div></div>`).join("")}</div>`;
}

function monthsChart(monthly = []) {
  const maxM = Math.max(...monthly.map((m) => m.minutes), 0);
  return monthly.length && maxM > 0
    ? `<div class="dv-bars dv-months" role="img" aria-label="Minutes per month">${monthly.map((m) =>
        `<div class="dv-bar-col" title="${esc(monthLabel(m.month))} — ${esc(fmtMin(m.minutes))}"><div class="dv-bar" style="height:${Math.max(Math.round((m.minutes / maxM) * 100), m.minutes > 0 ? 3 : 0)}%"></div><div class="dv-bar-axis">${esc(MONTHS[+m.month.slice(5) - 1] || "")}</div></div>`).join("")}</div>`
    : emptyBlock("No monthly data", "");
}

/** "Top songs" card with the Minutes | Plays toggle; the rows are filled by renderRoute into #dv-songs. */
const songsCard = () => `<div class="card dv-card">
      <div class="dv-card-head"><h2 class="card-title">Top songs</h2>
        <div class="dv-sort" role="group" aria-label="Sort songs"><button type="button" class="filter-btn${songSort === "minutes" ? " active" : ""}" data-dv-sort="minutes" aria-pressed="${songSort === "minutes"}">Minutes</button><button type="button" class="filter-btn${songSort === "plays" ? " active" : ""}" data-dv-sort="plays" aria-pressed="${songSort === "plays"}">Plays</button></div></div>
      <div class="dv-list" id="dv-songs"></div>
    </div>`;

function artistView(d, route) {
  const t = d.totals || { minutes: 0, plays: 0, share: 0 };
  const header = `<div class="dv-head">${art(d.artist, d.artist, "dv-art-lg dv-art-round")}<div class="dv-head-text">
    <div class="dv-kicker" id="dv-rank">${d.rank ? `#${d.rank} artist of ${esc(periodLabel(route.period))}${d.artistCount ? ` (of ${num(d.artistCount)})` : ""}` : "Artist"}</div><h1 class="dv-title">${esc(d.artist)}</h1></div></div>`;
  if (!t.plays && !t.minutes) {
    return header + emptyBlock("No plays of this artist in this period", `Nothing by ${d.artist} in ${periodLabel(route.period)}. Try another period above.`);
  }
  const months = monthsChart(d.monthly);
  return `${header}
    <div class="dv-stats">
      ${stat("Listening time", esc(fmtMin(t.minutes)), fmtHours(t.minutes))}
      ${stat("Scrobbles", esc(num(t.plays)))}
      ${stat("Share of your listening", esc((t.share * 100).toFixed(t.share > 0 && t.share < 0.1 ? 1 : 0)) + "%")}
      ${stat("First play", `<span id="dv-first">${esc(fmtDate(d.firstPlay))}</span>`)}
      ${stat("Last play", `<span id="dv-last">${esc(fmtDate(d.lastPlay))}</span>`)}
    </div>
    ${songsCard()}
    <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">Albums</h2></div>
      <div class="dv-list">${(d.albums || []).length ? d.albums.map((a) => row({
        href: detailHref("album", a.albumId || a.title, route.period),
        art: art(a.albumId || a.title, a.title),
        title: a.title || "Unknown album",
        sub: esc([a.year, typeof a.tracksTotal === "number" && a.tracksTotal > 0 ? `${a.tracksPlayed}/${a.tracksTotal} tracks` : `${a.tracksPlayed} track${a.tracksPlayed === 1 ? "" : "s"} played`].filter(Boolean).join(" · ")),
        meta: `${esc(plays(a.plays))} · ${esc(fmtMin(a.minutes))}`,
      })).join("") : emptyBlock("No albums", "")}</div></div>
    <div class="dv-two">
      <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">Minutes per month</h2></div>${months}</div>
      <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">By hour</h2></div>${patternBars(d.hourPattern || [], Array.from({ length: 24 }, (_, h) => `${h}:00`), 6)}
        <div class="dv-card-head dv-sub-head"><h2 class="card-title">By weekday</h2></div>${patternBars(d.weekdayPattern || [], DAYS)}</div>
    </div>`;
}

function songRows(d, route) {
  const list = (d.tracks || []).slice().sort((a, b) => (songSort === "plays" ? b.plays - a.plays || b.minutes - a.minutes : b.minutes - a.minutes || b.plays - a.plays));
  if (!list.length) return emptyBlock("No songs", "");
  return list.map((s) => songItem(s, s.artist || d.artist, row({
    href: detailHref("track", s.trackId, route.period),
    title: s.title || "Untitled",
    sub: esc([s.artist, s.album].filter(Boolean).join(" · ")),
    meta: `${esc(plays(s.plays))} · ${esc(fmtMin(s.minutes))}`,
  }))).join("");
}

function albumView(d, route) {
  const a = d.album || {};
  if (a.title == null) {
    return `<div class="dv-head">${art(route.id, route.id, "dv-art-lg")}<div class="dv-head-text"><div class="dv-kicker">Album</div><h1 class="dv-title">${esc(route.id)}</h1></div></div>`
      + emptyBlock("No plays of this album in this period", `Nothing from this album in ${periodLabel(route.period)}. Try another period above.`);
  }
  return `<div class="dv-head">${art(route.id, a.title, "dv-art-lg")}<div class="dv-head-text"><div class="dv-kicker">Album${a.year ? ` · ${esc(a.year)}` : ""}</div>
      <h1 class="dv-title">${esc(a.title)}</h1>${a.artist ? `<a class="dv-sublink" href="${esc(detailHref("artist", a.artist, route.period))}">${esc(a.artist)}</a>` : ""}</div></div>
    <div class="dv-stats">
      ${stat("Listening time", esc(fmtMin(d.minutes)), fmtHours(d.minutes))}
      ${stat("Scrobbles", esc(num(d.plays)))}
      ${stat("Tracks played", esc(typeof a.tracksTotal === "number" && a.tracksTotal > 0 ? `${a.tracksPlayed}/${a.tracksTotal}` : String(a.tracksPlayed)))}
    </div>
    <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">Tracks</h2></div>
      <div class="dv-list">${(d.tracks || []).map((t) => songItem(t, a.artist, row({
        href: detailHref("track", t.trackId, route.period), title: t.title || "Untitled", meta: `${esc(plays(t.plays))} · ${esc(fmtMin(t.minutes))}`,
      }))).join("") || emptyBlock("No tracks", "")}</div></div>`;
}

function genreView(d, route) {
  const t = d.totals || { minutes: 0, plays: 0, share: 0 };
  const name = d.genre || route.id;
  const header = `<div class="dv-head"><div class="dv-head-text">
    <div class="dv-kicker" id="dv-rank">${d.rank ? `Genre · #${d.rank}${d.genreCount ? ` of ${num(d.genreCount)}` : ""} · ${esc(periodLabel(route.period))}` : "Genre"}</div><h1 class="dv-title">${esc(name)}</h1></div></div>`;
  if (!t.plays && !t.minutes) {
    return header + emptyBlock("No plays in this genre in this period", `Nothing tagged ${name} in ${periodLabel(route.period)}. Try another period above.`);
  }
  return `${header}
    <div class="dv-stats">
      ${stat("Listening time", esc(fmtMin(t.minutes)), fmtHours(t.minutes))}
      ${stat("Scrobbles", esc(num(t.plays)))}
      ${stat("Share of your listening", esc((t.share * 100).toFixed(t.share > 0 && t.share < 0.1 ? 1 : 0)) + "%")}
      ${stat("First play", esc(fmtDate(d.firstPlay)))}
      ${stat("Last play", esc(fmtDate(d.lastPlay)))}
    </div>
    ${songsCard()}
    <div class="dv-two">
      <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">Top artists</h2></div>
        <div class="dv-list">${(d.artists || []).map((a) => row({
          href: detailHref("artist", a.name, route.period),
          art: art(a.name, a.name, "dv-art-round"),
          title: a.name,
          meta: `${esc(plays(a.plays))} · ${esc(fmtMin(a.minutes))}`,
        })).join("") || emptyBlock("No artists", "")}</div></div>
      <div class="card dv-card"><div class="dv-card-head"><h2 class="card-title">Minutes per month</h2></div>${monthsChart(d.monthly)}</div>
    </div>`;
}

function trackView(d, route) {
  const t = d.track;
  if (!t) {
    return `<div class="dv-head">${art(route.id, "?", "dv-art-lg")}<div class="dv-head-text"><div class="dv-kicker">Track</div><h1 class="dv-title">Unknown track</h1></div></div>`
      + emptyBlock("No plays of this track in this period", `Nothing in ${periodLabel(route.period)}. Try another period above.`);
  }
  return `<div class="dv-head">${art(route.id, t.title, "dv-art-lg")}<div class="dv-head-text"><div class="dv-kicker">Track</div><h1 class="dv-title">${esc(t.title)}</h1>
      <div class="dv-links">${t.artist ? `<a class="dv-sublink" href="${esc(detailHref("artist", t.artist, route.period))}">${esc(t.artist)}</a>` : ""}${t.album ? `<a class="dv-sublink" href="${esc(detailHref("album", t.album, route.period))}">${esc(t.album)}</a>` : ""}</div></div></div>
    <div class="dv-stats">
      ${stat("Scrobbles", esc(num(d.plays)))}
      ${stat("Listening time", esc(fmtMin(d.minutes)), fmtHours(d.minutes))}
      ${stat("First play", esc(fmtDate(d.firstPlay)))}
      ${stat("Last play", esc(fmtDate(d.lastPlay)))}
    </div>`;
}

// ── Rendering ─────────────────────────────────────────────────────────────────

async function renderRoute(route) {
  const token = ++renderToken;
  const el = ensureHost();
  setDashboardHidden(true);
  el.innerHTML = `${backLink()}<div aria-busy="true">${skeleton()}</div>`;
  document.title = `${route.type[0].toUpperCase()}${route.type.slice(1)} — Navidrome Wrapped`;

  const session = await getSession();
  if (token !== renderToken) return;
  const who = resolveUser(route, session);
  if (who.prompt) {
    el.innerHTML = backLink() + signInPrompt(who.prompt);
    wireSignIn(el, route);
    return;
  }
  const user = who.user;
  const [res, periods] = await Promise.all([
    fetch(`/api/${route.type}/${encodeURIComponent(route.id)}?user=${encodeURIComponent(user)}&period=${encodeURIComponent(route.period)}`, { credentials: "same-origin" }).catch(() => null),
    loadPeriods(user),
  ]);
  if (token !== renderToken) return;

  if (res && (res.status === 401 || res.status === 403)) {
    el.innerHTML = backLink() + signInPrompt({ loginRequired: session.loginRequired, prefill: user, message: "Your session has ended or belongs to another account." });
    wireSignIn(el, route);
    return;
  }
  if (!res || !res.ok) {
    el.innerHTML = backLink() + `<div class="card" role="alert" style="border-color:var(--destructive);color:var(--destructive)"><div class="font-semibold">Could not load this ${route.type}</div><div class="text-sm mt-1">${esc(res ? `HTTP ${res.status}` : "Network error")}</div></div>`;
    return;
  }
  const d = await res.json();
  if (token !== renderToken) return;

  const body = ({ artist: artistView, album: albumView, genre: genreView, track: trackView })[route.type](d, route);
  el.innerHTML = backLink() + periodBar(route, periods) + body;
  const name = route.type === "artist" ? d.artist : route.type === "album" ? d.album?.title : route.type === "genre" ? d.genre : d.track?.title;
  document.title = `${name || route.id} — Navidrome Wrapped`;

  const songs = el.querySelector("#dv-songs");
  if (songs) {
    songs.innerHTML = songRows(d, route);
    el.querySelectorAll("[data-dv-sort]").forEach((b) => b.addEventListener("click", () => {
      songSort = b.dataset.dvSort;
      songs.innerHTML = songRows(d, route);
      el.querySelectorAll("[data-dv-sort]").forEach((x) => { const on = x === b; x.classList.toggle("active", on); x.setAttribute("aria-pressed", String(on)); });
    }));
  }
  el.querySelectorAll("[data-dv-period]").forEach((b) => b.addEventListener("click", () => {
    location.hash = detailHref(route.type, route.id, b.dataset.dvPeriod) + (route.user ? `&user=${encodeURIComponent(route.user)}` : "");
  }));
  el.focus({ preventScroll: true });
}

function leaveDetail() {
  renderToken++;
  if (host) { host.remove(); host = null; }
  setDashboardHidden(false);
}

function onRoute() {
  const route = parseRoute(location.hash);
  if (route) { renderRoute(route); window.scrollTo(0, 0); }
  else if (host) { leaveDetail(); document.title = "Navidrome Wrapped — Dashboard"; }
}

/** Start listening for hash changes (back/forward included) and render the current route, if any. */
export function initDetailRouter() {
  window.addEventListener("hashchange", onRoute);
  onRoute();
}
