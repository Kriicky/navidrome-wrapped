// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * hardening.test.mjs — body limit, __proto__ kind, colon keys, disk reload.
 * Each suite boots its own server with an isolated DATA_DIR.
 */
// Legacy suite predates login: exercise the open-reads mode (auth is covered in auth.test.mjs).
process.env.REQUIRE_LOGIN = "0";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");

async function boot(env = {}, dir = mkdtempSync(join(tmpdir(), "nw-h-"))) {
  const proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: "19900", ALLOW_OPEN_INGEST: "1", DATA_DIR: dir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("no port: " + buf)), 8000);
    proc.stdout.on("data", c => {
      buf += c;
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(t); resolve(+m[1]); }
    });
    proc.on("exit", code => reject(new Error(`exited ${code}: ${buf}`)));
  });
  return { proc, base: `http://127.0.0.1:${port}`, dir };
}
const post = (base, path, body, headers = {}) => fetch(base + path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

let s;
before(async () => { s = await boot({ MAX_BODY_BYTES: "2048", MAX_EVENTS_PER_USER: "5" }); });
after(() => s?.proc.kill());

test("oversized body → 413 (event + snapshot)", async () => {
  const big = { username: "u", trackId: "t", pad: "x".repeat(5000) };
  assert.equal((await post(s.base, "/api/event", big)).status, 413);
  assert.equal((await post(s.base, "/api/snapshot", { user: "u", period: "p", kind: "k", json: { pad: "x".repeat(5000) } })).status, 413);
  // server still healthy and normal bodies still work
  assert.equal((await post(s.base, "/api/event", { username: "ok", trackId: "t" })).status, 200);
});

test("events capped per user (oldest dropped)", async () => {
  for (let i = 0; i < 9; i++) await post(s.base, "/api/event", { username: "capped", trackId: `t${i}` });
  const evs = await (await fetch(`${s.base}/api/events/capped`)).json();
  assert.equal(evs.length, 5);
  assert.deepEqual(evs.map(e => e.trackId), ["t4", "t5", "t6", "t7", "t8"]);
});

test("kind '__proto__' is returned by /api/stats", async () => {
  const r = await post(s.base, "/api/snapshot", { user: "pp", period: "2026", kind: "__proto__", json: { totalPlays: 7 } });
  assert.equal(r.status, 200);
  const stats = await (await fetch(`${s.base}/api/stats/pp/2026`)).json();
  assert.equal(Object.hasOwn(stats, "__proto__"), true);
  assert.equal(stats["__proto__"].totalPlays, 7);
});

test("usernames containing ':' don't collide or mis-split", async () => {
  await post(s.base, "/api/snapshot", { user: "a:b", period: "2026", kind: "wrapped", json: { who: "a:b" } });
  await post(s.base, "/api/snapshot", { user: "a", period: "b:2026", kind: "wrapped", json: { who: "a" } });
  const r1 = await (await fetch(`${s.base}/api/stats/${encodeURIComponent("a:b")}/2026`)).json();
  assert.equal(r1.wrapped.who, "a:b");
  const r2 = await (await fetch(`${s.base}/api/stats/a/${encodeURIComponent("b:2026")}`)).json();
  assert.equal(r2.wrapped.who, "a");
  const periods = await (await fetch(`${s.base}/api/users/${encodeURIComponent("a:b")}/periods`)).json();
  assert.deepEqual(periods.periods, ["2026"]);
});

test("snapshot with non-string fields is rejected", async () => {
  assert.equal((await post(s.base, "/api/snapshot", { user: {}, period: "p", kind: "k" })).status, 400);
});

test("events reload from events.jsonl on startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-reload-"));
  const lines = [
    { username: "disk", trackId: "d1" },
    { username: "disk", trackId: "d2" },
    { username: "other", trackId: "o1" },
  ].map(r => JSON.stringify(r));
  writeFileSync(join(dir, "events.jsonl"), lines.join("\n") + "\nnot json\n");
  const r = await boot({}, dir);
  try {
    const health = await (await fetch(`${r.base}/api/health`)).json();
    assert.equal(health.events, 3);
    assert.deepEqual(health.users.sort(), ["disk", "other"]);
    const evs = await (await fetch(`${r.base}/api/events/disk`)).json();
    assert.deepEqual(evs.map(e => e.trackId), ["d1", "d2"]);
  } finally { r.proc.kill(); }
});

test("flush then restart round-trips events", async () => {
  const r1 = await boot();
  await post(r1.base, "/api/event", { username: "rt", trackId: "x1" });
  await new Promise(r => setTimeout(r, 300)); // let async flush land
  r1.proc.kill();
  assert.match(readFileSync(join(r1.dir, "events.jsonl"), "utf8"), /x1/);
  const r2 = await boot({}, r1.dir);
  try {
    const evs = await (await fetch(`${r2.base}/api/events/rt`)).json();
    assert.equal(evs[0].trackId, "x1");
  } finally { r2.proc.kill(); }
});
