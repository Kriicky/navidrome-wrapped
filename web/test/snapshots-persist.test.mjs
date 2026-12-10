// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * snapshots-persist.test.mjs — snapshots.json persistence across restarts.
 */
process.env.REQUIRE_LOGIN = "0";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");

async function boot(dir = mkdtempSync(join(tmpdir(), "nw-s-")), env = {}) {
  const proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: "19960", ALLOW_OPEN_INGEST: "1", DATA_DIR: dir, ...env },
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
const stop = (r) => new Promise(res => { r.proc.removeAllListeners("exit"); r.proc.once("exit", res); r.proc.kill(); });
const snap = (user, period, kind = "wrapped", json = { n: 1 }) => ({ user, period, kind, generatedAt: "2026-12-01T00:00:00Z", json });
const push = (base, body) => fetch(base + "/api/snapshot", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const count = async (base) => (await (await fetch(`${base}/api/snapshots`)).json()).length;

test("snapshots survive restart; SIGTERM flushes before the debounce fires", async () => {
  const r1 = await boot();
  for (let i = 0; i < 5; i++) assert.equal((await push(r1.base, snap("alice", "2026", "wrapped", { n: i }))).status, 200);
  await push(r1.base, snap("bob", "2026-11", "stats", { x: [1, 2] }));
  const before = await (await fetch(`${r1.base}/api/stats/alice/2026`)).text();
  await stop(r1); // immediate SIGTERM: file must exist anyway
  const file = join(r1.dir, "snapshots.json");
  assert.ok(existsSync(file));
  assert.ok(!existsSync(file + ".tmp"));
  assert.equal(statSync(file).mode & 0o777, 0o644);
  const r2 = await boot(r1.dir);
  try {
    assert.equal(await count(r2.base), 2);
    assert.equal(await (await fetch(`${r2.base}/api/stats/alice/2026`)).text(), before);
  } finally { await stop(r2); }
});

test("debounced write lands without a signal", async () => {
  const r = await boot();
  try {
    await push(r.base, snap("alice", "2026"));
    await new Promise(res => setTimeout(res, 1200));
    assert.equal(JSON.parse(readFileSync(join(r.dir, "snapshots.json"), "utf8")).snapshots.length, 1);
  } finally { await stop(r); }
});

test("corrupt snapshots.json warns and starts empty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-s-"));
  writeFileSync(join(dir, "snapshots.json"), "{not json");
  const r = await boot(dir);
  try {
    assert.match(r.err, /snapshots\.json is corrupt/);
    assert.equal(await count(r.base), 0);
    assert.equal((await push(r.base, snap("a", "p"))).status, 200);
  } finally { await stop(r); }
});

test("invalid and oversized entries are dropped on load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-s-"));
  writeFileSync(join(dir, "snapshots.json"), JSON.stringify({ snapshots: [
    snap("ok", "2026"),
    { user: "", period: "p", kind: "k" },
    { user: "u", period: "p", kind: "k", json: [1] },
    "junk", null,
    snap("big", "2026", "wrapped", { blob: "x".repeat(5000) }),
  ] }));
  const r = await boot(dir, { MAX_BODY_BYTES: "2000" });
  try {
    assert.match(r.err, /dropped 5 /);
    const list = await (await fetch(`${r.base}/api/snapshots`)).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].user, "ok");
  } finally { await stop(r); }
});

test("MAX_SNAPSHOTS enforced on load (newest kept)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-s-"));
  writeFileSync(join(dir, "snapshots.json"), JSON.stringify({
    snapshots: [1, 2, 3, 4, 5].map(i => snap("u" + i, "2026")) }));
  const r = await boot(dir, { MAX_SNAPSHOTS: "3" });
  try {
    assert.match(r.err, /dropped 2 /);
    const users = (await (await fetch(`${r.base}/api/snapshots`)).json()).map(s => s.user).sort();
    assert.deepEqual(users, ["u3", "u4", "u5"]);
  } finally { await stop(r); }
});
