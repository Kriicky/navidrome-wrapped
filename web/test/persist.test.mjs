// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * persist.test.mjs — users.json persistence + listening-minutes rule + formatMinutes.
 */
// Legacy suite predates login: exercise the open-reads mode (auth is covered in auth.test.mjs).
process.env.REQUIRE_LOGIN = "0";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, readFileSync as rf } from "node:fs";
import { tmpdir } from "node:os";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", "server.mjs");

async function boot(dir = mkdtempSync(join(tmpdir(), "nw-p-")), env = {}) {
  const proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: "19950", ALLOW_OPEN_INGEST: "1", DATA_DIR: dir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const r = { proc, dir, err: "" };
  proc.stderr.on("data", c => { r.err += c; });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("no port: " + buf + r.err)), 8000);
    proc.stdout.on("data", c => {
      buf += c;
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(t); resolve(+m[1]); }
    });
    proc.on("exit", code => reject(new Error(`exited ${code}: ${buf}${r.err}`)));
  });
  r.base = `http://127.0.0.1:${port}`;
  return r;
}
const post = (base, path, body) => fetch(base + path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const stop = (r) => new Promise(res => { r.proc.removeAllListeners("exit"); r.proc.once("exit", res); r.proc.kill(); });
const names = async (base) => (await (await fetch(`${base}/api/users`)).json()).users.map(u => u.username).sort();

test("users list survives restart (zero-play users, names kept, no duplicates)", async () => {
  const r1 = await boot();
  const res = await post(r1.base, "/api/users-list", { users: [
    { username: "alice", name: "Alice A", isAdmin: true }, { username: "bob" }, "carol"] });
  assert.equal(res.status, 200);
  await post(r1.base, "/api/users-list", { users: [{ username: "bob" }] }); // re-push, no dupes
  const file = join(r1.dir, "users.json");
  assert.ok(existsSync(file));
  assert.ok(!existsSync(file + ".tmp"), "temp file renamed away");
  assert.equal(statSync(file).mode & 0o777, 0o644);
  await stop(r1);
  const r2 = await boot(r1.dir);
  try {
    assert.deepEqual(await names(r2.base), ["alice", "bob", "carol"]);
    const alice = (await (await fetch(`${r2.base}/api/users`)).json()).users.find(u => u.username === "alice");
    assert.equal(alice.name, "Alice A");
    assert.equal(alice.plays, 0);
  } finally { await stop(r2); }
});

test("users.json load caps at MAX_USERS and skips invalid entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-p-"));
  writeFileSync(join(dir, "users.json"), JSON.stringify({ users: [
    { username: "a" }, { username: "" }, { nope: 1 }, 42, { username: "b" }, { username: "c" }, { username: "a" }] }));
  const r = await boot(dir, { MAX_USERS: "2" });
  try { assert.deepEqual(await names(r.base), ["a", "b"]); } finally { await stop(r); }
});

test("corrupt users.json: warns and starts empty, no crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-p-"));
  writeFileSync(join(dir, "users.json"), "{{{ garbage");
  const r = await boot(dir);
  try {
    assert.deepEqual(await names(r.base), []);
    assert.match(r.err, /users\.json is corrupt/);
    // still usable: a push rewrites a valid file
    await post(r.base, "/api/users-list", { users: [{ username: "z" }] });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "users.json"), "utf8")).users.map(u => u.username), ["z"]);
  } finally { await stop(r); }
});

test("minutes: null playedMs falls back to durationSec when counted; uncounted adds 0", async () => {
  const r = await boot();
  try {
    const rec = { username: "m", artist: "A", playedMs: null, durationSec: 351.62, counted: true };
    await post(r.base, "/api/event", { ...rec, trackId: "t1", playedAt: 1700000000 });
    await post(r.base, "/api/event", { ...rec, trackId: "t2", counted: false, playedAt: 1700001000 });
    await post(r.base, "/api/event", { ...rec, trackId: "t3", playedMs: 30000, playedAt: 1700002000 });
    const u = (await (await fetch(`${r.base}/api/users`)).json()).users.find(x => x.username === "m");
    assert.equal(u.plays, 3);
    assert.ok(Math.abs(u.minutes - (351.62 / 60 + 0.5)) < 0.01, `minutes=${u.minutes}`);
    const one = await boot();
    try {
      await post(one.base, "/api/event", { ...rec, trackId: "t1", playedAt: 1700000000 });
      const o = (await (await fetch(`${one.base}/api/users`)).json()).users[0];
      assert.ok(Math.abs(o.minutes - 5.86) < 0.01, `minutes=${o.minutes}`);
    } finally { await stop(one); }
  } finally { await stop(r); }
});

test("formatMinutes (public/app.js) never shows 0m for a nonzero listen", () => {
  const src = rf(join(HERE, "..", "public", "app.js"), "utf8");
  const m = src.match(/function formatMinutes\(mins\) \{[\s\S]*?\n\}/);
  assert.ok(m, "formatMinutes found");
  const fm = vm.runInNewContext(`(${m[0].replace("function formatMinutes", "function")})`);
  assert.equal(fm(0.5), "<1m");
  assert.equal(fm(5.86), "5.9m");
  assert.equal(fm(42), "42m");
  assert.equal(fm(3500), "58h 20m");
  assert.equal(fm(120), "2h");
  assert.equal(fm(0), "0m");
});
