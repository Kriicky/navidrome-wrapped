// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * app.js — stats dashboard logic
 *
 * Endpoints used:
 *   GET /api/users                 → all-users overview (server totals + cards)
 *   GET /api/snapshots             → find this user's snapshot keys
 *   GET /api/stats/<user>/:period  → wrapped/stats JSON for the signed-in user
 *   GET /api/users/<user>/periods  → available period filter buttons
 *
 * The dashboard is an ALL-USERS overview (loadOverview renders server totals
 * + one card per user). "Use my stats" on a card:
 *   - login required (default): opens an inline sign-in form, POSTs /api/login (HttpOnly session
 *     cookie), then reveals the single-user dashboard. GET /api/session on load says who is signed in.
 *   - login off (REQUIRE_LOGIN=0): picks that user straight away.
 * localStorage 'nw-user' only remembers a *preferred* username (prefill); it never grants access.
 * The #your-stats `hidden` attribute is owned here (setStatsVisible); extras.js only reads it.
 *
 * Renders for the signed-in user:
 *   - Summary stat cards (total plays, total minutes, streak, first play)
 *   - Top artists / albums / tracks / genres
 *   - Hour + weekday histograms
 *   - Monthly timeline
 *   - New artists discovered
 *   - JSON export button
 *
 * Also handles dark mode toggle and period filter buttons.
 */

import { detailHref, initDetailRouter, ensureDetailCss } from "/detail.js";
import { fmtDate, fmtDuration, timelineHtml } from "/format.js";
import { getSession, login, logout, preferredUser, rememberUser } from "/auth.js";

// ── All-users overview ────────────────────────────────────────────────────────
// Fetches /api/users and renders: server totals + one card per user.
// "Use my stats" opens an inline sign-in (login required) or picks the user directly (login off),
// then reveals "your stats" below.

/** Server auth mode + the user the server session (or, with login off, the picker) says we are. */
let loginRequired = true;

/** Usernames the server currently knows about (populated by loadOverview). */
let knownUsers = null;

async function loadOverview() {
  try {
    const res = await fetch("/api/users");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    knownUsers = new Set(data.users.map(u => u.username));

    // PUBLIC_STATS=0 and signed out: the server sends no names or numbers. Offer just the sign-in form.
    if (data.restricted) {
      const totals = document.getElementById("server-totals");
      if (totals) { totals.style.display = "none"; totals.setAttribute("aria-busy", "false"); }
      const g = document.getElementById("user-grid");
      if (g) {
        g.innerHTML = `<div class="card">${emptyState("Sign in to see your listening", "This server keeps its listening stats private. Sign in with your Navidrome account.")}<div class="flex gap-2" style="margin-top:0.75rem"><button class="btn btn-primary btn-sm" data-sign-in="">Sign in</button></div></div>`;
        g.querySelector("[data-sign-in]")?.addEventListener("click", () => openSignin(""));
      }
      return;
    }

    // Server totals
    const totalsBox = document.getElementById("server-totals");
    if (totalsBox) totalsBox.style.display = "";
    setCard("total-users", "Users", String(data.totals.users), { to: data.totals.users });
    setCard("total-plays", "Total Plays", data.totals.plays.toLocaleString(), { to: data.totals.plays });
    setCard("total-time", "Total Listening", fmtDuration(data.totals.minutes), { to: data.totals.minutes, fmt: fmtDuration });

    // Per-user cards
    const grid = document.getElementById("user-grid");
    if (!grid) return;
    if (data.users.length === 0) {
      grid.innerHTML = `<div class="card">${emptyState("No listeners yet", "Play some tracks and the plugin will start pushing events.")}</div>`;
      return;
    }
    grid.innerHTML = data.users.map(u => {
      const isMe = u.username === currentUser;
      return `
      <div class="card user-card${isMe ? " user-card-active" : ""}" data-user="${esc(u.username)}">
        <div class="flex items-center justify-between mb-2 gap-3">
          <span class="flex items-center gap-3">
            <span class="avatar" aria-hidden="true">${esc(u.username.charAt(0))}</span>
            <span class="font-semibold text-lg">${esc(u.username)}</span>
          </span>
          ${isMe ? '<span class="badge badge-you">you</span>' : ""}
        </div>
        <div class="text-sm text-muted" style="margin-bottom:0.75rem">
          ${u.plays.toLocaleString()} play${u.plays !== 1 ? "s" : ""} · ${formatMinutes(u.minutes)}${u.topArtist ? ` · top: ${esc(u.topArtist)}` : ""}
        </div>
        <div class="flex gap-2">
          <a href="/wrapped/${encodeURIComponent(u.username)}" class="btn btn-primary btn-sm">View Wrapped →</a>
          <button class="btn btn-ghost btn-sm" data-sign-in="${esc(u.username)}" aria-pressed="${isMe}">${isMe ? "Using my stats" : "Use my stats"}</button>
        </div>
      </div>`;
    }).join("");

    // Sign-in is only via the real "Use my stats" button (no role=button on the card,
    // so the link/button inside aren't nested interactive content).
    grid.querySelectorAll("[data-sign-in]").forEach(btn => {
      btn.addEventListener("click", () => chooseUser(btn.dataset.signIn));
    });
  } catch (e) {
    console.error("[dashboard] overview error:", e);
  }
}

