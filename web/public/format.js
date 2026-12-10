// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * format.js — small pure formatters shared by the dashboard, the detail views and the story.
 * No DOM access, so node tests can import it directly.
 */

/** One unambiguous, locale-aware date everywhere: "3 Nov 2026" (en-GB) / "Nov 3, 2026" (en-US), in the viewer's time zone. */
export function fmtDate(sec, locale) {
  if (typeof sec !== "number" || !Number.isFinite(sec)) return "—";
  return new Date(sec * 1000).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
}

/** A calendar day key ("2026-11-03", already local on the server) formatted like fmtDate, with no time-zone shift. */
export function fmtDayKey(isoDay, locale) {
  return new Date(isoDay + "T00:00:00Z").toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Weekday + day + month, e.g. "Tuesday 3 November" (no year; for "on this day" captions). */
export function fmtDayLong(isoDay, locale) {
  return new Date(isoDay + "T00:00:00Z").toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}

/** Below this many plays (or minutes) in the earlier period a percentage is noise, so an absolute change is shown instead. */
export const DELTA_MIN_BASE = 10;

/**
 * Change from `old` to `cur`, in `unit` ("play" | "min").
 * → { dir: "up" | "down" | "flat", text, pct } where text is "+2 plays", "−4 min", "+38%" or "No change".
 * Percentages only when `old` >= DELTA_MIN_BASE; a rounded 0% is reported as "<1%", never "±0%".
 */
export function fmtDelta(cur, old, unit) {
  const diff = cur - old;
  if (diff === 0) return { dir: "flat", text: "No change", pct: false };
  const dir = diff > 0 ? "up" : "down", sign = diff > 0 ? "+" : "−";
  if (old >= DELTA_MIN_BASE) {
    const v = Math.round((Math.abs(diff) / old) * 100);
    return { dir, text: sign + (v === 0 ? "<1" : v) + "%", pct: true };
  }
  const n = Math.abs(diff);
  const label = unit === "min" ? "min" : n === 1 ? "play" : "plays";
  return { dir, text: `${sign}${n.toLocaleString("en-US")} ${label}`, pct: false };
}

/**
 * Minutes per day for a day-grained period (YYYY-MM or YYYY-Www): [{ day: "2026-11-03", label: "3", mins }].
 * `range` is [startSec, endSec) in UTC; `recs` are play records ({ playedAt, minutes }).
 */
export function daySeries(range, recs) {
  const out = [], idx = new Map();
  for (let t = range[0]; t < range[1]; t += 86400) {
    const day = new Date(t * 1000).toISOString().slice(0, 10);
    idx.set(day, out.length);
    out.push({ day, label: String(+day.slice(8)), mins: 0 });
  }
  for (const r of recs) {
    const i = idx.get(new Date(r.playedAt * 1000).toISOString().slice(0, 10));
    if (i !== undefined) out[i].mins += r.minutes;
  }
  return out;
}

/** "0.5h" style hours for a timeline value, or null for an empty bucket (callers draw a dash). */
export function fmtHours(mins) {
  return mins > 0 ? `${(mins / 60).toFixed(1)}h` : null;
}

/**
 * Horizontal timeline rows: items = [{ label, mins }]. Empty buckets get a muted dash instead of "0.0h"
 * and no bar fill, so a mostly-empty year reads as quiet rather than as a column of zeros.
 */
export function timelineHtml(items) {
  const max = Math.max(...items.map((i) => i.mins), 1);
  return items.map((it, i) => {
    const hrs = fmtHours(it.mins);
    if (!hrs) return `<div class="timeline-month is-empty"><div class="timeline-label">${it.label}</div><div class="timeline-bar-track"></div><div class="timeline-value" aria-label="no listening">–</div></div>`;
    const pct = Math.max(2, Math.round((it.mins / max) * 100));
    return `<div class="timeline-month"><div class="timeline-label">${it.label}</div><div class="timeline-bar-track"><div class="timeline-bar-fill" style="--i:${i};width:${pct}%"></div></div><div class="timeline-value tabular-nums">${hrs}</div></div>`;
  }).join("");
}

/** Vertical day columns for a month or week: items = [{ label, mins, title }]. Axis labels on every `step`th day. */
export function dayChartHtml(items, step) {
  const max = Math.max(...items.map((i) => i.mins), 1);
  const vals = new Set(items.filter((i) => i.mins > 0).map((i) => Math.round(i.mins * 10)));
  const peak = vals.size > 1 ? items.findIndex((i) => i.mins === max) : -1; // no "peak" when every active day is the same
  return `<div class="hour-histogram day-histogram" role="img" aria-label="Minutes listened per day">` + items.map((it, i) => {
    const pct = Math.round((it.mins / max) * 100);
    const lab = i % step === 0 || i === items.length - 1 && items.length <= 7 ? it.label : "";
    return `<div class="hour-col" title="${it.title}"><div class="hour-bar${i === peak ? " peak" : ""}${it.mins > 0 ? "" : " is-zero"}" style="--i:${i};height:${it.mins > 0 ? Math.max(pct, 3) : 0}%"></div><div class="hour-axis">${lab}</div></div>`;
  }).join("") + `</div>`;
}

/** "35m", "7h 5m", "31d 7h": a listening duration in minutes, in days once it passes 24h (so it never wraps in a stat card). */
export function fmtDuration(mins) {
  if (!(mins > 0)) return "0m";
  if (mins < 1) return "<1m";
  if (mins < 10) return `${Math.round(mins * 10) / 10}m`;
  const total = Math.round(mins);
  if (total < 60) return `${total}m`;
  const h = Math.floor(total / 60), m = total % 60;
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh > 0 ? `${d}d ${rh}h` : `${d}d`;
}
