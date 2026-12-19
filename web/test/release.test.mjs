// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** release.test.mjs — release-hardening options: concurrency caps, PUBLIC_STATS, session/credential TTLs. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson, seed } from "./helpers.mjs";

const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
let nd;
async function boot(env = {}) {
  nd ??= await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
  const s = await startService({ TOKEN: "t0k", NAVIDROME_URL: nd.url, ...env });
  s.auth = { Authorization: "Bearer t0k" };
  await Promise.all(["alice", "bob"].map(async (u) => {
    await postJson(s.base, "/api/snapshot", { user: u, period: "2026", kind: "wrapped", json: { period: "2026", totalPlays: 3, totalListeningMs: 1000,
      topTracks: [], topArtists: [], topAlbums: [], topGenres: [], hourHistogram: new Array(24).fill(1), weekdayHistogram: new Array(7).fill(1), longestStreakDays: 1, newArtists: [] } }, s.auth);
    await postJson(s.base, "/api/event", { username: u, trackId: "slow", title: "T", artist: "A", playedAt: 1700000000, durationSec: 200 }, s.auth);
    await postJson(s.base, "/api/event", { username: u, trackId: "t1", title: "T1", artist: "A", playedAt: 1700000100, durationSec: 200 }, s.auth);
  }));
  s.login = async (u = "alice") => cookieOf(await postJson(s.base, "/api/login", { username: u, password: "pw-" + u }));
  return s;
}
after(() => nd?.close());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Start a /api/preview request and read just its headers, leaving the body open. */
async function openPreview(s, cookie, id = "slow") {
  const ac = new AbortController();
  const r = await fetch(`${s.base}/api/preview/${id}`, { headers: { cookie }, signal: ac.signal });
  return { r, ac };
}

test("PREVIEW_MAX_CONCURRENT: 429 + Retry-After over the cap, recovers after abort", async () => {
  const s = await boot({ PREVIEW_MAX_CONCURRENT: "2" });
  try {
    const cookie = await s.login();
    const a = await openPreview(s, cookie), b = await openPreview(s, cookie);
    assert.equal(a.r.status, 200); assert.equal(b.r.status, 200);
    const c = await fetch(`${s.base}/api/preview/slow`, { headers: { cookie } });
    assert.equal(c.status, 429);
    assert.ok(Number(c.headers.get("retry-after")) > 0);
    // another session is not affected
    const bob = await s.login("bob");
    const o = await openPreview(s, bob); assert.equal(o.r.status, 200); o.ac.abort();
    a.ac.abort(); // client disconnect frees the slot
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) { await wait(100); const d = await openPreview(s, cookie); ok = d.r.status === 200; d.ac.abort(); }
    assert.ok(ok, "slot released after abort");
    b.ac.abort();
    // upstream error (track gone) must not leak slots either
    for (let i = 0; i < 6; i++) await fetch(`${s.base}/api/preview/t1`, { headers: { cookie } }).then((r) => r.arrayBuffer());
    const e = await openPreview(s, cookie); assert.equal(e.r.status, 200); e.ac.abort();
  } finally { s.stop(); }
});

test("preview/cover caps default to generous values; 0 = unlimited", async () => {
  const s = await boot({ PREVIEW_MAX_CONCURRENT: "0" });
  try {
    const cookie = await s.login();
    const open = await Promise.all(Array.from({ length: 12 }, () => openPreview(s, cookie)));
    assert.ok(open.every((o) => o.r.status === 200));
    open.forEach((o) => o.ac.abort());
  } finally { s.stop(); }
  const d = await boot();
  try {
    const cookie = await d.login();
    const open = await Promise.all(Array.from({ length: 5 }, () => openPreview(d, cookie)));
    assert.ok(open.every((o) => o.r.status === 200), "3-5 in flight never trips the default cap");
    open.forEach((o) => o.ac.abort());
    const covers = await Promise.all(Array.from({ length: 8 }, () => fetch(`${d.base}/api/cover/t1`, { headers: { cookie } })));
    assert.ok(covers.every((r) => r.status !== 429));
  } finally { d.stop(); }
});

test("COVER_MAX_CONCURRENT=1: parallel covers beyond the cap get 429, then recover", async () => {
  const s = await boot({ COVER_MAX_CONCURRENT: "1" });
  try {
    const cookie = await s.login();
    const rs = await Promise.all(Array.from({ length: 6 }, () => fetch(`${s.base}/api/cover/t1`, { headers: { cookie } })));
    assert.ok(rs.some((r) => r.status === 429), "some rejected: " + rs.map((r) => r.status));
    await Promise.all(rs.map((r) => r.arrayBuffer()));
    await wait(100);
    assert.notEqual((await fetch(`${s.base}/api/cover/t1`, { headers: { cookie } })).status, 429);
  } finally { s.stop(); }
});