/** "Use my stats" on a user card. */
function chooseUser(user) {
  if (!loginRequired) return startSession(user); // open mode: frictionless
  if (user === currentUser) { document.getElementById("your-stats")?.scrollIntoView({ block: "start" }); return; }
  openSignin(user);
}

/** Make `user` the active dashboard user (server session established, or login is off) and show their stats. */
function startSession(user) {
  currentUser = user;
  rememberUser(user); // preferred username for prefilling only
  closeSignin();
  setStatsVisible(true);
  renderPeriodFilters(user).then(() => load("auto"));
  loadOverview(); // refresh the "you" badge + card highlight
}

/** Hide personal stats and wipe their DOM; the overview stays. */
async function signOut() {
  if (loginRequired) await logout();
  currentUser = null;
  _cachedData = null;
  setStatsVisible(false);
  for (const id of ["top-artists-list", "top-albums-list", "top-tracks-list", "top-genres-list", "highlights", "hour-histogram", "weekday-histogram", "timeline", "new-artists-list"]) {
    const el = document.getElementById(id); if (el) el.innerHTML = "";
  }
  currentPeriod = "all";
  const note = document.getElementById("period-note"); if (note) note.hidden = true;
  loadOverview();
  document.getElementById("user-grid")?.querySelector("[data-sign-in]")?.focus();
}
document.getElementById("signout-btn")?.addEventListener("click", signOut);

// ── Inline sign-in form ───────────────────────────────────────────────────────
const signinBox = () => document.getElementById("dash-signin");
const setSigninError = msg => { const e = document.getElementById("dash-login-error"); if (e) e.textContent = msg || ""; };

function openSignin(prefill) {
  const box = signinBox(); if (!box) return;
  const u = document.getElementById("dash-login-username"), pw = document.getElementById("dash-login-password");
  if (u) u.value = prefill || preferredUser() || "";
  if (pw) pw.value = "";
  setSigninError("");
  box.hidden = false;
  box.scrollIntoView({ block: "nearest" });
  (prefill ? pw : u)?.focus();
}
function closeSignin() { const b = signinBox(); if (b) b.hidden = true; setSigninError(""); }

document.getElementById("dash-login-cancel")?.addEventListener("click", () => {
  closeSignin();
  document.querySelector("[data-sign-in]")?.focus();
});
signinBox()?.addEventListener("keydown", e => { if (e.key === "Escape") document.getElementById("dash-login-cancel")?.click(); });
document.getElementById("dash-login-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  const btn = document.getElementById("dash-login-submit");
  const username = document.getElementById("dash-login-username").value.trim();
  const pw = document.getElementById("dash-login-password");
  setSigninError("");
  if (btn) btn.disabled = true;
  const r = await login(username, pw.value);
  if (btn) btn.disabled = false;
  if (r.ok) { pw.value = ""; startSession(r.user); return; }
  pw.value = "";
  setSigninError(r.error);
  pw.focus();
});

