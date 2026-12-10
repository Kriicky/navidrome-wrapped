// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** story-calendar.test.mjs — pure helpers of the Wrapped streak slide (window, longest run, month-row grid). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { windowMonths, longestRun, buildGrid, busiestIn } from "../public/story-calendar.js";
import { longestStreak } from "../calendar.mjs";

test("windowMonths: a year period is Jan-Dec of it; all-time is the trailing 12 months", () => {
  const y = windowMonths("2025", "2026-12-10");
  assert.equal(y.length, 12); assert.deepEqual(y[0], { year: 2025, month: 0 }); assert.deepEqual(y[11], { year: 2025, month: 11 });
  const a = windowMonths("all-time", "2026-03-15");
  assert.deepEqual(a[0], { year: 2025, month: 3 }); assert.deepEqual(a[11], { year: 2026, month: 2 });
  assert.deepEqual(windowMonths("all-time", "2026-12-01")[0], { year: 2026, month: 0 });
});

test("longestRun agrees with calendar.mjs longestStreak (incl. year boundary, ties, empty)", () => {
  const ks = ["2025-12-30", "2025-12-31", "2026-01-01", "2026-01-05", "2026-01-06", "2026-01-07"];
  assert.deepEqual(longestRun(ks), longestStreak(ks));
  assert.deepEqual(longestRun(ks), { days: 3, start: "2025-12-30", end: "2026-01-01" });
  assert.equal(longestRun([]).days, 0);
  assert.deepEqual(longestRun(["2026-02-28", "2026-03-01"]), { days: 2, start: "2026-02-28", end: "2026-03-01" }); // not a leap year
});

test("buildGrid: month lengths, levels, run flags, future days, order", () => {
  const days = [{ date: "2026-02-27", plays: 2 }, { date: "2026-02-28", plays: 8 }, { date: "2026-03-01", plays: 4 }, { date: "2026-03-09", plays: 1 }];
  const g = buildGrid(days, windowMonths("2026", "2026-03-10"), "2026-03-10");
  assert.equal(g.rows.length, 12);
  assert.equal(g.rows[1].cells.length, 28); assert.equal(g.rows[0].cells.length, 31);
  const feb = g.rows[1].cells, mar = g.rows[2].cells;
  assert.equal(feb[27].level, 4); assert.equal(feb[26].level, 1); assert.equal(mar[0].level, 2);
  assert.deepEqual([feb[26].run, feb[27].run, mar[0].run, mar[8].run], [true, true, true, false]);
  assert.deepEqual(g.run, { days: 3, start: "2026-02-27", end: "2026-03-01" });
  assert.equal(mar[10].future, true); assert.equal(mar[9].future, false);
  assert.equal(g.listened, 4); assert.equal(feb[26].order, 0); assert.equal(mar[8].order, 3);
  assert.equal(g.total, 31 + 28 + 10);
});

test("buildGrid with no plays or a single day degrades cleanly", () => {
  const e = buildGrid([], windowMonths("2026", "2026-06-01"), "2026-06-01");
  assert.equal(e.listened, 0); assert.equal(e.run.days, 0); assert.ok(e.rows.every((r) => r.cells.every((c) => !c.run && c.level === 0)));
  const one = buildGrid([{ date: "2026-05-05", plays: 3 }], windowMonths("2026", "2026-06-01"), "2026-06-01");
  assert.equal(one.run.days, 1); assert.equal(one.rows[4].cells[4].level, 4);
});

test("buildGrid ignores days outside the window; busiestIn restricts to the window", () => {
  const days = [{ date: "2025-01-01", plays: 99, minutes: 1 }, { date: "2026-04-02", plays: 5, minutes: 9 }, { date: "2026-04-03", plays: 5, minutes: 20 }];
  const m = windowMonths("2026", "2026-12-10");
  assert.equal(buildGrid(days, m, "2026-12-10").listened, 2);
  assert.equal(busiestIn(days, m).date, "2026-04-03");
  assert.equal(busiestIn([], m), null);
});
