// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * blend.js — the Blend page: how much two listeners' tastes overlap. Hash route, so no server change for the page:
 *   #/blend[?with=<user>][&period=all|YYYY]
 * Data: GET /api/blend?a=<me>&b=<them>&period= (session user must be one of the two; formula in blend.mjs).
 * Without `with`: the only other listener is picked automatically, several get a chooser.
 * Rows use the detail view's .dv-item[data-fx-track] pattern, so flair.js adds the preview buttons by itself.
 */
import { getSession } from "/auth.js";
import { ensureDetailCss, encodeSafe, artLabel, detailHref } from "/detail.js";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (n) => Math.round(n || 0).toLocaleString("en-US");
const plays = (n) => `${num(n)} play${n === 1 ? "" : "s"}`;
const PERIOD_RE = /^(all|\d{4}|\d{4}-\d{2}|\d{4}-W\d{2})$/;

let host = null, token = 0;

/** Parse "#/blend?with=x&period=2026" → { with, period } or null when the hash is another route. */
export function parseBlendRoute(hash) {
  const m = /^#\/blend(?:\?(.*))?$/.exec(hash || "");
  if (!m) return null;
  const q = new URLSearchParams(m[1] || "");
  const period = q.get("period") || "all";
  return { with: q.get("with") || null, period: PERIOD_RE.test(period) ? period : "all" };
}
export const blendHref = (other, period) => `#/blend?${other ? `with=${encodeSafe(other)}&` : ""}period=${encodeSafe(period || "all")}`;

/** One-line reading of the score. */
export function verdict(score) {
  if (score === null) return "Not enough listening yet";
  if (score < 10) return "Different shelves";
  if (score < 25) return "A few records in common";
  if (score < 45) return "Overlapping collections";
  if (score < 70) return "Same wavelength";
  return "One record collection";
}

const art = (id, label) => id
  ? `<img class="dv-art" src="/api/artwork/${encodeSafe(id)}?v=2&name=${encodeSafe(artLabel(label))}" alt="" width="64" height="64" loading="lazy" decoding="async" />`
  : `<span class="dv-art bl-noart" aria-hidden="true">${esc(artLabel(label))}</span>`;

function ensureHost() {
  if (host?.isConnected) return host;
  ensureDetailCss();
  if (!document.getElementById("blend-css")) {
    const l = document.createElement("link");
    l.rel = "stylesheet"; l.href = "/blend.css"; l.id = "blend-css";
    document.head.insertBefore(l, document.querySelector('link[href="/theme.css"]')); // theme.css stays last
  }
  host = document.createElement("section");
  host.id = "blend-view";
  host.className = "detail-view bl";
  host.setAttribute("aria-live", "polite");
  host.tabIndex = -1;
  document.getElementById("main")?.appendChild(host);
  return host;
}
function hideDashboard(hidden) {
  const main = document.getElementById("main");
  if (main) for (const el of main.children) if (el !== host) el.toggleAttribute("data-dv-hid", hidden);
  // the poster band outside <main> is hidden/shown by flair.js (syncBand), which knows #/blend
}
const back = `<a class="dv-back" href="#/">← Back to dashboard</a>`;
const note = (title, hint) => `<div class="empty-state"><span class="empty-disc" aria-hidden="true"></span><div><strong>${esc(title)}</strong>${esc(hint)}</div></div>`;

// ── Views ─────────────────────────────────────────────────────────────────────

function meter(a, b, maxA, maxB, who) {
  const w = (v, m) => (m > 0 ? Math.max(v > 0 ? 3 : 0, Math.round((v / m) * 100)) : 0);
  return `<span class="bl-meter" role="img" aria-label="${esc(who[0])} ${plays(a)}, ${esc(who[1])} ${plays(b)}">
    <span class="bl-bar a"><i style="width:${w(a, maxA)}%"></i></span><span class="bl-bar b"><i style="width:${w(b, maxB)}%"></i></span></span>`;
}

function sharedArtists(d) {
  if (!d.sharedArtists.length) return note("No artist in common", "Nothing both of you played in this period.");
  const ma = Math.max(...d.sharedArtists.map((s) => s.a)), mb = Math.max(...d.sharedArtists.map((s) => s.b));
  const who = [d.a.user, d.b.user];
  return `<div class="dv-list">${d.sharedArtists.map((s, i) => `
    <a class="dv-row bl-row" href="${esc(detailHref("artist", s.name, d.period))}"><span class="rank">${i + 1}</span>${art(s.trackId, s.name)}
      <span class="dv-row-main"><span class="dv-row-title">${esc(s.name)}</span>
      <span class="dv-row-sub tabular-nums">${esc(d.a.user)} ${num(s.a)} · ${esc(d.b.user)} ${num(s.b)}</span></span>${meter(s.a, s.b, ma, mb, who)}</a>`).join("")}</div>`;
}

