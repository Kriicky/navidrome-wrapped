// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * server.test.mjs — node:test suite for web/server.mjs
 *
 * Boots the server on a random port, exercises:
 *   - GET /api/health
 *   - POST /api/event (PlayRecord ingest)
 *   - POST /api/snapshot (WrappedReport ingest)
 *   - GET /api/stats/:user/:period
 *   - GET /api/snapshots
 *   - Static serving: /, /wrapped/:user, /styles.css, /app.js, /story.js
 *   - 404 for unknown paths
 */
// Legacy suite predates login: exercise the open-reads mode (auth is covered in auth.test.mjs).
process.env.REQUIRE_LOGIN = "0";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = join(__dirname, "..", "server.mjs");
let proc, base;

async function waitForHealth(maxMs = 5000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy in time");
}

before(async () => {
  // Use a high port unlikely to conflict; findFreePort in server.mjs will
  // walk up if it's busy. We read the actual bound port from stdout.
  proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: "19878", ALLOW_OPEN_INGEST: "1", DATA_DIR: mkdtempSync(join(tmpdir(), "nw-test-")) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`no port announced (buf: ${buf})`)), 8000);
    proc.stdout.on("data", chunk => {
      buf += chunk.toString();
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(timer); resolve(parseInt(m[1], 10)); }
    });
    proc.on("exit", code => reject(new Error(`server exited early (${code}): ${buf}`)));
  });
  base = `http://127.0.0.1:${port}`;
  await waitForHealth();
});

after(() => { proc?.kill(); });

// ── Tests ─────────────────────────────────────────────────────────────────────

test("GET /api/health returns ok", async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok("events" in body);
  assert.ok("lastPush" in body);
  assert.ok("users" in body);
});

test("POST /api/event ingests a PlayRecord", async () => {
  const rec = {
    username: "testuser",
    trackId: "t-1",
    title: "Test Song",
    album: "Test Album",
    artist: "Test Artist",
    artists: [{ id: "a-1", name: "Test Artist", mbid: null }],
    durationSec: 200,
    playedMs: 150000,
    counted: true,
    playedAt: 1767225600,
    playerName: "Web",
    source: "scrobble",
  };
  const res = await fetch(`${base}/api/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(rec),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.count >= 1);

  // Verify events are retrievable
  const evRes = await fetch(`${base}/api/events/testuser`);
  assert.equal(evRes.status, 200);
  const evs = await evRes.json();
  assert.ok(evs.some(e => e.trackId === "t-1"));
});

test("POST /api/event rejects missing fields", async () => {
  const res = await fetch(`${base}/api/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "x" }),
  });
  assert.equal(res.status, 400);
});

test("POST /api/snapshot + GET /api/stats round-trip", async () => {
  const snap = {
    user: "roundtrip",
    period: "2026",
    kind: "wrapped",
    json: { user: "roundtrip", period: "2026", totalPlays: 42, topArtists: [] },
  };
  const res = await fetch(`${base}/api/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(snap),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.key.includes("roundtrip"));

  const statsRes = await fetch(`${base}/api/stats/roundtrip/2026`);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.ok("wrapped" in stats);
  assert.equal(stats.wrapped.totalPlays, 42); // unwrapped inner report
  assert.equal(stats.wrapped.json, undefined);
});

test("GET /api/stats returns 404 for unknown user", async () => {
  const res = await fetch(`${base}/api/stats/nosuchuser/2026`);
  assert.equal(res.status, 404);
});

test("GET /api/snapshots lists snapshot keys", async () => {
  const res = await fetch(`${base}/api/snapshots`);
  assert.equal(res.status, 200);
  const list = await res.json();
  assert.ok(Array.isArray(list));
  assert.ok(list.length >= 1);
  assert.ok(list[0].key.includes(":"));
});

test("GET / serves dashboard HTML", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.ok(html.includes("Navidrome Wrapped"));
  assert.ok(html.includes("dashboard-main"));
});

test("GET /wrapped/testuser serves story HTML", async () => {
  const res = await fetch(`${base}/wrapped/testuser`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("wrapped-container"));
  // story.js reads the user from window.location.pathname client-side,
  // so the server-side HTML is the same for any user. Verify the page
  // structure is intact.
  assert.ok(html.includes("slide-nav"));
  assert.ok(html.includes("story.js"));
});

test("GET /styles.css serves CSS", async () => {
  const res = await fetch(`${base}/styles.css`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/css/);
  const css = await res.text();
  assert.ok(css.includes("--background"));
  assert.ok(css.includes(".dark"));
});

test("GET /app.js serves JS module", async () => {
  const res = await fetch(`${base}/app.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /javascript/);
});

