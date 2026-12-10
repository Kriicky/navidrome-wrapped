// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * calendar.mjs — listening-calendar maths (day buckets, streaks, busiest day/week). Pure functions; the server
 * passes in the user's counted plays. Days are LOCAL calendar days (process TZ, e.g. America/New_York), the same
 * clock server.mjs uses for streaks and histograms, so a DST day is simply 23 or 25 hours long.
 */

/** Local calendar day "YYYY-MM-DD" of a unix-seconds timestamp. */
export function dayKey(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Day number (days since 1970-01-01, timezone-free) of a "YYYY-MM-DD" key: consecutive days differ by exactly 1 across DST. */
export function dayNum(key) {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}
const keyOfNum = (n) => new Date(n * 86400000).toISOString().slice(0, 10);

/** True for a real calendar date "YYYY-MM-DD". */
export function validDayKey(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return keyOfNum(dayNum(s)) === s;
}

/** Longest run of consecutive days in a Set/array of day keys → { days, start, end } (zeros/null if empty). */
export function longestStreak(keys) {
  const nums = [...new Set([...keys].map(dayNum))].sort((a, b) => a - b);
  let best = { days: 0, start: null, end: null }, runStart = 0;
  for (let i = 0; i < nums.length; i++) {
    if (i > 0 && nums[i] !== nums[i - 1] + 1) runStart = i;
    const len = i - runStart + 1;
    if (len > best.days) best = { days: len, start: keyOfNum(nums[runStart]), end: keyOfNum(nums[i]) };
  }
  return best;
}

/** Streak that is still alive on `today`: ends today, or yesterday (today's listening may still be ahead). */
export function currentStreak(keys, today) {
  const set = new Set([...keys].map(dayNum));
  let n = dayNum(today);
  if (!set.has(n)) n -= 1;
  let days = 0;
  while (set.has(n)) { days++; n--; }
  return days;
}

/** Monday of the week containing a day key. */
export function weekStart(key) {
  const n = dayNum(key);
  const dow = (new Date(n * 86400000).getUTCDay() + 6) % 7; // Mon=0
  return keyOfNum(n - dow);
}

/** Years (newest first) that hold at least one play. */
export function calendarYears(plays) {
  const ys = new Set();
  for (const r of plays) if (typeof r.playedAt === "number") ys.add(new Date(r.playedAt * 1000).getFullYear());
  return [...ys].sort((a, b) => b - a);
}

/**
 * Calendar for one local year. `plays` = counted plays; `msOf(r)` = listened ms. Returns
 * { user?, year, years, days: [{date, plays, minutes}] (only days with plays, ascending), summary }.
 * minutes is the day's total listened ms / 60000 rounded to 0.1.
 */
export function buildCalendar(plays, year, msOf, nowSec = Date.now() / 1000) {
  const byDay = new Map();
  const allDays = new Set();
  for (const r of plays) {
    if (typeof r.playedAt !== "number") continue;
    const k = dayKey(r.playedAt);
    allDays.add(k);
    if (+k.slice(0, 4) !== year) continue;
    const e = byDay.get(k) || byDay.set(k, { date: k, plays: 0, ms: 0 }).get(k);
    e.plays++; e.ms += msOf(r);
  }
  const days = [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((e) => ({ date: e.date, plays: e.plays, minutes: Math.round(e.ms / 6000) / 10 }));
  const yearKeys = days.map((d) => d.date);
  const today = dayKey(nowSec);
  let busiestDay = null;
  for (const d of days) if (!busiestDay || d.plays > busiestDay.plays || (d.plays === busiestDay.plays && d.minutes > busiestDay.minutes)) busiestDay = d;
  const weeks = new Map();
  for (const d of days) {
    const w = weekStart(d.date);
    const e = weeks.get(w) || weeks.set(w, { start: w, plays: 0, minutes: 0 }).get(w);
    e.plays += d.plays; e.minutes = Math.round((e.minutes + d.minutes) * 10) / 10;
  }
  let busiestWeek = null;
  for (const w of weeks.values()) if (!busiestWeek || w.plays > busiestWeek.plays) busiestWeek = w;
  const longest = longestStreak(yearKeys);
  return {
    year, years: calendarYears(plays), days,
    summary: {
      totalPlays: days.reduce((s, d) => s + d.plays, 0),
      totalMinutes: Math.round(days.reduce((s, d) => s + d.minutes, 0) * 10) / 10,
      daysListened: days.length,
      longestStreak: longest,
      // alive streak over ALL history (it can run across New Year); only meaningful for the current year
      currentStreak: year === +today.slice(0, 4) ? currentStreak(allDays, today) : 0,
      busiestDay: busiestDay && { ...busiestDay },
      busiestWeek,
    },
  };
}

/** One local day's top tracks and artists (≤10 each). `credits(r)` → [{key, name}] as server.mjs's artistCreditsFor. */
export function dayDetail(plays, date, msOf, credits) {
  const tracks = new Map(), artists = new Map();
  let n = 0, ms = 0;
  for (const r of plays) {
    if (typeof r.playedAt !== "number" || dayKey(r.playedAt) !== date) continue;
    n++; ms += msOf(r);
    const t = tracks.get(r.trackId) || tracks.set(r.trackId, { trackId: r.trackId, title: r.title ?? "", artist: r.artist ?? "", plays: 0, ms: 0 }).get(r.trackId);
    t.plays++; t.ms += msOf(r);
    for (const c of credits(r)) {
      const a = artists.get(c.key) || artists.set(c.key, { name: c.name, plays: 0, ms: 0 }).get(c.key);
      a.plays++; a.ms += msOf(r);
    }
  }
  const top = (m) => [...m.values()].sort((a, b) => b.plays - a.plays || b.ms - a.ms).slice(0, 10)
    .map(({ ms: m2, ...rest }) => ({ ...rest, minutes: Math.round(m2 / 6000) / 10 }));
  return { date, plays: n, minutes: Math.round(ms / 6000) / 10, topTracks: top(tracks), topArtists: top(artists) };
}