function sharedTracks(d) {
  if (!d.sharedTracks.length) return note("No song in common", "No track appears in both histories for this period.");
  return `<div class="dv-list">${d.sharedTracks.map((t) => `
    <div class="dv-item" ${t.playable ? `data-fx-track="${esc(t.trackId)}" data-fx-title="${esc(t.title || "Untitled")}" data-fx-artist="${esc(t.artist)}"` : ""}>
      <a class="dv-row" href="${esc(detailHref("track", t.trackId, d.period))}">${art(t.trackId, t.title || "?")}
        <span class="dv-row-main"><span class="dv-row-title">${esc(t.title || "Untitled")}</span><span class="dv-row-sub">${esc(t.artist)}</span></span>
        <span class="dv-row-meta tabular-nums">${num(t.a)} · ${num(t.b)}</span></a></div>`).join("")}</div>`;
}

function onlyList(list, owner, other) {
  if (!list.length) return note("Nothing yet", `${owner} has no heavy artist that ${other} has not played.`);
  return `<div class="dv-list">${list.map((s) => `
    <div class="dv-item" ${s.playable ? `data-fx-track="${esc(s.trackId)}" data-fx-title="${esc(s.track || s.name)}" data-fx-artist="${esc(s.name)}"` : ""}>
      <div class="dv-row">${art(s.trackId, s.name)}
        <span class="dv-row-main"><span class="dv-row-title">${esc(s.name)}</span>${s.track ? `<span class="dv-row-sub">Start with ${esc(s.track)}</span>` : ""}</span>
        <span class="dv-row-meta tabular-nums">${plays(s.plays)}</span></div></div>`).join("")}</div>`;
}

function genreBlock(d) {
  const g = d.genre;
  if (!g.available) return `<p class="bl-quiet">Genre overlap needs at least 30 tagged plays each. Tagged so far: ${esc(d.a.user)} ${num(g.coverage.a)}, ${esc(d.b.user)} ${num(g.coverage.b)}. Genre tags are sparse, so the score above uses artists only.</p>`;
  return `<p class="bl-quiet">Genre match <strong class="bl-num">${g.score}</strong> out of 100 (tagged plays only).</p>` +
    (g.shared.length ? `<ul class="bl-genres">${g.shared.map((x) => `<li><a href="${esc(detailHref("genre", x.name, d.period))}">${esc(x.name)}</a><span class="tabular-nums">${num(x.a)} · ${num(x.b)}</span></li>`).join("")}</ul>` : "");
}

function periodBar(me, other, period, years) {
  const all = ["all", ...years];
  if (!all.includes(period)) all.push(period);
  return `<div class="filter-bar dv-periods" role="group" aria-label="Period">${all.map((p) =>
    `<a class="filter-btn${p === period ? " active" : ""}" href="${esc(blendHref(other, p))}" aria-current="${p === period}">${p === "all" ? "All time" : esc(p)}</a>`).join("")}</div>`;
}

