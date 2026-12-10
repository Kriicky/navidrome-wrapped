// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** sharecard.test.mjs — pure helpers of the share card: model, filename, layout bounds, text fitting. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCardModel, cardFilename, layoutFor, fitText, FORMATS } from "../public/sharecard.js";

const data = {
  period: "2026", totalPlays: 1234, totalListeningMs: 90 * 60000 * 100,
  topArtists: Array.from({ length: 8 }, (_, i) => ({ name: `Artist ${i}`, plays: 100 - i })),
  topTracks: [{ title: "Harbour", artist: "Marlowe & Finch", plays: 40 }, { title: "x\u0000y\n z", artist: "A", plays: 3 }],
  topGenres: [{ name: "Folk", plays: 9 }], longestStreakDays: 12,
};

test("buildCardModel: top 5s, labels, facts", () => {
  const m = buildCardModel(data, { user: "dora", locale: "en-US" });
  assert.equal(m.periodLabel, "2026");
  assert.equal(m.minutesText, "9,000");
  assert.equal(m.artists.length, 5);
  assert.equal(m.topArtist, "Artist 0");
  assert.equal(m.tracks[1].name, "x y z", "control characters collapsed");
  assert.deepEqual(m.facts.map((f) => f[0]), ["Plays", "Top genre", "Longest streak"]);
  assert.equal(m.empty, false);
});

test("buildCardModel: all-time, empty and malformed input never throw", () => {
  assert.equal(buildCardModel({ period: "all-time" }, { user: "a" }).periodLabel, "All time");
  const e = buildCardModel(null);
  assert.equal(e.empty, true);
  assert.deepEqual(e.artists, []);
  assert.equal(buildCardModel({ topArtists: [null, { name: 5 }], totalPlays: "x" }).artists.length, 1);
  assert.deepEqual(buildCardModel({ totalPlays: 1, longestStreakDays: 0 }).facts.map((f) => f[0]), ["Plays"]);
});

test("cardFilename: safe slug, period, format suffix", () => {
  assert.equal(cardFilename("Dora", "2026"), "wrapped-dora-2026.png");
  assert.equal(cardFilename("../Évil user/x", "all-time", "square"), "wrapped-vil-user-x-all-square.png");
  assert.equal(cardFilename("", ""), "wrapped-x-x.png");
});

test("layoutFor: every block stays on the canvas and lists do not overlap", () => {
  for (const f of Object.keys(FORMATS)) {
    const L = layoutFor(f);
    assert.deepEqual([L.w, L.h], [FORMATS[f].w, FORMATS[f].h]);
    const inside = (b) => b.x >= 0 && b.x + b.w <= L.w;
    for (const b of [L.head, L.cover, L.stats, ...L.lists]) assert.ok(inside(b), `${f} block inside`);
    for (const l of L.lists) assert.ok(l.y + 58 + l.rows * l.rowH < L.foot.y - 30, `${f} list ${l.key} above footer`);
    assert.ok(L.cover.y + L.cover.h < L.stats.y, `${f} cover above stats`);
    if (f === "story") assert.ok(L.lists[0].y + 58 + 5 * L.lists[0].rowH < L.lists[1].y, "story lists stacked");
    else assert.ok(L.lists[0].x + L.lists[0].w < L.lists[1].x, "square lists side by side");
  }
});

test("fitText: ellipsis only when needed, result fits", () => {
  const ctx = { measureText: (s) => ({ width: Array.from(s).length * 10 }) };
  assert.equal(fitText(ctx, "short", 100), "short");
  const out = fitText(ctx, "A very long artist name indeed", 100);
  assert.ok(out.endsWith("…") && Array.from(out).length * 10 <= 100, out);
  assert.equal(fitText(ctx, "abc", 5), "…");
});
