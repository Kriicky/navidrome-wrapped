// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * calendar.js — listening calendar on the dashboard: a weeks × weekdays year grid (Monday first, local days),
 * month + weekday labels, legend, streak/busiest summary, hover/focus/tap tooltip, and a click-through to that
 * day's top tracks and artists. Data: GET /api/calendar/<user>?year= and /api/day/<user>/<date>.
 * It follows app.js: shown while #your-stats is visible, user read from #your-stats-user.
 */
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WD = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const num = (n) => Math.round(n || 0).toLocaleString("en-US");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const parse = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const key = (dt) => dt.toISOString().slice(0, 10);
const longDate = (k) => { const dt = parse(k); return `${WD[(dt.getUTCDay() + 6) % 7]}, ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`; };
const shortDate = (k) => { const dt = parse(k); return `${MON[dt.getUTCMonth()]} ${dt.getUTCDate()}`; };
export const fmtMin = (m) => m < 1 ? (m > 0 ? "<1 min" : "0 min") : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`;
const plural = (n, w) => `${num(n)} ${w}${n === 1 ? "" : "s"}`;

/** Level 0-4 per day: quartile thresholds over the year's non-empty days, so one binge day doesn't flatten the rest. */
export function levels(days) {
  const sorted = days.map((d) => d.plays).sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  const t = [q(0.25), q(0.5), q(0.75)];
  const m = new Map();
  for (const d of days) m.set(d.date, d.plays <= t[0] ? 1 : d.plays <= t[1] ? 2 : d.plays <= t[2] ? 3 : 4);
  return m;
}

let user = null, year = null, data = null, selected = null, seq = 0;
const card = $("calendar-card");
let tip = null;

async function load(y) {
  const my = ++seq;
  const u = user;
  const box = $("cal-body");
  try {
    const r = await fetch(`/api/calendar/${enc(u)}${y ? `?year=${y}` : ""}`, { credentials: "same-origin" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if (my !== seq || u !== user) return;
    data = d; year = d.year; selected = null;
    render();
  } catch (e) {
    if (my === seq) box.innerHTML = `<p class="cal-empty">The calendar could not be loaded.</p>`;
  }
}

function render() {
  const box = $("cal-body");
  const { days, summary: s, years } = data;
  const have = new Set(years); have.add(year);
  const yrs = [...have].sort((a, b) => b - a);
  const lv = levels(days), byDate = new Map(days.map((d) => [d.date, d]));
  const todayKey = new Date().toLocaleDateString("en-CA");

  // Grid: columns = Monday-start weeks of the year; col 1 = weekday labels
  const jan1 = new Date(Date.UTC(year, 0, 1)), dec31 = new Date(Date.UTC(year, 11, 31));
  const offset = (jan1.getUTCDay() + 6) % 7;
  const weeks = Math.ceil((offset + (Math.round((dec31 - jan1) / 864e5) + 1)) / 7);
  const grid = document.createElement("div");
  grid.className = "cal-grid";
  grid.style.gridTemplateColumns = `2.4rem repeat(${weeks}, minmax(0, 1fr))`;
  grid.setAttribute("role", "group");
  grid.setAttribute("aria-label", `Listening calendar for ${year}`);
  WD.forEach((n, i) => { if (i % 2 === 0) { const e = document.createElement("span"); e.className = "cal-wd"; e.textContent = n.slice(0, 3); e.style.gridRow = String(i + 2); e.style.gridColumn = "1"; e.setAttribute("aria-hidden", "true"); grid.append(e); } });
  let lastMonthCol = -9;
  for (let i = 0; i < 366; i++) {
    const dt = new Date(Date.UTC(year, 0, 1 + i));
    if (dt.getUTCFullYear() !== year) break;
    const col = Math.floor((offset + i) / 7) + 2, row = (offset + i) % 7 + 2;
    const k = key(dt), d = byDate.get(k);
    const b = document.createElement("button");
    b.type = "button"; b.className = "cal-d"; b.dataset.date = k;
    b.style.gridColumn = String(col); b.style.gridRow = String(row);
    if (k > todayKey) b.dataset.future = "1";
    if (d) b.dataset.l = String(lv.get(k));
    b.setAttribute("aria-label", d ? `${longDate(k)}: ${plural(d.plays, "play")}, ${fmtMin(d.minutes)}` : `${longDate(k)}: no plays`);
    b.setAttribute("aria-pressed", "false");
    grid.append(b);
  }
  for (let m = 0; m < 12; m++) {
    const first = Math.floor((offset + Math.round((Date.UTC(year, m, 1) - jan1) / 864e5)) / 7) + 2;
    if (first - lastMonthCol < 3) continue;
    lastMonthCol = first;
    const e = document.createElement("span"); e.className = "cal-m"; e.textContent = MON[m]; e.style.gridColumn = `${first} / span 3`; e.setAttribute("aria-hidden", "true");
    grid.append(e);
  }

  const bd = s.busiestDay, bw = s.busiestWeek, ls = s.longestStreak;
  box.innerHTML = `
    <div class="cal-sum">
      <div><span class="stat-label">Days listened</span><b>${num(s.daysListened)}</b><small>${plural(s.totalPlays, "play")} · ${fmtMin(s.totalMinutes)}</small></div>
      <div><span class="stat-label">Longest streak</span><b>${plural(ls.days, "day")}</b><small>${ls.days ? `${shortDate(ls.start)} – ${shortDate(ls.end)}` : "—"}</small></div>
      <div><span class="stat-label">Current streak</span><b>${plural(s.currentStreak, "day")}</b><small>${year === new Date().getFullYear() ? "counting back from today" : "only for this year"}</small></div>
      <div><span class="stat-label">Busiest day</span><b>${bd ? plural(bd.plays, "play") : "—"}</b><small>${bd ? `${shortDate(bd.date)} · ${fmtMin(bd.minutes)}` : "—"}</small></div>
      <div><span class="stat-label">Busiest week</span><b>${bw ? plural(bw.plays, "play") : "—"}</b><small>${bw ? `from ${shortDate(bw.start)} · ${fmtMin(bw.minutes)}` : "—"}</small></div>
    </div>
    <div class="cal-scroll" id="cal-scroll"></div>
    <div class="cal-legend" aria-hidden="true"><span>Fewer</span><i class="cal-k"></i><i class="cal-k" data-l="1"></i><i class="cal-k" data-l="2"></i><i class="cal-k" data-l="3"></i><i class="cal-k" data-l="4"></i><span>More plays</span></div>
    <div class="cal-day" id="cal-day" hidden aria-live="polite"></div>`;
  $("cal-scroll").append(grid);
  // years strip
  $("cal-years").innerHTML = yrs.map((y) => `<button type="button" class="seg-btn${y === year ? " active" : ""}" data-year="${y}" aria-pressed="${y === year}">${y}</button>`).join("");
  // phone: start at the most recent part of the year
  const sc = $("cal-scroll");
  const cur = grid.querySelector(`[data-date="${todayKey}"]`) || grid.querySelector(".cal-d[data-l]:last-of-type");
  requestAnimationFrame(() => { if (cur && sc.scrollWidth > sc.clientWidth) sc.scrollLeft = Math.max(0, cur.offsetLeft - sc.clientWidth / 2); });
  card.dataset.ready = "1";
}

function showTip(btn) {
  const k = btn.dataset.date, d = data.days.find((x) => x.date === k);
  if (!tip) { tip = document.createElement("div"); tip.className = "cal-tip"; tip.setAttribute("role", "tooltip"); card.append(tip); }
  tip.innerHTML = `<b>${esc(longDate(k))}</b><br>${d ? `${plural(d.plays, "play")} · ${fmtMin(d.minutes)}` : "No plays"}`;
  tip.hidden = false;
  const c = card.getBoundingClientRect(), r = btn.getBoundingClientRect();
  const w = tip.offsetWidth;
  const left = Math.min(Math.max(4, r.left - c.left + r.width / 2 - w / 2), c.width - w - 4);
  tip.style.left = left + "px";
  tip.style.top = (r.top - c.top - tip.offsetHeight - 6) + "px";
}
const hideTip = () => { if (tip) tip.hidden = true; };

async function showDay(k) {
  const box = $("cal-day");
  box.hidden = false;
  box.innerHTML = `<h3>${esc(longDate(k))}</h3><p class="cal-empty">Loading…</p>`;
  const u = user;
  try {
    const r = await fetch(`/api/day/${enc(u)}/${enc(k)}`, { credentials: "same-origin" });
    if (!r.ok) throw new Error();
    const d = await r.json();
    if (u !== user || selected !== k) return;
    if (!d.plays) { box.innerHTML = `<h3>${esc(longDate(k))}</h3><p class="cal-empty">Nothing played this day.</p>`; return; }
    const li = (a, sub) => `<li>${esc(a.title ?? a.name)}${sub ? ` <span>· ${esc(sub)}</span>` : ""} <span>— ${plural(a.plays, "play")}</span></li>`;
    box.innerHTML = `<h3>${esc(longDate(k))} <span class="cal-empty">· ${plural(d.plays, "play")}, ${fmtMin(d.minutes)}</span></h3>
      <div class="cal-day-cols"><div><span class="stat-label">Top tracks</span><ol>${d.topTracks.slice(0, 5).map((t) => li(t, t.artist)).join("")}</ol></div>
      <div><span class="stat-label">Top artists</span><ol>${d.topArtists.slice(0, 5).map((a) => li(a)).join("")}</ol></div></div>`;
  } catch { box.innerHTML = `<h3>${esc(longDate(k))}</h3><p class="cal-empty">Could not load this day.</p>`; }
}

function wire() {
  card.addEventListener("click", (e) => {
    const y = e.target.closest?.("[data-year]");
    if (y) { load(+y.dataset.year); return; }
    const b = e.target.closest?.(".cal-d");
    if (!b || b.dataset.future) return;
    for (const x of card.querySelectorAll('.cal-d[aria-pressed="true"]')) x.setAttribute("aria-pressed", "false");
    if (selected === b.dataset.date) { selected = null; $("cal-day").hidden = true; return; }
    selected = b.dataset.date; b.setAttribute("aria-pressed", "true");
    showTip(b);
    if (b.dataset.l) showDay(selected); else { $("cal-day").hidden = true; }
  });
  card.addEventListener("mouseover", (e) => { const b = e.target.closest?.(".cal-d"); if (b) showTip(b); });
  card.addEventListener("mouseout", (e) => { if (e.target.closest?.(".cal-d")) hideTip(); });
  card.addEventListener("focusin", (e) => { const b = e.target.closest?.(".cal-d"); if (b) showTip(b); });
  card.addEventListener("focusout", hideTip);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
}

function sync() {
  const ys = $("your-stats");
  const u = ys && !ys.hidden ? ($("your-stats-user")?.textContent || "").trim() : "";
  if (!u) { card.hidden = true; user = null; data = null; return; }
  card.hidden = false;
  if (u !== user) { user = u; data = null; $("cal-body").innerHTML = `<p class="cal-empty">Loading…</p>`; load(null); }
}

if (card) {
  wire();
  const ys = $("your-stats");
  if (ys) new MutationObserver(sync).observe(ys, { attributes: true, attributeFilter: ["hidden"] });
  const who = $("your-stats-user");
  if (who) new MutationObserver(sync).observe(who, { childList: true, characterData: true, subtree: true });
  sync();
}
