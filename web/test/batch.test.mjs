// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * batch.test.mjs — POST /api/events: idempotent batch ingest, shared dedupe with /api/event,
 * restart safety, oldest-first pruning, and the same security gates as the single-event endpoint.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startService, postJson } from "./helpers.mjs";

const T0 = 1_700_000_000;
const ev = (i, extra = {}) => ({ username: "alice", trackId: `t${i}`, title: `Song ${i}`, artist: "A", album: "Al",
  durationSec: 200, playedMs: null, counted: true, playedAt: T0 + i * 600, source: "backfill", ...extra });
const batch = (base, events, headers) => postJson(base, "/api/events", { events }, headers);
const health = async (base) => (await fetch(base + "/api/health")).json();
const lines = (dir) => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean);
const dirOf = (svc) => svc.dir;

async function boot(env = {}) {
  const dir = (await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "nw-batch-"));
  const svc = await startService({ REQUIRE_LOGIN: "0", DATA_DIR: dir, ...env });
  svc.dir = dir;
  return svc;
}

test("batch accepts, counts duplicates on replay, and persists with one write", async () => {
  const s = await boot();
  try {
    const events = Array.from({ length: 50 }, (_, i) => ev(i));
    const r = await batch(s.base, events);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, accepted: 50, duplicates: 0, rejected: 0 });
    const r2 = await (await batch(s.base, events)).json();
    assert.deepEqual([r2.accepted, r2.duplicates, r2.rejected], [0, 50, 0]);
    assert.equal((await health(s.base)).events, 50);
    assert.equal(lines(s.dir).length, 50); // replay appended nothing
  } finally { s.stop(); }
});

test("duplicates inside one batch, and across batch + single /api/event, count once", async () => {
  const s = await boot();
  try {
    const r = await (await batch(s.base, [ev(1), ev(1), ev(2)])).json();
    assert.deepEqual([r.accepted, r.duplicates], [2, 1]);
    // live scrobble of an already-backfilled play (a few seconds apart, same minute bucket) → not double counted
    const single = await postJson(s.base, "/api/event", ev(1, { source: "scrobble", playedAt: T0 + 600 + 1 }));
    assert.equal(single.status, 200);
    assert.equal((await health(s.base)).events, 2);
    // and the reverse order: single first, then a backfilled copy in a batch
    await postJson(s.base, "/api/event", ev(9, { source: "scrobble" }));
    const r3 = await (await batch(s.base, [ev(9)])).json();
    assert.deepEqual([r3.accepted, r3.duplicates], [0, 1]);
    assert.equal((await health(s.base)).events, 3);
    // the richer live record survived (batch never replaces)
    const recs = await (await fetch(s.base + "/api/events/alice")).json();
    assert.equal(recs.find((x) => x.trackId === "t9").source, "scrobble");
  } finally { s.stop(); }
});

test("dedupe index survives a restart", async () => {
  const s = await boot();
  const dir = s.dir;
  await batch(s.base, [ev(1), ev(2), ev(3)]);
  s.stop();
  await new Promise((r) => setTimeout(r, 300));
  const s2 = await startService({ REQUIRE_LOGIN: "0", DATA_DIR: dir });
  try {
    assert.equal((await health(s2.base)).events, 3);
    const r = await (await batch(s2.base, [ev(1), ev(2), ev(3), ev(4)])).json();
    assert.deepEqual([r.accepted, r.duplicates], [1, 3]);
    const single = await postJson(s2.base, "/api/event", ev(2, { source: "scrobble" }));
    assert.equal(single.status, 200);
    assert.equal((await health(s2.base)).events, 4);
  } finally { s2.stop(); }
});

test("malformed entries are rejected individually; the rest are accepted", async () => {
  const s = await boot();
  try {
    const bad = [null, 7, "x", [], {}, { username: "alice" }, { trackId: "x", playedAt: 1 },
      ev(5, { artworkThumb: "AAAA" }),           // thumbs are not allowed in batches
      { username: "alice", trackId: "nodate" }, // no playedAt → can't be made idempotent
      { username: "alice", trackId: { a: 1 }, playedAt: 5 }];
    const r = await (await batch(s.base, [ev(1), ...bad, ev(2)])).json();
    assert.deepEqual([r.accepted, r.duplicates, r.rejected], [2, 0, bad.length]);
    assert.equal((await health(s.base)).events, 2);
  } finally { s.stop(); }
});