// ── cn() — Tailwind-style class merging ─────────────────────────────────────
// Mirrors shadcn/ui's cn() utility. Joins truthy class strings, deduplicating.
function cn(...classes) {
  return classes.filter(Boolean).join(" ");
}

// ── Theme toggle ─────────────────────────────────────────────────────────────
const themeBtn = document.getElementById("theme-toggle");
if (themeBtn) {
  // Dark is the default; only an explicit saved "light" opts out.
  const root = document.documentElement;
  const apply = isDark => {
    root.classList.toggle("dark", isDark);
    root.classList.toggle("light", !isDark);
    themeBtn.setAttribute("aria-pressed", String(isDark));
  };
  apply(localStorage.getItem("nw-theme") !== "light");
  themeBtn.addEventListener("click", () => {
    const isDark = !root.classList.contains("dark");
    apply(isDark);
    localStorage.setItem("nw-theme", isDark ? "dark" : "light");
  });
}

// ── Period filter ────────────────────────────────────────────────────────────
let currentPeriod = "all";
let currentUser = null; // signed-in user: from GET /api/session (login required) or the picker (login off). Never from localStorage alone.

/** The ONE place that shows/hides personal stats: the `hidden` attribute on #your-stats (extras.js only reads it). */
function setStatsVisible(show) {
  const yourStats = document.getElementById("your-stats");
  if (yourStats) yourStats.hidden = !show;
  const badge = document.getElementById("your-stats-user");
  if (badge) badge.textContent = show ? currentUser : "";
  const who = document.getElementById("whoami"), out = document.getElementById("signout-btn");
  if (who) who.hidden = !show;
  if (out) out.hidden = !show;
  const name = document.getElementById("whoami-user");
  if (name) name.textContent = show ? currentUser : "";
}
/** A period with nothing played: stats cards show zeros, charts get one intentional empty state. */
function setEmptyMode(empty) {
  const yourStats = document.getElementById("your-stats");
  if (yourStats) yourStats.dataset.empty = String(empty);
  const banner = document.getElementById("empty-banner");
  if (!banner) return;
  banner.hidden = !empty;
  banner.innerHTML = empty
    ? emptyState("No plays in this period yet", "0 plays · 0 minutes. Play something in Navidrome and this page fills in, or try another period above.")
    : "";
}

function renderAll(statsData) {
  linkPeriod = currentPeriod;
  setEmptyMode(!(statsData.totalPlays > 0));
  renderSummaryCards(statsData);
  renderTopList("top-artists-list", statsData.topArtists, "name", null, it => detailHref("artist", it.name, linkPeriod));
  renderTopList("top-albums-list", statsData.topAlbums, "name", "artist", it => detailHref("album", it.albumId || it.name, linkPeriod));
  renderTopList("top-tracks-list", statsData.topTracks, "title", "artist", it => it.trackId ? detailHref("track", it.trackId, linkPeriod) : null);
  renderTopList("top-genres-list", statsData.topGenres, "name");
  renderHourHistogram(statsData.hourHistogram);
  renderWeekdayHistogram(statsData.weekdayHistogram);
  renderTimeline(statsData.minutesByMonth);
  renderNewArtists(statsData.newArtists);
}

