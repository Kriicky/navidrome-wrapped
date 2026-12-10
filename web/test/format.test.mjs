// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** format.test.mjs — pure formatters shared by the dashboard, detail views and story (public/format.js). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtDate, fmtDelta, DELTA_MIN_BASE, daySeries, timelineHtml, dayChartHtml, fmtHours } from "../public/format.js";

const NOV3 = Date.UTC(2026, 10, 3, 23, 30) / 1000;

test("fmtDate: one unambiguous, locale-aware format (never 11/3/2026)", () => {
  assert.equal(fmtDate(NOV3, "en-GB"), "3 Nov 2026");
  assert.equal(fmtDate(NOV3, "en-US"), "Nov 3, 2026");
  assert.equal(fmtDate(NOV3, "de-DE").includes("3"), true);
  for (const l of ["en-GB", "en-US", "fr-FR", "sv-SE"]) assert.doesNotMatch(fmtDate(NOV3, l), /^\d{1,2}\/\d{1,2}\/\d{2,4}$/);
  assert.equal(fmtDate(undefined), "—");
  assert.equal(fmtDate(NaN), "—");
  // UTC, like the period maths: 23:30Z stays on the 3rd whatever the machine's zone
  assert.equal(fmtDate(NOV3, "en-GB"), "3 Nov 2026");
});

test("fmtDelta: absolute change when the earlier base is small, percent from the threshold up", () => {
  assert.equal(DELTA_MIN_BASE, 10);
  assert.deepEqual(fmtDelta(12, 10, "play"), { dir: "up", text: "+20%", pct: true });
  assert.deepEqual(fmtDelta(11, 10, "play").text, "+10%");
  assert.deepEqual(fmtDelta(5, 10, "play").text, "−50%");
  // base 9 is below the threshold: no percentages
  assert.deepEqual(fmtDelta(11, 9, "play"), { dir: "up", text: "+2 plays", pct: false });
  assert.equal(fmtDelta(10, 9, "play").text, "+1 play");
  assert.equal(fmtDelta(2, 8, "play").text, "−6 plays");
  assert.equal(fmtDelta(40, 8, "min").text, "+32 min");
  assert.equal(fmtDelta(1, 3, "min").text, "−2 min");
  // equal -> "No change" (never "±0%")
  assert.deepEqual(fmtDelta(33, 33, "min"), { dir: "flat", text: "No change", pct: false });
  assert.equal(fmtDelta(0, 0, "play").text, "No change");
  // a rounded 0% that is not exactly equal is "<1%", not "±0%"
  assert.equal(fmtDelta(1001, 1000, "play").text, "+<1%");
  assert.equal(fmtDelta(999, 1000, "play").text, "−<1%");
  for (const [c, o] of [[5, 5], [100, 100], [3, 0], [0, 30]]) assert.doesNotMatch(fmtDelta(c, o, "play").text, /±/);
  assert.equal(fmtDelta(3, 0, "play").text, "+3 plays");
});

test("timelineHtml: empty months are a muted dash with no bar, never 0.0h", () => {
  const html = timelineHtml([{ label: "Jan", mins: 0 }, { label: "Feb", mins: 90 }, { label: "Mar", mins: 0 }]);
  assert.doesNotMatch(html, /0\.0h/);
  assert.equal((html.match(/timeline-month is-empty/g) || []).length, 2);
  assert.equal((html.match(/timeline-bar-fill/g) || []).length, 1, "only the active month has a bar");
  assert.match(html, /timeline-value" aria-label="no listening">–</);
  assert.match(html, /1\.5h/);
  assert.equal(fmtHours(0), null);
  assert.equal(fmtHours(30), "0.5h");
});

test("daySeries: one entry per day of a month / week, minutes summed per UTC day", () => {
  const nov = [Date.UTC(2026, 10, 1) / 1000, Date.UTC(2026, 11, 1) / 1000];
  const days = daySeries(nov, [
    { playedAt: Date.UTC(2026, 10, 3, 23, 59) / 1000, minutes: 3 },
    { playedAt: Date.UTC(2026, 10, 3, 1, 0) / 1000, minutes: 4 },
    { playedAt: Date.UTC(2026, 11, 1, 0, 0) / 1000, minutes: 99 }, // next month: ignored
  ]);
  assert.equal(days.length, 30);
  assert.equal(days[2].day, "2026-11-03"); assert.equal(days[2].mins, 7); assert.equal(days[2].label, "3");
  assert.equal(days.reduce((t, d) => t + d.mins, 0), 7);
  assert.equal(daySeries([nov[0], nov[0] + 7 * 86400], []).length, 7);
});

test("dayChartHtml: empty days draw no bar; no peak when every active day is equal", () => {
  const items = [1, 2, 3, 4].map((n) => ({ label: String(n), mins: n === 2 ? 0 : 5, title: "d" + n }));
  const html = dayChartHtml(items, 1);
  assert.equal((html.match(/is-zero/g) || []).length, 1);
  assert.doesNotMatch(html, /\bpeak\b/);
  items[2].mins = 9;
  assert.equal((dayChartHtml(items, 1).match(/hour-bar peak/g) || []).length, 1);
});