test("PUBLIC_STATS default (1): overview endpoints are open", async () => {
  const s = await boot();
  try {
    const u = await (await fetch(s.base + "/api/users")).json();
    assert.deepEqual(u.users.map((x) => x.username).sort(), ["alice", "bob"]);
    assert.ok(u.users[0].plays > 0 && !("restricted" in u));
    assert.equal((await fetch(s.base + "/api/snapshots")).status, 200);
    // 2 stored snapshots (2026) + one computed entry per user for the year of its record (2023)
    assert.equal((await (await fetch(s.base + "/api/snapshots")).json()).length, 4);
    assert.equal((await fetch(s.base + "/api/users/alice/periods")).status, 200);
    const h = await (await fetch(s.base + "/api/health")).json();
    assert.deepEqual(Object.keys(h).sort(), ["events", "lastPush", "ok", "snapshots", "users"]);
  } finally { s.stop(); }
});

test("PUBLIC_STATS=0: signed out sees nothing, signed in sees own snapshots and the overview", async () => {
  const s = await boot({ PUBLIC_STATS: "0" });
  try {
    const u = await (await fetch(s.base + "/api/users")).json();
    assert.deepEqual(u, { restricted: true, users: [], totals: { users: 0, plays: 0, minutes: 0 } });
    assert.deepEqual(await (await fetch(s.base + "/api/health")).json(), { ok: true });
    assert.deepEqual(await (await fetch(s.base + "/api/snapshots")).json(), []);
    assert.equal((await fetch(s.base + "/api/users/alice/periods")).status, 401);
    const blob = JSON.stringify(u);
    assert.ok(!/alice|bob/.test(blob));
    const cookie = await s.login();
    const full = await (await fetch(s.base + "/api/users", { headers: { cookie } })).json();
    assert.equal(full.users.length, 2);
    assert.equal(Object.keys(await (await fetch(s.base + "/api/health", { headers: { cookie } })).json()).length, 5);
    const snaps = await (await fetch(s.base + "/api/snapshots", { headers: { cookie } })).json();
    assert.deepEqual([...new Set(snaps.map((x) => x.user))], ["alice"]);
    assert.equal((await fetch(s.base + "/api/users/alice/periods", { headers: { cookie } })).status, 200);
    assert.equal((await fetch(s.base + "/api/blend?a=alice&b=bob&period=all")).status, 401);
  } finally { s.stop(); }
});

test("SESSION_TTL_HOURS: session expires; SUBSONIC_TOKEN_TTL_HOURS drops preview credentials only", async () => {
  const s = await boot({ SESSION_TTL_HOURS: "0.0004" }); // ~1.4 s
  try {
    const cookie = await s.login();
    const sc = await postJson(s.base, "/api/login", { username: "alice", password: "pw-alice" });
    assert.match(sc.headers.get("set-cookie"), /Max-Age=[12]$/);
    assert.equal((await (await fetch(s.base + "/api/session", { headers: { cookie } })).json()).user, "alice");
    await wait(1700);
    assert.equal((await (await fetch(s.base + "/api/session", { headers: { cookie } })).json()).user, null);
  } finally { s.stop(); }
  const t = await boot({ SUBSONIC_TOKEN_TTL_HOURS: "0.0004" });
  try {
    const cookie = await t.login();
    assert.equal((await openPreview(t, cookie).then((o) => (o.ac.abort(), o.r))).status, 200);
    assert.equal((await (await fetch(`${t.base}/api/soundtrack/alice/all`, { headers: { cookie } })).json()).enabled, true);
    await wait(1700);
    assert.equal((await fetch(`${t.base}/api/preview/slow`, { headers: { cookie } })).status, 409);
    assert.equal((await (await fetch(`${t.base}/api/soundtrack/alice/all`, { headers: { cookie } })).json()).enabled, false);
    assert.equal((await (await fetch(t.base + "/api/session", { headers: { cookie } })).json()).user, "alice", "session itself survives");
    const again = await t.login();
    assert.equal((await openPreview(t, again).then((o) => (o.ac.abort(), o.r))).status, 200);
  } finally { t.stop(); }
});

test("Secure cookie only behind a trusted TLS proxy", async () => {
  for (const [env, hdr, want] of [[{}, { "X-Forwarded-Proto": "https" }, false], [{ TRUST_PROXY: "1" }, { "X-Forwarded-Proto": "https" }, true], [{ TRUST_PROXY: "1" }, {}, false]]) {
    const s = await boot(env);
    try {
      const r = await postJson(s.base, "/api/login", { username: "alice", password: "pw-alice" }, hdr);
      assert.equal(/; Secure/.test(r.headers.get("set-cookie")), want);
    } finally { s.stop(); }
  }
});

test("TOKEN unset: service refuses to start", async () => {
  await assert.rejects(startService({ TOKEN: "", ALLOW_OPEN_INGEST: "" }), /FATAL.*TOKEN/s);
});