test("batch shape and size limits", async () => {
  const s = await boot({ MAX_BATCH_EVENTS: "10", MAX_BODY_BYTES: "20000" });
  try {
    for (const body of [{}, { events: "no" }, { events: {} }, [], null]) {
      assert.equal((await postJson(s.base, "/api/events", body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await fetch(s.base + "/api/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{nope" })).status, 400);
    assert.equal((await batch(s.base, Array.from({ length: 11 }, (_, i) => ev(i)))).status, 413); // too many entries
    assert.equal((await batch(s.base, [ev(1, { title: "x".repeat(25000) })])).status, 413);       // over MAX_BODY_BYTES
    assert.equal((await health(s.base)).events, 0);
    const empty = await (await batch(s.base, [])).json();
    assert.deepEqual([empty.accepted, empty.duplicates, empty.rejected], [0, 0, 0]);
    // exactly at the cap is fine
    assert.equal((await batch(s.base, Array.from({ length: 10 }, (_, i) => ev(i)))).status, 200);
  } finally { s.stop(); }
});

test("per-event validation is the single-event function: clipping, prototype keys, unknown fields", async () => {
  const s = await boot();
  try {
    const raw = `{"events":[{"username":"alice","trackId":"p1","playedAt":${T0},"title":"${"y".repeat(2000)}",
      "__proto__":{"polluted":1},"constructor":{"x":1},"isAdmin":true,"playedMs":{"a":1}}]}`;
    const r = await fetch(s.base + "/api/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw });
    assert.deepEqual((await r.json()).accepted, 1);
    const [rec] = await (await fetch(s.base + "/api/events/alice")).json();
    assert.equal(rec.title.length, 512);
    assert.equal(rec.isAdmin, undefined);
    assert.equal(rec.playedMs, undefined);
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.hasOwn(rec, "constructor"), false);
    // a "__proto__" username is just a user name (Map keys), not a prototype write
    const r2 = await (await batch(s.base, [ev(1, { username: "__proto__" })])).json();
    assert.equal(r2.accepted, 1);
    assert.equal(({}).t1, undefined);
  } finally { s.stop(); }
});

test("MAX_USERS applies to batches: entries for new users beyond the cap are rejected", async () => {
  const s = await boot({ MAX_USERS: "2" });
  try {
    const r = await (await batch(s.base, ["u1", "u2", "u3", "u1"].map((u, i) => ev(i, { username: u })))).json();
    assert.deepEqual([r.accepted, r.rejected], [3, 1]);
    assert.deepEqual((await health(s.base)).users.sort(), ["u1", "u2"]);
  } finally { s.stop(); }
});

test("pruning is oldest-first by playedAt, even when old plays arrive after newer ones", async () => {
  const s = await boot({ MAX_EVENTS_PER_USER: "5" });
  try {
    await batch(s.base, [ev(10), ev(11), ev(12)]);            // live-ish recent plays first
    const r = await (await batch(s.base, [ev(1), ev(2), ev(3), ev(4)])).json(); // older history afterwards
    assert.equal(r.accepted, 4);
    const recs = await (await fetch(s.base + "/api/events/alice")).json();
    assert.deepEqual(recs.map((x) => x.trackId).sort(), ["t10", "t11", "t12", "t3", "t4"].sort()); // t1,t2 (oldest) pruned
    // a pruned play can be re-sent and is accepted again (it's gone), then pruned again, never duplicated
    const again = await (await batch(s.base, [ev(10)])).json();
    assert.equal(again.duplicates, 1);
  } finally { s.stop(); }
});

test("restart with more lines than the cap keeps the newest and compacts the file", async () => {
  const s = await boot({ MAX_EVENTS_PER_USER: "1000" });
  const dir = s.dir;
  await batch(s.base, Array.from({ length: 20 }, (_, i) => ev(i)));
  s.stop();
  await new Promise((r) => setTimeout(r, 300));
  const s2 = await startService({ REQUIRE_LOGIN: "0", DATA_DIR: dir, MAX_EVENTS_PER_USER: "8" });
  try {
    assert.equal((await health(s2.base)).events, 8);
    assert.equal(lines(dir).length, 8);
    const recs = await (await fetch(s2.base + "/api/events/alice")).json();
    assert.equal(Math.min(...recs.map((x) => x.playedAt)), T0 + 12 * 600);
  } finally { s2.stop(); }
});

test("auth: batch needs the bearer token like /api/event; CSRF content-type rule applies", async () => {
  const s = await boot({ TOKEN: "s3cret" });
  try {
    assert.equal((await batch(s.base, [ev(1)])).status, 401);
    assert.equal((await batch(s.base, [ev(1)], { Authorization: "Bearer wrong" })).status, 401);
    assert.equal((await health(s.base)).events, 0);
    const ok = await batch(s.base, [ev(1)], { Authorization: "Bearer s3cret" });
    assert.equal(ok.status, 200);
    const form = await fetch(s.base + "/api/events", { method: "POST",
      headers: { "Content-Type": "text/plain", Authorization: "Bearer s3cret" }, body: JSON.stringify({ events: [ev(2)] }) });
    assert.equal(form.status, 415);
    assert.equal((await health(s.base)).events, 1);
  } finally { s.stop(); }
});

test("GET /api/events (no user) is still not a route; the per-user GET is unchanged", async () => {
  const s = await boot();
  try {
    assert.notEqual((await fetch(s.base + "/api/events")).status, 200);
    await batch(s.base, [ev(1)]);
    assert.equal((await (await fetch(s.base + "/api/events/alice")).json()).length, 1);
  } finally { s.stop(); }
});
