// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * extras.js — dashboard enhancement layer (loaded after app.js; app.js is untouched).
 *
 * app.js renders the snapshot lists (plays only). When it has rendered, this module asks the server for the
 * signed-in user's aggregates (it never downloads the raw records):
 *   - GET /api/highlights/<user>/<period>: top lists (by minutes and by plays), artist of the period, obsession,
 *     previous-period totals and, for a month or week, minutes per day;
 *   - GET /api/periods/<user>: the years, months and weeks that have records or a snapshot.
 * From those it re-renders the four top lists with minutes + plays, inline bars proportional to #1,
 * a "Sort by Minutes | Plays" toggle, a hero row for the #1 artist and a genre strip,
 * renders "Artist of the period", "Your obsession" and a comparison vs the previous period,
 * builds the period dropdowns (year → month / week) and keeps the period in the URL (?period=…).
 * Period changes are driven by clicking app.js's own (visually replaced) .filter-btn buttons (or, for a
 * period that only has records, an "nw:period" event), so app.js stays the single owner of what is loaded.
 * If the aggregates cannot be fetched, app.js's plain lists stay exactly as they were.
 */
import { detailHref, encodeSafe, artLabel } from "/detail.js";
import { fmtDate, fmtDayKey, fmtDayLong, fmtDelta, daySeries, dayChartHtml } from "/format.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const num = (n) => Math.round(n || 0).toLocaleString("en-US");
const CHEVRON = `<svg class="dv-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

// ── Period maths (UTC, same grammar as the server: all | YYYY | YYYY-MM | YYYY-Www) ──
export function periodRange(p) {
  let m;
  if ((m = /^(\d{4})$/.exec(p))) return [Date.UTC(+m[1], 0, 1) / 1000, Date.UTC(+m[1] + 1, 0, 1) / 1000];
  if ((m = /^(\d{4})-(\d{2})$/.exec(p))) return [Date.UTC(+m[1], +m[2] - 1, 1) / 1000, Date.UTC(+m[1], +m[2], 1) / 1000];
  if ((m = /^(\d{4})-W(\d{2})$/.exec(p))) {
    const jan4 = Date.UTC(+m[1], 0, 4), dow = new Date(jan4).getUTCDay() || 7;
    const start = jan4 - (dow - 1) * 864e5 + (+m[2] - 1) * 7 * 864e5;
    return [start / 1000, (start + 7 * 864e5) / 1000];
  }
  return null;
}
export function periodLabel(p) {
  let m;
  if ((m = /^(\d{4})-W(\d{2})$/.exec(p))) return `Week ${+m[2]}`;
  if ((m = /^(\d{4})-(\d{2})$/.exec(p))) return MONTHS[+m[2] - 1] || p;
  return p === "all" ? "All time" : p;
}

// ── Lists ──────────────────────────────────────────────────────────────────────
// Server list names (data.lists[kind]) per container.
const KINDS = {
  "top-artists-list": { kind: "artists", href: (e, p) => detailHref("artist", e.name, p), hero: true },
  "top-albums-list": { kind: "albums", href: (e, p) => detailHref("album", e.id, p) },
  "top-tracks-list": { kind: "tracks", href: (e, p) => detailHref("track", e.id, p) },
  "top-genres-list": { kind: "genres", strip: true, href: (e, p) => detailHref("genre", e.name, p) },
};

// ── State ──────────────────────────────────────────────────────────────────────
let periodsData = null, periodsUser = null, periodsFailed = false, periodsLoading = null;
const hlMemo = new Map(); // "user|period" → { at, data | promise }: sort toggles and back-and-forth reuse a minute-old answer
const HL_TTL_MS = 60000;
let sortBy = "minutes";
let period = "all";      // the one period every card/link/compare uses: the active filter button (app.js owns it)
let selected = "all";    // same value; kept as a separate name for the controls code
let urlApplied = false;
// Who the dashboard is showing: app.js writes the server-session user into #your-stats-user (never localStorage).
const user = () => $("your-stats-user")?.textContent.trim() || null;

async function getJson(url) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function ensurePeriods() {
  const u = user();
  if (!u) { periodsData = null; periodsUser = null; periodsFailed = false; return false; }
  if (periodsUser === u && (periodsData || periodsFailed)) return !!periodsData;
  if (periodsLoading) return periodsLoading;
  periodsLoading = (async () => {
    try { periodsData = await getJson(`/api/periods/${encodeURIComponent(u)}`); periodsFailed = false; }
    catch (e) { periodsData = null; periodsFailed = true; console.warn("[extras] periods unavailable:", e.message); }
    periodsUser = u; periodsLoading = null;
    return !!periodsData;
  })();
  return periodsLoading;
}

/** Aggregates for one period (null if unavailable). */
async function getHighlights(p) {
  const u = user();
  if (!u) return null;
  const key = u + "|" + p, hit = hlMemo.get(key);
  if (hit && Date.now() - hit.at < HL_TTL_MS) return hit.data;
  const data = getJson(`/api/highlights/${encodeURIComponent(u)}/${encodeURIComponent(p)}`);
  hlMemo.set(key, { at: Date.now(), data });
  try { return await data; }
  catch (e) { hlMemo.delete(key); console.warn("[extras] highlights unavailable:", e.message); return null; }
}

// ── Period controls (year → month/week), generated from the server's period list ──
function buildControls() {
  const box = $("period-controls"), ysel = $("period-year"), ssel = $("period-sub"), legacy = $("filter-bar");
  if (!box || !ysel || !ssel || !periodsData) return;
  const { years = [], months = [], weeks = [] } = periodsData;
  if (!years.length) return; // nothing to generate from: keep app.js's own buttons visible
  // Every listed period has records or a snapshot, and app.js can load either (snapshot, else /api/summary).
  const opt = (v, text, sel) => `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(text)}</option>`;
  ysel.innerHTML = opt("all", "All time", selected === "all") + years.map((y) => opt(y, y, selected !== "all" && selected.slice(0, 4) === y)).join("");
  const y = selected === "all" ? "" : selected.slice(0, 4);
  if (selected === "all") {
    ssel.innerHTML = `<option value="">Whole period</option>`; ssel.disabled = true;
  } else {
    ssel.disabled = false;
    const ms = months.filter((m) => m.startsWith(y)), ws = weeks.filter((w) => w.startsWith(y));
    ssel.innerHTML = opt(y, "Whole year", selected === y)
      + (ms.length ? `<optgroup label="Months">${ms.map((m) => opt(m, periodLabel(m), selected === m)).join("")}</optgroup>` : "")
      + (ws.length ? `<optgroup label="Weeks">${ws.map((w) => opt(w, periodLabel(w), selected === w)).join("")}</optgroup>` : "");
    ssel.value = selected;
  }
  if (box.hidden) box.hidden = false;
  if (legacy && !legacy.hidden) legacy.hidden = true; // app.js keeps managing these buttons; they are the drive shaft
}

function choose(p) {
  const btn = [...document.querySelectorAll("#filter-bar .filter-btn")].find((b) => b.dataset.period === p);
  if (btn) btn.click(); else document.dispatchEvent(new CustomEvent("nw:period", { detail: p })); // records only: app.js loads /api/summary
}
$("period-year")?.addEventListener("change", (e) => {
  const v = e.target.value;
  choose(v === "all" ? "all" : v);
});
$("period-sub")?.addEventListener("change", (e) => e.target.value && choose(e.target.value));

function syncUrl(p) {
  const u = new URL(location.href);
  if (p === "all") u.searchParams.delete("period"); else u.searchParams.set("period", p);
  history.replaceState(history.state, "", u.pathname + u.search + u.hash);
}

// ── Rendering ──────────────────────────────────────────────────────────────────
const metricOf = (e) => (sortBy === "plays" ? e.plays : e.ms);
const min = (ms) => Math.round(ms / 60000);
const meta = (e) => `${num(min(e.ms))} min · ${num(e.plays)} play${e.plays === 1 ? "" : "s"}`;
const art = (id, label, cls = "") => `<img class="x-art ${cls}" src="/api/artwork/${encodeSafe(id)}?v=2&name=${encodeSafe(artLabel(label))}" alt="" width="64" height="64" loading="lazy" decoding="async" />`;

function renderList(id, data) {
  const kind = KINDS[id], el = $(id), total = data.total;
  if (!el) return false;
  const items = data.lists?.[kind.kind]?.[sortBy === "plays" ? "plays" : "minutes"] || [];
  if (!items.length) return false;
  const top = metricOf(items[0]) || 1;
  const bar = (e) => `<div class="chart-bar-track x-bar"><div class="chart-bar" style="width:${Math.max(2, Math.round((metricOf(e) / top) * 100))}%"></div></div>`;
  const rows = items.map((e, i) => {
    const href = kind.href ? kind.href(e, period === "all" ? "all" : period) : null;
    const tag = href ? "a" : "div", attrs = href ? ` href="${esc(href)}"` : "";
    if (kind.hero && i === 0) {
      const share = total.ms > 0 ? Math.round((e.ms / total.ms) * 100) : 0;
      return `<${tag} class="list-row x-row x-hero animate-in"${attrs}>
        ${art(e.name, e.name, "x-art-hero")}
        <div class="x-hero-main"><span class="x-hero-kicker"><span class="rank">1</span> Most played</span>
          <span class="x-hero-name">${esc(e.name)}</span>
          <span class="x-hero-sub">${num(e.plays)} play${e.plays === 1 ? "" : "s"}${share ? ` · ${share}% of your listening` : ""}</span></div>
        <div class="x-hero-num"><span class="x-big tabular-nums">${num(sortBy === "plays" ? e.plays : min(e.ms))}</span><span class="x-unit">${sortBy === "plays" ? "plays" : "min"}</span></div>
        ${bar(e)}</${tag}>`;
    }
    const thumb = kind.strip ? "" : art(e.id || e.name, e.name, "x-art-sm");
    return `<${tag} class="list-row x-row animate-in${thumb ? " has-art" : ""}"${attrs}>
      ${thumb}<div class="x-row-body">
      <div class="x-row-top"><span class="x-name"><span class="rank">${i + 1}</span><span class="x-name-text" title="${esc(e.name)}">${esc(e.name)}</span></span>${href ? CHEVRON : ""}</div>
      <div class="x-row-sub">${e.sub ? `<span class="x-sub">${esc(e.sub)}</span>` : "<span></span>"}<span class="x-meta tabular-nums">${meta(e)}</span></div>
      ${bar(e)}</div></${tag}>`;
  }).join("");
  el.classList.toggle("x-strip", !!kind.strip);
  el.innerHTML = rows;
  return true;
}

/** Most libraries tag only some tracks: say how much of the period the genre list is based on when that is a minority. */
function renderGenreNote(cov) {
  const el = $("genres-note");
  if (!el) return;
  const partial = cov && cov.plays > 0 && cov.plays < cov.of * 0.5;
  el.hidden = !partial;
  el.textContent = partial ? `Based on the ${num(cov.plays)} of ${num(cov.of)} plays that carry a genre tag.` : "";
}

function card(cls, label, body) { return `<div class="card x-card ${cls}"><div class="stat-label">${esc(label)}</div>${body}</div>`; }

function renderHighlights(data) {
  const box = $("highlights"), total = data.total;
  if (!box) return;
  if (!total.plays) { box.hidden = true; box.innerHTML = ""; return; }
  const a = data.artist, song = a?.song, album = a?.album;
  const p = period === "all" ? "all" : period;
  const link = (type, id, text) => `<a class="x-link" href="${esc(detailHref(type, id, p))}">${esc(text)}</a>`;

  const artistCard = a ? card("x-artist", "Artist of the period", `
      <div class="x-artist-head">${art(a.name, a.name, "x-art-lg")}
        <div class="x-artist-main"><div class="x-artist-name">${link("artist", a.name, a.name)}</div>
          <div class="x-artist-min tabular-nums"><strong>${num(min(a.ms))}</strong> min · ${num(a.plays)} plays</div></div></div>
      <dl class="x-facts">
        ${song ? `<div><dt>Top song</dt><dd>${link("track", song.id, song.name)}<small>${num(song.plays)} plays</small></dd></div>` : ""}
        ${album ? `<div><dt>Top album</dt><dd>${link("album", album.id, album.name)}<small>${num(min(album.ms))} min</small></dd></div>` : ""}
      </dl>`) : "";

  // Obsession: the track with the most plays within one (UTC) day (null when nothing was played twice in a day).
  const ob = data.obsession;
  const obsessionCard = card("x-obsession", "Your obsession", ob ? `
      <div class="x-obs-title">${link("track", ob.id, ob.title)}</div>
      <div class="x-obs-sub">${esc(ob.artist || "")}</div>
      <div class="x-obs-num tabular-nums"><strong>${ob.n}</strong> plays in one day <small>${fmtDayLong(ob.day)}</small></div>`
    : `<div class="x-empty">No song was played more than once in a single day in this period.</div>`);

  // Comparison vs the previous period.
  const prev = data.previous;
  let cmp;
  if (!prev) cmp = `<div class="x-empty">“All time” has no earlier period to compare against. Pick a year, month or week.</div>`;
  else if (!prev.plays) cmp = `<div class="x-empty">No plays in ${esc(prev.label)}, so there is nothing to compare against yet.</div>`;
  else {
    const dm = fmtDelta(min(total.ms), min(prev.ms), "min"), dp = fmtDelta(total.plays, prev.plays, "play");
    const row = (k, d, detail) => `<div class="x-delta ${d.dir}"><span class="x-delta-k">${k}</span><strong class="tabular-nums">${d.dir === "flat" ? "" : '<i class="x-arrow" aria-hidden="true"></i>'}${d.text}</strong><small>${detail}</small></div>`;
    cmp = `<div class="x-deltas">
        ${row("Listening time", dm, `${num(min(total.ms))} vs ${num(min(prev.ms))} min in ${esc(prev.label)}`)}
        ${row("Plays", dp, `${num(total.plays)} vs ${num(prev.plays)} in ${esc(prev.label)}`)}</div>`;
  }
  box.innerHTML = artistCard + obsessionCard + card("x-compare", "Compared with the previous period", cmp);
  box.hidden = false;
}

// A month or week is too narrow for a month-by-month timeline (one bar, eleven empty rows), so it shows its days.
function renderTimelineForPeriod(data) {
  const el = $("timeline"), desc = document.querySelector("#timeline-card .card-description"), title = document.querySelector("#timeline-card .card-title");
  if (!el) return;
  const range = /^\d{4}-(\d{2}|W\d{2})$/.test(period) ? periodRange(period) : null;
  if (desc) desc.textContent = range ? "Minutes listened per day" : "Minutes listened per month";
  if (title) title.textContent = range ? "Daily Timeline" : "Listening Timeline";
  if (!range || !data.days) return; // app.js already rendered the month list / empty state
  const days = daySeries(range, Object.entries(data.days).map(([day, minutes]) => ({ playedAt: Date.parse(day) / 1000, minutes })));
  if (!days.some((d) => d.mins > 0)) return;
  const items = days.map((d) => ({ label: d.label, mins: d.mins, title: `${fmtDayKey(d.day)} — ${Math.round(d.mins)} min` }));
  el.innerHTML = dayChartHtml(items, items.length > 10 ? 5 : 1);
}

// ── Wiring ──────────────────────────────────────────────────────────────
const activeBtnPeriod = () => document.querySelector("#filter-bar .filter-btn.active")?.dataset.period || "all";
const appRendered = () => { const el = $("top-artists-list"); return el && !el.querySelector(".skeleton") && el.firstElementChild && !el.firstElementChild.classList.contains("x-row"); };

let running = false, again = false;
async function refresh() {
  if (running) { again = true; return; }
  running = true;
  try {
    const ys = $("your-stats");
    if (!ys || ys.hidden) return; // visibility is owned by app.js (the hidden attribute); we only read it
    // First render after load: honour ?period= from the URL once, via app.js's own buttons.
    const want = urlApplied ? null : new URLSearchParams(location.search).get("period");
    const deepLink = want && want !== activeBtnPeriod() && /^(\d{4}|\d{4}-\d{2}|\d{4}-W\d{2})$/.test(want);
    const target = activeBtnPeriod();
    // Periods and the period's aggregates are two small requests, made together (no raw records are ever fetched).
    const [havePeriods, data] = await Promise.all([ensurePeriods(), deepLink ? null : getHighlights(target)]);
    if (!havePeriods) return;
    if (!urlApplied) {
      urlApplied = true;
      if (deepLink) { buildControls(); choose(want); return; }
    }
    if (!data || activeBtnPeriod() !== target) return; // failed, or the period moved on (the observer re-runs us)
    selected = period = target;
    renderHighlights(data);
    renderTimelineForPeriod(data);
    for (const id of Object.keys(KINDS)) renderList(id, data);
    renderGenreNote(data.genreCoverage);
    syncUrl(selected);
    buildControls();
    const hint = $("empty-hint"), banner = $("empty-banner");
    if (hint) hint.hidden = !banner || banner.hidden;
  } finally { running = false; if (again) { again = false; schedule(); } }
}
let timer = 0;
function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 30); }

// Sort toggle
document.querySelectorAll(".sort-toggle [data-sort]").forEach((b) => b.addEventListener("click", () => {
  sortBy = b.dataset.sort === "plays" ? "plays" : "minutes";
  document.querySelectorAll(".sort-toggle [data-sort]").forEach((x) => { x.setAttribute("aria-pressed", String(x === b)); x.classList.toggle("active", x === b); });
  refresh();
}));

// Re-run whenever app.js (re)renders lists, flips the filter bar, or reveals #your-stats.
const obs = new MutationObserver((muts) => {
  for (const m of muts) {
    const t = m.target;
    if (t.id === "top-artists-list" || t.closest?.("#top-artists-list")) { if (appRendered()) return schedule(); continue; }
    return schedule();
  }
});
for (const id of ["top-artists-list", "filter-bar", "empty-banner"]) { const el = $(id); if (el) obs.observe(el, { childList: true, attributes: id !== "top-artists-list", attributeFilter: id === "top-artists-list" ? undefined : ["class", "hidden"], subtree: id === "filter-bar" }); }
const ys = $("your-stats");
if (ys) obs.observe(ys, { attributes: true, attributeFilter: ["hidden"] });
schedule();