function renderSummaryCards(data) {
  const totalPlays = data.totalPlays || 0;
  const totalMinutes = (data.totalListeningMs || 0) / 60000;
  const streak = data.longestStreakDays || 0;
  const firstPlay = data.firstPlayOfPeriod;

  setCard("card-total", "Total Plays", totalPlays.toLocaleString(), { to: totalPlays });
  setCard("card-artists", "Listening Time", fmtDuration(totalMinutes), { to: totalMinutes, fmt: fmtDuration }); // days past 24h: "31d 7h" fits the card and matches the story
  setCard("card-streak", "Longest Streak", `${streak} day${streak !== 1 ? "s" : ""}`,
    { to: streak, fmt: n => `${n} day${n !== 1 ? "s" : ""}` });

  if (firstPlay) {
    setCard("card-first", "First Play", firstPlay.title, null, true, fmtDate(firstPlay.playedAt));
  } else {
    setCard("card-first", "First Play", "—", null, true);
  }
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Render a stat card. `count` ({ to, fmt }) animates the number up from 0 on
 * load (skipped under prefers-reduced-motion); `small` is for long text values.
 */
function setCard(id, label, value, count, small, note) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = cn(
    `<div class="stat-label">${esc(label)}</div>`,
    `<div class="${cn("stat-value", "tabular-nums", small && "stat-value-sm")}">${esc(value)}</div>`,
    note ? `<div class="stat-note tabular-nums">${esc(note)}</div>` : ""
  );
  if (count && Number.isFinite(count.to) && count.to > 0 && !reducedMotion()) {
    countUp(el.querySelector(".stat-value"), count.to, count.fmt || (n => n.toLocaleString()));
  }
}

