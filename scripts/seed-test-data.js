#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * seed-test-data.js — generates ~1 year of realistic play data and pushes it
 * to the companion service (POST /api/event) plus a precomputed WrappedReport
 * (POST /api/snapshot) so the UI has something to render immediately.
 *
 * Usage:
 *   node scripts/seed-test-data.js              # seeds the service at SEED_URL
 *   SEED_URL=http://127.0.0.1:9000 node scripts/seed-test-data.js
 *
 * Data: 2 users (alice, bob), plays across 2026 (Jan–Dec), varied
 * artists/albums/tracks, timestamps across days/hours, deliberate streaks.
 * Also writes testdata/scrobbles.json + testdata/expected-wrapped-2026.json.
 */

const SERVICE = process.env.SEED_URL || "http://127.0.0.1:8787";

// ── Music catalogue (varied artists, albums, tracks) ─────────────────────────

const CATALOGUE = [
  { artist: "Aurora Skies", albums: [
    { name: "Neon Meridian", tracks: ["Midnight Drive", "Neon Lights", "Horizon Line", "Static Bloom", "Falling Up"] },
    { name: "Glass Constellations", tracks: ["Prism", "Refraction", "Starlit", "Glasswing"] },
  ], genres: ["synth-pop", "electronic"] },
  { artist: "The Hollow Pines", albums: [
    { name: "Roots and Ruin", tracks: ["Old Timber", "Hollow", "Rust Belt", "Back Road Prayer", "Smoke Over Water"] },
  ], genres: ["indie folk", "americana"] },
  { artist: "Vela Kane", albums: [
    { name: "Bassline Cartography", tracks: ["Sub Level", "808 Atlas", "Night Frequency", "Bass Cathedral"] },
    { name: "Pressure Waves", tracks: ["Undertow", "Deep Field", "Tidal Lock"] },
  ], genres: ["electronic", "bass"] },
  { artist: "Marlowe & the Fens", albums: [
    { name: "Fenland", tracks: ["Drainwater Hymn", "Willow Walk", "Sedge and Moon", "Reed Bed", "Fenfire"] },
  ], genres: ["folk", "psychedelic folk"] },
  { artist: "Kestrel Overdrive", albums: [
    { name: "Mach Divisions", tracks: ["Afterburner", "Split-S", "Mach 1", "Redline"] },
    { name: "Vapor Trails", tracks: ["Contrail", "Heat Signature", "Altitude"] },
  ], genres: ["metal", "hard rock"] },
  { artist: "Sable Choir", albums: [
    { name: "Vespers", tracks: ["Evening Office", "Candle Rule", "Compline", "Nocturne for Strings"] },
  ], genres: ["classical", "ambient"] },
  { artist: "DJ Tessellate", albums: [
    { name: "Tesserae", tracks: ["Mosaic", "Fractal Dance", "Tiling", "Penrose"] },
  ], genres: ["house", "electronic"] },
  { artist: "June Winters", albums: [
    { name: "Small Hours", tracks: ["3am Kitchen", "Cold Coffee", "Unsent Voice Note", "Streetlight Moth"] },
  ], genres: ["singer-songwriter", "indie pop"] },
];

// Track durations (seconds) for the scrobble rule
function durFor(title) {
  // Deterministic pseudo-durations 90–420s based on title hash
  let h = 0;
  for (const c of title) h = (h * 31 + c.charCodeAt(0)) & 0xffff;
  return 90 + (h % 331);
}

// Seeded PRNG for reproducible data
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261209);

function pick(arr) { return arr[Math.floor(rand() * arr.length)]; }

// Weighted hour-of-day: evening peak (18-23), moderate morning (6-9), sparse overnight
function weightedHour() {
  const weights = [
    0.5, 0.3, 0.3, 0.4, 0.6, 1.0,   // 0-5
    2.0, 2.5, 2.0, 1.5, 1.0, 1.0,   // 6-11
    1.0, 1.0, 1.5, 1.5, 2.0, 3.0,   // 12-17
    4.0, 4.5, 4.0, 3.5, 2.5, 1.5,   // 18-23
  ];
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let h = 0; h < 24; h++) {
    r -= weights[h];
    if (r <= 0) return h;
  }
  return 21;
}

// ── Generate plays for one user ──────────────────────────────────────────────