function page(d, me, other, years) {
  const [A, B] = [d.a.user, d.b.user];
  const s = d.score;
  return `${back}
  <header class="bl-head">
    <div class="dv-kicker">Blend${d.period === "all" ? "" : ` · ${esc(d.period)}`}</div>
    <h1 class="dv-title bl-names"><span class="bl-na">${esc(A)}</span> <span class="bl-amp">&amp;</span> <span class="bl-nb">${esc(B)}</span></h1>
  </header>
  ${periodBar(me, other, d.period, years)}
  <section class="bl-score" aria-label="Blend score">
    <div class="bl-big tabular-nums" aria-label="${s === null ? "no score" : `${s} out of 100`}">${s === null ? "–" : s}<small>${s === null ? "" : "/100"}</small></div>
    <div class="bl-score-text"><div class="bl-verdict">${esc(verdict(s))}</div>
      <p class="bl-quiet">${s === null ? "One of you has no plays in this period." : `${num(d.sharedArtistCount)} artists and ${num(d.sharedTrackCount)} songs in common. ${esc(A)}: ${num(d.a.plays)} plays across ${num(d.a.artists)} artists. ${esc(B)}: ${num(d.b.plays)} plays across ${num(d.b.artists)}.`}</p>
      <p class="bl-quiet bl-formula">Score = the overlap of your artist shares, 100 meaning identical proportions. Heavy listening on one side does not outweigh the other.</p></div>
  </section>
  ${s === null ? "" : `
  <div class="bl-key" aria-hidden="true"><span class="a">${esc(A)}</span><span class="b">${esc(B)}</span></div>
  <section class="card dv-card"><h2 class="card-title">Common ground</h2><div class="card-description">Artists you both play, ranked by how much both of you do</div>${sharedArtists(d)}</section>
  <div class="dv-two">
    <section class="card dv-card"><h2 class="card-title">Songs you both played</h2><div class="card-description">${esc(A)} · ${esc(B)} plays</div>${sharedTracks(d)}</section>
    <section class="card dv-card"><h2 class="card-title">Genres</h2>${genreBlock(d)}</section>
  </div>
  <div class="dv-two">
    <section class="card dv-card"><h2 class="card-title">${esc(B)} might like</h2><div class="card-description">Heavy in ${esc(A)}'s listening, never played by ${esc(B)}</div>${onlyList(d.onlyA, A, B)}</section>
    <section class="card dv-card"><h2 class="card-title">${esc(A)} might like</h2><div class="card-description">Heavy in ${esc(B)}'s listening, never played by ${esc(A)}</div>${onlyList(d.onlyB, B, A)}</section>
  </div>`}`;
}

// ── Routing ───────────────────────────────────────────────────────────────────

async function render(route) {
  const t = ++token, el = ensureHost();
  hideDashboard(true);
  document.title = "Blend — Navidrome Wrapped";
  el.innerHTML = `${back}<div class="card"><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div></div>`;
  const session = await getSession();
  if (t !== token) return;
  if (!session.user) { el.innerHTML = `${back}<div class="card dv-signin"><h2 class="card-title">Sign in to see your blend</h2><p class="text-sm text-muted">Use the sign-in form on the dashboard, then come back here.</p></div>`; return; }
  const me = session.user;
  let other = route.with && route.with !== me ? route.with : null;
  if (!other) {
    let users = [];
    try { users = ((await (await fetch("/api/users", { credentials: "same-origin" })).json()).users || []).filter((u) => u.username !== me && u.plays > 0); } catch { /* handled below */ }
    if (t !== token) return;
    if (users.length === 1) { location.replace(blendHref(users[0].username, route.period)); return; }
    el.innerHTML = `${back}<h1 class="dv-title">Blend with…</h1>` + (users.length
      ? `<div class="card dv-card"><div class="dv-list">${users.map((u) => `<a class="dv-row" href="${esc(blendHref(u.username, route.period))}"><span class="dv-row-main"><span class="dv-row-title">${esc(u.name || u.username)}</span><span class="dv-row-sub">${plays(u.plays)}</span></span><svg class="dv-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></a>`).join("")}</div></div>`
      : note("No one to blend with yet", "Another listener needs some plays first."));
    return;
  }
  const q = `a=${encodeSafe(me)}&b=${encodeSafe(other)}&period=${encodeSafe(route.period)}`;
  let res = null, years = [];
  try {
    [res, years] = await Promise.all([
      fetch(`/api/blend?${q}`, { credentials: "same-origin" }),
      fetch(`/api/periods/${encodeSafe(me)}`, { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : {})).then((p) => p.years || []).catch(() => []),
    ]);
  } catch { /* res stays null */ }
  if (t !== token) return;
  if (!res || !res.ok) {
    el.innerHTML = `${back}<div class="card" role="alert" style="border-color:var(--destructive);color:var(--destructive)"><div class="font-semibold">Could not load this blend</div><div class="text-sm mt-1">${esc(res ? (res.status === 404 ? "That listener was not found." : `HTTP ${res.status}`) : "Network error")}</div></div>`;
    return;
  }
  const d = await res.json();
  if (t !== token) return;
  el.innerHTML = page(d, me, other, years);
  document.title = `${d.a.user} & ${d.b.user} — Blend`;
  el.focus({ preventScroll: true });
}

function onRoute() {
  const route = parseBlendRoute(location.hash);
  if (route) { render(route); window.scrollTo(0, 0); }
  else if (host) { token++; host.remove(); host = null; hideDashboard(false); if (!/^#\/(artist|album|track|genre)\//.test(location.hash)) document.title = "Navidrome Wrapped — Dashboard"; }
}
window.addEventListener("hashchange", onRoute);
onRoute();