/** Ease-out count-up from 0 to `to`; always lands on the exact final text. */
function countUp(el, to, fmt, ms = 900) {
  const start = performance.now();
  const tick = now => {
    const t = Math.min((now - start) / ms, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = fmt(t < 1 ? Math.round(to * eased) : to);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Friendly empty state with a CSS-only spinning-disc glyph. */
function emptyState(title, hint) {
  return `<div class="empty-state"><span class="empty-disc" aria-hidden="true"></span><div><strong>${esc(title)}</strong>${esc(hint)}</div></div>`;
}

const CHEVRON = `<svg class="dv-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

/** Period the dashboard lists were computed for; detail links carry it so the numbers line up. */
let linkPeriod = "all";

/** `hrefFor(item)` → "#/artist/…" makes the row a real link with a chevron; null/absent → plain row. */
function renderTopList(containerId, items, nameKey, subtitleKey, hrefFor) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!items || items.length === 0) {
    el.innerHTML = emptyState("Nothing here yet", "No plays in this period. Try a wider range.");
    return;
  }
  const max = items[0]?.plays || 1;
  el.innerHTML = items.slice(0, 10).map((item, i) => {
    const name = esc(item[nameKey] || "");
    const sub = subtitleKey ? esc(item[subtitleKey] || "") : "";
    const pct = Math.round((item.plays / max) * 100);
    const href = hrefFor ? hrefFor(item) : null;
    const inner = `
        <div class="flex justify-between items-center mb-1 list-row-top">
          <span class="text-sm font-medium"><span class="rank">${i + 1}</span> ${name}</span>
          <span class="text-xs text-muted tabular-nums">${esc(item.plays)} play${item.plays !== 1 ? "s" : ""}${href ? CHEVRON : ""}</span>
        </div>
        ${sub ? `<div class="text-xs text-muted">${sub}</div>` : ""}
        <div class="chart-bar-track" style="margin-top:4px">
          <div class="chart-bar" style="width:${pct}%"></div>
        </div>`;
    return href
      ? `<a class="list-row animate-in" style="margin-bottom:0.75rem" href="${esc(href)}">${inner}</a>`
      : `<div style="margin-bottom:0.75rem" class="animate-in">${inner}</div>`;
  }).join("");
}

function renderHourHistogram(histogram) {
  const el = document.getElementById("hour-histogram");
  if (!el || !histogram) return;
  el.classList.toggle("is-empty", !histogram.some(n => n > 0));
  if (!histogram.some(n => n > 0)) { el.innerHTML = emptyState("No listening hours yet", "Bars appear once you have plays."); return; }
  const max = Math.max(...histogram, 1);
  const peak = Math.max(...histogram) > 0 ? histogram.indexOf(Math.max(...histogram)) : -1;
  el.innerHTML = histogram.map((count, h) => {
    const pct = Math.round((count / max) * 100);
    const label = h % 4 === 0 ? String(h) : "";
    const isPeak = h === peak;
    return `
      <div class="hour-col" title="${h}:00 — ${esc(count)} plays">
        <div class="${cn("hour-bar", isPeak && "peak")}" style="--i:${h};height:${Math.max(pct, 2)}%"${isPeak ? ` data-label="Peak ${h}:00"` : ""}></div>
        <div class="hour-axis">${label}</div>
      </div>`;
  }).join("");
}

function renderWeekdayHistogram(histogram) {
  const el = document.getElementById("weekday-histogram");
  if (!el || !histogram) return;
  if (!histogram.some(n => n > 0)) { el.innerHTML = emptyState("No busy days yet", "Day-of-week bars appear once you have plays."); return; }
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const max = Math.max(...histogram, 1);
  const peak = Math.max(...histogram) > 0 ? histogram.indexOf(Math.max(...histogram)) : -1;
  el.innerHTML = histogram.map((count, i) => {
    const pct = Math.round((count / max) * 100);
    return `
      <div class="${cn("weekday-row", i === peak && "peak")}" title="${days[i]} — ${esc(count)} plays">
        <div class="weekday-label">${days[i]}</div>
        <div class="weekday-bar-track">
          <div class="weekday-bar-fill" style="--i:${i};width:${pct}%"></div>
        </div>
        <div class="text-xs tabular-nums" style="color:var(--muted-foreground);min-width:3rem;text-align:right">${esc(count)}</div>
      </div>`;
  }).join("");
}

function renderTimeline(minutesByMonth) {
  const el = document.getElementById("timeline");
  if (!el) return;
  if (!minutesByMonth || !minutesByMonth.some(n => n > 0)) { el.innerHTML = emptyState("Nothing on the timeline yet", "Monthly minutes show up after your first plays."); return; }
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  el.innerHTML = timelineHtml(minutesByMonth.map((mins, i) => ({ label: months[i], mins })));
}

function renderNewArtists(newArtists) {
  const el = document.getElementById("new-artists-list");
  if (!el) return;
  if (!newArtists || newArtists.length === 0) {
    el.innerHTML = emptyState("No new faces", "No new artists in this period.");
    return;
  }
  el.innerHTML = newArtists.slice(0, 20).map(a => {
    return `
      <div class="flex items-center gap-3 py-1 animate-in">
        <span class="badge">${esc(a.name)}</span>
        <span class="text-xs text-muted">first played ${fmtDate(a.firstPlayAt)}</span>
      </div>`;
  }).join("");
}

// ── Export ────────────────────────────────────────────────────────────────────
const exportBtn = document.getElementById("export-json");
let _cachedData = null;

if (exportBtn) {
  exportBtn.addEventListener("click", () => {
    if (!_cachedData) return;
    const blob = new Blob([JSON.stringify(_cachedData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `navidrome-wrapped-${String(currentUser || "user").replace(/[^A-Za-z0-9]/g, "-")}-${String(currentPeriod).replace(/[^A-Za-z0-9]/g, "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });
}

// ── Fetch + render ────────────────────────────────────────────────────────────

/** Snapshot kind this dashboard renders from (the "wrapped" reports). */
const wrapKind = "wrapped";

/** Mark the filter button for the active period. */
function syncFilterButtons() {
  // A period chosen from the records (no snapshot, so no button from /periods) still needs its own button:
  // the buttons are the shared "which period is active" state that extras.js reads.
  const bar = document.getElementById("filter-bar");
  if (bar && currentPeriod && !bar.querySelector(`.filter-btn[data-period="${CSS.escape(currentPeriod)}"]`)) {
    const b = document.createElement("button");
    b.className = "filter-btn"; b.dataset.period = currentPeriod; b.dataset.computed = "1"; b.textContent = periodLabel(currentPeriod);
    b.addEventListener("click", () => load(b.dataset.period));
    bar.appendChild(b);
  }
  document.querySelectorAll(".filter-btn").forEach(btn => btn.classList.toggle("active", btn.dataset.period === currentPeriod));
}

let loadSeq = 0; // a newer load() supersedes an older one still in flight

// extras.js's period dropdowns ask for any period that has records (snapshot or not).
document.addEventListener("nw:period", (e) => { if (typeof e.detail === "string") load(e.detail); });

/** period: "all" | YYYY | YYYY-MM | YYYY-Www | "auto" (= newest year snapshot, else the newest year with records, else "all"). The resolved period is
 *  stored in currentPeriod and is the single period every card/link/compare uses (the active filter button). */
async function load(period) {
  if (!currentUser) return; // not signed in yet — nothing to load
  const user0 = currentUser;
  const seq = ++loadSeq;
  showSkeletons(true);

  try {
    const res = await fetch("/api/snapshots");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const keys = await res.json();
    if (user0 !== currentUser) return; // signed out / switched while loading

    const mine = keys.filter(k => k.user === currentUser && k.kind === "wrapped");
    const years = mine.filter(k => /^\d{4}$/.test(k.period)).sort((a, b) => b.period.localeCompare(a.period));
    if (period === "auto") {
      period = years[0]?.period || "";
      if (!period) { // no snapshots: the newest year that has records, else "all"
        period = "all";
        const r = await fetch(`/api/summary/${encodeURIComponent(currentUser)}/all`);
        if (r.ok) {
          const all = await r.json();
          if (all.recordCount > 0 && all.lastRecordAt) period = String(new Date(all.lastRecordAt * 1000).getFullYear());
        }
        if (user0 !== currentUser || seq !== loadSeq) return;
      }
    }
    currentPeriod = period;
    syncFilterButtons();

    // "all" has no snapshot of its own, so the server computes it on demand from the stored records
    // (/api/summary). A bounded period with no snapshot falls back to the same endpoint.
    const targetSnap = period === "all" ? null : mine.find(k => k.period === period);
    let data = null;
    if (targetSnap) {
      const statsRes = await fetch(`/api/stats/${encodeURIComponent(targetSnap.user)}/${encodeURIComponent(targetSnap.period)}`);
      if (!statsRes.ok) throw new Error(`HTTP ${statsRes.status}`);
      const statsMap = await statsRes.json();
      data = statsMap[wrapKind] || statsMap["wrapped"] || Object.values(statsMap)[0];
    } else {
      const sumRes = await fetch(`/api/summary/${encodeURIComponent(currentUser)}/${encodeURIComponent(period)}`);
      if (!sumRes.ok) throw new Error(`HTTP ${sumRes.status}`);
      data = await sumRes.json();
    }
    if (user0 !== currentUser || seq !== loadSeq) return;
    if (!data || (!targetSnap && !(data.recordCount > 0))) { renderEmpty(); return; }

    if (user0 !== currentUser || seq !== loadSeq) return;
    _cachedData = data;
    renderAll(data);
    renderPeriodNote(data);
  } catch (e) {
    if (seq !== loadSeq) return;
    console.error("[dashboard] load error:", e);
    renderError(e.message);
  } finally {
    if (seq === loadSeq) showSkeletons(false);
  }
}

/** Subtle scope line for computed periods: the records are capped, so "all time" means "all we still hold". */
function renderPeriodNote(data) {
  const el = document.getElementById("period-note");
  if (!el) return;
  const since = data.computed && data.period === "all" && data.firstRecordAt
    ? fmtDate(data.firstRecordAt)
    : null;
  el.hidden = !since;
  el.textContent = since
    ? `Since ${since}${data.recordsCapped ? " (the newest records only; older plays were pruned)" : ""}.`
    : "";
}

function renderEmpty() {
  const note = document.getElementById("period-note"); if (note) note.hidden = true;
  setEmptyMode(true);
  renderSummaryCards({});
  for (const id of ["top-artists-list", "top-albums-list", "top-tracks-list", "top-genres-list"]) {
    document.getElementById(id).innerHTML = emptyState("No data yet", "Play some tracks and wait for the plugin to push a snapshot.");
  }
  renderHourHistogram(new Array(24).fill(0));
  renderWeekdayHistogram(new Array(7).fill(0));
  renderTimeline(null);
  renderNewArtists([]);
}

function renderError(msg) {
  document.getElementById("main").insertAdjacentHTML("afterbegin",
    `<div class="card" style="border-color:var(--destructive);color:var(--destructive)">
      <div class="font-semibold">Load error</div>
      <div class="text-sm mt-1">${esc(msg)}</div>
    </div>`);
}

function showSkeletons(show) {
  // First paint uses the .skeleton placeholders in index.html; on later period
  // switches the previous numbers pulse (.is-loading) until the new ones land.
  const ys = document.getElementById("your-stats");
  if (ys) { ys.classList.toggle("is-loading", show); ys.setAttribute("aria-busy", String(show)); }
  document.getElementById("server-totals")?.setAttribute("aria-busy", "false");
}

// ── Utility ───────────────────────────────────────────────────────────────────
function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatMinutes(mins) {
  if (!(mins > 0)) return "0m";
  if (mins < 1) return "<1m";
  if (mins < 10) return `${Math.round(mins * 10) / 10}m`;
  const total = Math.round(mins);
  if (total < 60) return `${total}m`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

// ── Filter button wiring ──────────────────────────────────────────────────────
// (Re)wire all .filter-btn elements to load() their period. Called on init for
// the static buttons in index.html, and again whenever renderPeriodFilters()
// replaces the button set with data-driven ones.
function wireFilterButtons() {
  // Only the dashboard's period buttons: the detail view reuses .filter-btn for its own controls (data-dv-*).
  document.querySelectorAll(".filter-btn[data-period]").forEach(btn => {
    btn.addEventListener("click", () => load(btn.dataset.period));
  });
}
wireFilterButtons();

// ── Dynamic period filter buttons ─────────────────────────────────────────────
// After sign-in, fetch /api/users/<user>/periods and render a filter button per
// returned period. "All time" is always present (server-side snapshots may not
// cover every period the user has played in). Falls back to the static buttons
// already in index.html if the fetch fails or returns nothing.

/** Pretty labels for known period shapes: YYYY-Www → "Week 49", YYYY-MM → "December". */
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

function periodLabel(period) {
  const week = period.match(/^(\d{4})-W(\d{1,2})$/);
  if (week) return `Week ${parseInt(week[2], 10)}`;
  const month = period.match(/^(\d{4})-(\d{2})$/);
  if (month) return MONTHS[parseInt(month[2], 10) - 1] || period;
  return period; // YYYY or anything unrecognized: show as-is
}

async function renderPeriodFilters(user) {
  const bar = document.getElementById("filter-bar");
  if (!bar) return;
  try {
    const res = await fetch(`/api/users/${encodeURIComponent(user)}/periods`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const periods = Array.isArray(data.periods) ? data.periods.filter(p => p && p !== "all" && p !== "all-time") : [];
    // Dedupe (server already sorts desc) and keep "All time" pinned first.
    const unique = [...new Set(periods)];
    if (unique.length === 0) return; // keep static buttons
    bar.innerHTML =
      `<button class="filter-btn active" data-period="all">All time</button>` +
      unique.map(p => `<button class="filter-btn" data-period="${esc(p)}">${esc(periodLabel(p))}</button>`).join("");
    wireFilterButtons();
    syncFilterButtons();
  } catch (e) {
    console.error("[dashboard] period filter fetch error:", e);
    // Static fallback buttons remain — acceptable.
  }
}

// ── Initial load ──────────────────────────────────────────────────────────────

// The server session decides who is signed in. With login off, a remembered preferred user is
// honoured only if the server still knows them (ghost-user check).
async function init() {
  ensureDetailCss();
  initDetailRouter(); // deep links: #/artist/<id>?period=… (works signed-out: shows a sign-in prompt)
  const session = await getSession();
  loginRequired = session.loginRequired;
  currentUser = session.user;
  if (!loginRequired && !currentUser) currentUser = preferredUser(); // validated below
  await loadOverview(); // sets knownUsers
  if (!currentUser) return;
  if (!loginRequired && knownUsers && !knownUsers.has(currentUser)) {
    currentUser = null; // ghost user
    rememberUser(null);
    await loadOverview();
    return; // #your-stats stays hidden
  }
  if (loginRequired) rememberUser(currentUser);
  setStatsVisible(true);
  await renderPeriodFilters(currentUser);
  load("auto");
}

init();