function generatePlays(username, year, opts = {}) {
  const { count = 2400, streakWeeks = [] } = opts;
  const plays = [];
  const start = new Date(Date.UTC(year, 0, 1)).getTime() / 1000;
  const end = new Date(Date.UTC(year + 1, 0, 1)).getTime() / 1000;
  const span = end - start;

  // Weight artists: some artists get listened to far more (top-artist bias)
  const artistWeights = CATALOGUE.map((_, i) => 1 / (i + 1.2));
  const totalWeight = artistWeights.reduce((a, b) => a + b, 0);

  for (let i = 0; i < count; i++) {
    // Pick artist by weight
    let r = rand() * totalWeight;
    let artist = CATALOGUE[0];
    for (let j = 0; j < CATALOGUE.length; j++) {
      r -= artistWeights[j];
      if (r <= 0) { artist = CATALOGUE[j]; break; }
    }

    const album = pick(artist.albums);
    const trackName = pick(album.tracks);
    const durationSec = durFor(trackName);

    // Timestamp: random across the year, but hour-of-day is weighted
    // (peak in evening 18-23, some morning 6-9, sparse overnight)
    let ts;
    if (streakWeeks.length > 0 && rand() < 0.4) {
      // Place within a streak window
      const wk = pick(streakWeeks);
      ts = wk.start + Math.floor(rand() * wk.days * 86400);
    } else {
      ts = start + Math.floor(rand() * span);
    }
    // Bias hour: take the random ts, override hour with weighted pick
    const d = new Date(ts * 1000);
    const hour = weightedHour();
    d.setUTCHours(hour, Math.floor(rand() * 60), Math.floor(rand() * 60), 0);
    ts = Math.floor(d.getTime() / 1000);

    // playedMs: most plays pass the threshold; ~15% are partial
    const durationMs = durationSec * 1000;
    const counted = rand() > 0.15;
    const playedMs = counted
      ? Math.round(durationMs * (0.5 + rand() * 0.5))
      : Math.round(durationMs * rand() * 0.45);

    plays.push({
      username,
      trackId: `${artist.artist}-${trackName}`.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      title: trackName,
      album: album.name,
      artist: artist.artist,
      artists: [{ id: artist.artist.toLowerCase().replace(/\W+/g, "-"), name: artist.artist, mbid: null }],
      genre: pick(artist.genres),
      durationSec,
      playedMs,
      counted,
      playedAt: ts,
      playerName: pick(["Web", "Sublime", "Amperfy", "mobile"]),
      source: "scrobble",
    });
  }

  return plays.sort((a, b) => a.playedAt - b.playedAt);
}

// ── Compute a WrappedReport from plays (same shape as plugin's stats layer) ──

function buildWrappedReport(username, period, plays) {
  const yearStart = new Date(Date.UTC(parseInt(period), 0, 1)).getTime() / 1000;
  const inPeriod = plays.filter(p => p.counted && p.playedAt >= yearStart);

  const tally = (keyFn) => {
    const m = new Map();
    for (const p of inPeriod) {
      const k = keyFn(p);
      if (!k) continue;
      m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };

  const topTracks = tally(p => `${p.title}`).slice(0, 10).map(([title, plays_]) => {
    const rec = inPeriod.find(p => p.title === title);
    return { trackId: rec.trackId, title, album: rec.album, artist: rec.artist, plays: plays_, artworkUrl: null };
  });
  const topArtists = tally(p => p.artist).slice(0, 10).map(([name, plays_]) => ({
    name, mbid: null, plays: plays_, artworkUrl: null,
  }));
  const topAlbums = tally(p => `${p.artist} — ${p.album}`).slice(0, 10).map(([name, plays_]) => {
    const rec = inPeriod.find(p => `${p.artist} — ${p.album}` === name);
    const [artist, album] = name.split(" — ");
    return { name: album, artist, plays: plays_, artworkUrl: null };
  });
  const genreTally = new Map();
  for (const p of inPeriod) {
    if (p.genre) genreTally.set(p.genre, (genreTally.get(p.genre) || 0) + 1);
  }
  const topGenres = [...genreTally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, plays_]) => ({ name, plays: plays_ }));

  const hourHistogram = new Array(24).fill(0);
  const weekdayHistogram = new Array(7).fill(0);
  const minutesByMonth = new Array(12).fill(0);
  let totalListeningMs = 0;
  for (const p of inPeriod) {
    const d = new Date(p.playedAt * 1000);
    hourHistogram[d.getUTCHours()]++;
    weekdayHistogram[d.getUTCDay()]++;
    minutesByMonth[d.getUTCMonth()] += Math.round((p.playedMs || 0) / 60000);
    totalListeningMs += p.playedMs || 0;
  }

  // Streaks: longest run of consecutive calendar days with ≥1 play
  const daySet = new Set(inPeriod.map(p => {
    const d = new Date(p.playedAt * 1000);
    return Math.floor(d.getTime() / 86400000);
  }));
  let longestStreak = 0, run = 0;
  const sortedDays = [...daySet].sort((a, b) => a - b);
  for (let i = 0; i < sortedDays.length; i++) {
    if (i === 0 || sortedDays[i] === sortedDays[i - 1] + 1) { run++; }
    else { run = 1; }
    longestStreak = Math.max(longestStreak, run);
  }

  const first = inPeriod[0];
  const firstPlayOfPeriod = first
    ? { trackId: first.trackId, title: first.title, artist: first.artist, playedAt: first.playedAt }
    : null;

  // New artists: first play of an artist falls inside the period
  const firstArtistPlay = new Map();
  for (const p of plays) {
    if (!firstArtistPlay.has(p.artist) || p.playedAt < firstArtistPlay.get(p.artist)) {
      firstArtistPlay.set(p.artist, p.playedAt);
    }
  }
  const newArtists = [...firstArtistPlay.entries()]
    .filter(([, ts]) => ts >= yearStart)
    .map(([name, firstPlayAt]) => ({ name, firstPlayAt }))
    .sort((a, b) => a.firstPlayAt - b.firstPlayAt);

  return {
    user: username,
    period,
    generatedAt: Math.floor(Date.now() / 1000),
    totalPlays: inPeriod.length,
    totalListeningMs,
    topTracks,
    topArtists,
    topAlbums,
    topGenres,
    hourHistogram,
    weekdayHistogram,
    firstPlayOfPeriod,
    newArtists,
    longestStreakDays: longestStreak,
    minutesByMonth,
  };
}

