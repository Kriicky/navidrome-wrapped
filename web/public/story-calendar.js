// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * story-calendar.js — the Wrapped streak slide's year-at-a-glance: one row per month, one cell per day, the longest
 * run of consecutive days lit in paper. Data comes from the dashboard's own GET /api/calendar/:user?year= (the
 * bucketing, local-day clock and busiest-day maths live in calendar.mjs; nothing is re-bucketed here). The helpers up
 * top are pure (tested in test/story-calendar.test.mjs); renderStreakCalendar() at the bottom touches the DOM.
 *
 * Window: a year period shows that calendar year. All-time shows the trailing 12 months ending with the current month
 * (the all-time streak may be years old and a decade of days cannot fit a phone; the last year is the part that is
 * still recognisably "yours"). A longer all-time record is called out in the caption.
 */
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n) => String(n).padStart(2, "0");
const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // m: 0-11
const num = (k) => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; };

/** Months shown for a period: [{year, month(0-11)}] ×12 (year period: Jan–Dec of it; all-time: 11 months back → this month). */
export function windowMonths(period, today) {
  const ty = +today.slice(0, 4), tm = +today.slice(5, 7) - 1;
  if (/^\d{4}$/.test(String(period))) return Array.from({ length: 12 }, (_, m) => ({ year: +period, month: m }));
  return Array.from({ length: 12 }, (_, i) => { const t = ty * 12 + tm - 11 + i; return { year: Math.floor(t / 12), month: t % 12 }; });
}

/** Longest run of consecutive day keys → {days, start, end}; the earliest wins a tie (same as calendar.mjs). */
export function longestRun(dates) {
  const ns = [...new Set(dates.map(num))].sort((a, b) => a - b);
  let best = { days: 0, start: null, end: null }, from = 0;
  const key = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < ns.length; i++) {
    if (i > 0 && ns[i] !== ns[i - 1] + 1) from = i;
    if (i - from + 1 > best.days) best = { days: i - from + 1, start: key(ns[from]), end: key(ns[i]) };
  }
  return best;
}

/**
 * Month-row grid: [{label, year, cells:[{date, dom, level 0-4, run, future, order}]}]. level = plays relative to the
 * busiest day in the window (1-4). `run` marks the longest streak; `order` numbers the listened days chronologically
 * (drives the fill-in stagger). Days after `today` are `future`; days before the first/after the last listened day are plain empty.
 */
export function buildGrid(days, months, today) {
  const by = new Map(days.map((d) => [d.date, d.plays]));
  const inWin = months.flatMap(({ year, month }) => Array.from({ length: daysIn(year, month) }, (_, i) => `${year}-${p2(month + 1)}-${p2(i + 1)}`));
  const listened = inWin.filter((k) => by.has(k));
  const run = longestRun(listened);
  const rn = run.start ? [num(run.start), num(run.end)] : null;
  const max = Math.max(1, ...listened.map((k) => by.get(k)));
  let order = 0;
  const rows = months.map(({ year, month }) => ({
    label: MON[month], year,
    cells: Array.from({ length: daysIn(year, month) }, (_, i) => {
      const date = `${year}-${p2(month + 1)}-${p2(i + 1)}`, plays = by.get(date) || 0;
      return { date, dom: i + 1, plays, level: plays ? Math.min(4, Math.ceil((plays / max) * 4)) : 0,
        run: !!rn && num(date) >= rn[0] && num(date) <= rn[1], future: date > today, order: plays ? order++ : -1 };
    }),
  }));
  return { rows, run, listened: listened.length, total: inWin.filter((k) => k <= today).length, listenedCount: order };
}

/** Busiest day among the window's days (most plays; ties → more minutes, then earlier). */
export function busiestIn(days, months) {
  const ok = new Set(months.map((m) => `${m.year}-${p2(m.month + 1)}`));
  let best = null;
  for (const d of days) if (ok.has(d.date.slice(0, 7)) && (!best || d.plays > best.plays || (d.plays === best.plays && d.minutes > best.minutes))) best = d;
  return best;
}

const fmtDay = (k, o = { month: "short", day: "numeric" }) => new Intl.DateTimeFormat(undefined, { ...o, timeZone: "UTC" }).format(new Date(num(k) * 86400000));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/**
 * Fetch the needed calendar year(s) and draw into `host`. Resolves to {run, listened, total} or null (host hidden)
 * when there is nothing to show / the fetch failed. `allTimeStreak` is data.longestStreakDays of the story.
 */
export async function renderStreakCalendar(host, { user, period, today, allTimeStreak = 0, fetchJson }) {
  host.hidden = true;
  const months = windowMonths(period, today);
  const years = [...new Set(months.map((m) => m.year))];
  let cals;
  try { cals = await Promise.all(years.map((y) => fetchJson(`/api/calendar/${encodeURIComponent(user)}?year=${y}`))); } catch { return null; }
  const days = cals.flatMap((c) => c.days || []);
  const g = buildGrid(days, months, today);
  if (!g.listenedCount) return null;
  const latest = cals[cals.length - 1]?.summary;
  const busiest = busiestIn(days, months);
  const cur = +today.slice(0, 4) === years[years.length - 1] ? latest?.currentStreak || 0 : 0;
  const all = /^\d{4}$/.test(String(period)) ? null : months;
  const cap = all ? `${MON[months[0].month]} ${months[0].year} to ${MON[months[11].month]} ${months[11].year}` : String(period);
  const stats = [
    [`${g.listened.toLocaleString()}`, `of ${g.total.toLocaleString()} days`, "Days listened"],
    busiest && [busiest.plays.toLocaleString(), `plays, ${fmtDay(busiest.date)}`, "Busiest day"],
    cur > 1 && [cur.toLocaleString(), "days, still going", "Streak now"],
  ].filter(Boolean);
  const older = all && allTimeStreak > g.run.days;
  host.innerHTML =
    `<div class="sc-cap"><span>${esc(cap)}</span><span>${g.run.days ? `<i class="sc-key" aria-hidden="true"></i>${esc(fmtDay(g.run.start))} to ${esc(fmtDay(g.run.end))}` : ""}</span></div>` +
    `<div class="sc-grid" role="img" aria-label="${esc(`Days you listened, ${cap}. Longest run: ${g.run.days} days, ${fmtDay(g.run.start)} to ${fmtDay(g.run.end)}.`)}">` +
    g.rows.map((r) => `<div class="sc-row"><b>${r.label}</b>${r.cells.map((c) =>
      `<i${c.level ? ` data-l="${c.level}"` : ""}${c.run ? " data-run" : ""}${c.future ? " data-f" : ""}${c.order >= 0 ? ` style="--o:${(c.order / Math.max(1, g.listenedCount - 1)).toFixed(3)}"` : ""}></i>`).join("")}</div>`).join("") +
    `</div>` +
    (older ? `<p class="sc-note">Your longest ever, ${allTimeStreak.toLocaleString()} days, is further back than this year view.</p>` : "") +
    `<div class="st-facts sc-facts">${stats.map(([b, s, k]) => `<div class="st-fact"><b>${b}</b><span>${esc(k)}</span><small>${esc(s)}</small></div>`).join("")}</div>`;
  host.hidden = false;
  return { run: g.run, listened: g.listened, total: g.total };
}