test("GET /story.js serves JS module", async () => {
  const res = await fetch(`${base}/story.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /javascript/);
});

test("GET /unknown returns 404", async () => {
  const res = await fetch(`${base}/unknown-page-xyz`);
  assert.equal(res.status, 404);
});


test("GET /api/users returns per-user overview", async () => {
  // First push an event so the user shows up
  await fetch(base + '/api/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'overviewuser',
      trackId: 'ov-t1',
      title: 'Overview Track',
      album: 'Overview Album',
      artist: 'Overview Artist',
      artists: [{ id: 'a-ov', name: 'Overview Artist', mbid: null }],
      durationSec: 200,
      playedMs: 180000,
      counted: true,
      playedAt: 1767225600,
      playerName: 'Web',
      source: 'scrobble',
    }),
  });
  const res = await fetch(base + '/api/users');
  assert.equal(res.status, 200);
  const body = await res.json();
  // Shape: { users: [{username, plays, minutes, topArtist}], totals: {users, plays, minutes} }
  assert.ok(Array.isArray(body.users), 'users should be an array');
  assert.ok(body.totals, 'totals should exist');
  assert.ok(typeof body.totals.users === 'number', 'totals.users should be a number');
  assert.ok(typeof body.totals.plays === 'number', 'totals.plays should be a number');
  assert.ok(typeof body.totals.minutes === 'number', 'totals.minutes should be a number');
  // Find our test user
  const u = body.users.find(u => u.username === 'overviewuser');
  assert.ok(u, 'overviewuser should appear in users list');
  assert.ok(typeof u.plays === 'number', 'user should have plays');
  assert.ok(typeof u.minutes === 'number', 'user should have minutes');
  assert.ok('topArtist' in u, 'user should have topArtist key');
  // Users sorted by plays descending
  for (let i = 1; i < body.users.length; i++) {
    assert.ok(body.users[i-1].plays >= body.users[i].plays, 'users should be sorted by plays desc');
  }
});

test("GET /api/users/:user/periods returns available periods", async () => {
  // First push a snapshot for a user
  await fetch(base + '/api/snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user: 'perioduser',
      period: '2026',
      kind: 'wrapped',
      json: { user: 'perioduser', period: '2026', totalPlays: 10 },
    }),
  });
  const res = await fetch(base + '/api/users/perioduser/periods');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.user, 'perioduser');
  assert.ok(Array.isArray(body.periods), 'periods should be an array');
  assert.ok(body.periods.includes('2026'), 'should include the pushed period');
});

test("GET /wrapped/alice serves story HTML with slide structure", async () => {
  const res = await fetch(base + '/wrapped/alice');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.ok(html.includes('wrapped-container'), 'should have wrapped-container');
  assert.ok(html.includes('slide-0'), 'should have slide-0');
  assert.ok(html.includes('story.js'), 'should load story.js');
  assert.ok(html.includes('signin-overlay'), 'should have sign-in overlay');
  assert.ok(html.includes('slide-nav'), 'should have slide navigation');
});

test("GET /wrapped (bare) serves the sign-in overlay HTML", async () => {
  // The bug: /^\/wrapped\/([^/]+)$/ required a user segment, so bare /wrapped
  // 404'd and the sign-in overlay (linked from index.html) was unreachable.
  const res = await fetch(`${base}/wrapped`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.ok(html.includes("signin-overlay"), "should include the sign-in overlay container");
  assert.ok(html.includes("signin-user-list"), "overlay user list should be present");
  assert.ok(html.includes("wrapped-container"), "story slides container should be present");
  assert.ok(html.includes("story.js"), "should load story.js");
});

test("GET /wrapped/<user> still serves slides HTML", async () => {
  const res = await fetch(`${base}/wrapped/someuser`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.ok(html.includes("wrapped-container"), "should serve wrapped.html");
  assert.ok(html.includes("slide-0"), "should have slide-0");
  assert.ok(html.includes("slide-nav"), "should have slide navigation");
  assert.ok(html.includes("story.js"), "should load story.js");
});

test("GET /wrapped/<user> with a percent-encoded username works", async () => {
  // "some user" → "some%20user" in the URL. Server should serve wrapped.html
  // (the user segment is decoded client-side by story.js, but the server must
  // not 404 on the encoded form).
  const res = await fetch(`${base}/wrapped/some%20user`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("wrapped-container"), "encoded user should still serve wrapped.html");
  assert.ok(html.includes("story.js"), "should load story.js");
});

test("GET /api/stats/<encoded-user>/<period> decodes the username", async () => {
  // Push a snapshot for a user with a space in the name.
  await fetch(base + "/api/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: "encoded user",
      period: "2026",
      kind: "wrapped",
      json: { user: "encoded user", period: "2026", totalPlays: 7 },
    }),
  });
  // Fetch with the encoded form — server must decodeURIComponent the capture.
  const res = await fetch(`${base}/api/stats/${encodeURIComponent("encoded user")}/2026`);
  assert.equal(res.status, 200);
  const stats = await res.json();
  assert.ok("wrapped" in stats, "should find the snapshot for the decoded username");
  assert.equal(stats.wrapped.totalPlays, 7);
});

test("GET /api/users/<encoded-user>/periods works with encoded username", async () => {
  // Push a snapshot for a user with special chars.
  await fetch(base + "/api/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: "test user with spaces",
      period: "2026-W49",
      kind: "wrapped",
      json: { user: "test user with spaces", period: "2026-W49", totalPlays: 3 },
    }),
  });
  const encoded = encodeURIComponent("test user with spaces");
  const res = await fetch(`${base}/api/users/${encoded}/periods`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.user, "test user with spaces");
  assert.ok(Array.isArray(body.periods));
  assert.ok(body.periods.includes("2026-W49"), "should include the pushed period");
});

test("path traversal is blocked", async () => {
  const res = await fetch(`${base}/../package.json`);
  // Node's URL normalizes ../ before it reaches the handler, so this
  // resolves to /package.json which doesn't exist in public/ → 404
  assert.equal(res.status, 404);
});
test("POST /api/users-list makes 0-play users appear in GET /api/users", async () => {
  const post = await fetch(`${base}/api/users-list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ users: [{ username: "ghost-user", name: "Ghost", plays: 0 }, { username: "testuser" }] }),
  });
  assert.equal(post.status, 200);
  const bad = await fetch(`${base}/api/users-list`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(bad.status, 400);
  const body = await (await fetch(`${base}/api/users`)).json();
  const ghost = body.users.find(u => u.username === "ghost-user");
  assert.ok(ghost, "ghost-user listed");
  assert.equal(ghost.plays, 0);
  assert.equal(ghost.minutes, 0);
  assert.equal(ghost.topArtist, null);
  // union: users with events but not pushed are still shown
  assert.ok(body.totals.users >= body.users.length);
});