// ── Push to service ───────────────────────────────────────────────────────────

async function post(path, body) {
  const res = await fetch(`${SERVICE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${path} → HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

async function main() {
  // Wait for service to be up (retry)
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const res = await fetch(`${SERVICE}/api/health`);
      if (res.ok) break;
    } catch { /* service not up yet */ }
    await new Promise(r => setTimeout(r, 500));
  }

  // Streak windows: deliberately create listening streaks for alice
  const year = 2026;
  const streakWeeks = [
    { start: new Date(Date.UTC(year, 2, 9)).getTime() / 1000, days: 23 },  // March streak (23 days = longest)
    { start: new Date(Date.UTC(year, 8, 1)).getTime() / 1000, days: 12 },  // September streak
    { start: new Date(Date.UTC(year, 11, 15)).getTime() / 1000, days: 9 }, // December streak
  ];

  const alice = generatePlays("alice", year, { count: 3200, streakWeeks });
  const bob = generatePlays("bob", year, { count: 1600, streakWeeks: [] });

  console.log(`Seeding ${alice.length} plays for alice + ${bob.length} for bob…`);

  let pushed = 0;
  for (const p of [...alice, ...bob]) {
    await post("/api/event", p);
    pushed++;
    if (pushed % 500 === 0) console.log(`  …${pushed} events pushed`);
  }
  console.log(`Pushed ${pushed} PlayRecord events.`);

  // Precompute + push WrappedReports
  const aliceReport = buildWrappedReport("alice", "2026", alice);
  const bobReport = buildWrappedReport("bob", "2026", bob);
  await post("/api/snapshot", { user: "alice", period: "2026", kind: "wrapped", json: aliceReport });
  await post("/api/snapshot", { user: "bob", period: "2026", kind: "wrapped", json: bobReport });
  console.log("Pushed WrappedReports for alice + bob.");
  console.log(`alice: ${aliceReport.totalPlays} plays, ${Math.round(aliceReport.totalListeningMs / 3600000)}h listening, streak ${aliceReport.longestStreakDays}d`);
  console.log(`  top artist: ${aliceReport.topArtists[0]?.name} (${aliceReport.topArtists[0]?.plays} plays)`);
  console.log(`  top track:  ${aliceReport.topTracks[0]?.title} (${aliceReport.topTracks[0]?.plays} plays)`);

  // Also write testdata fixtures for regression tests
  const fs = await import("node:fs/promises");
  await fs.writeFile(
    new URL("../testdata/expected-wrapped-2026.json", import.meta.url),
    JSON.stringify(aliceReport, null, 2) + "\n"
  );
  console.log("Wrote testdata/expected-wrapped-2026.json (golden file).");
  await fs.writeFile(
    new URL("../testdata/scrobbles.json", import.meta.url),
    JSON.stringify([...alice, ...bob], null, 2) + "\n"
  );
  console.log("Wrote testdata/scrobbles.json (fixture).");
}

main().catch(e => { console.error(e); process.exit(1); });