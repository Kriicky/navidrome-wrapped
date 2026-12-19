// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
// Legacy suite predates login: exercise the open-reads mode (auth is covered in auth.test.mjs).
process.env.REQUIRE_LOGIN = "0";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");
let nextPort = 19980; // distinct from persist (19950) and hardening (19900+) — files run in parallel

async function boot(env = {}, dir = mkdtempSync(join(tmpdir(), "nw-sec-"))) {
  const port = nextPort++;
  const proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: String(port), ALLOW_OPEN_INGEST: "1", DATA_DIR: dir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("no start: " + buf)), 8000);
    proc.stdout.on("data", (c) => { buf += c; if (/listening on/.test(buf)) { clearTimeout(t); resolve(); } });
    proc.on("exit", (code) => reject(new Error(`exit ${code}: ${buf}`)));
  });
  return { base: `http://127.0.0.1:${port}`, port, dir, stop: () => proc.kill() };
}
const J = { "Content-Type": "application/json" };
const post = (base, path, body, headers = J) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const ev = (o = {}) => ({ username: "u", trackId: "t", playedAt: 6000, source: "scrobble", ...o });

test("token auth: POST 401 without/with wrong token, 200 with token; GET open", async () => {
  const s = await boot({ TOKEN: "sekret" });
  try {
    assert.equal((await post(s.base, "/api/event", ev())).status, 401);
    assert.equal((await post(s.base, "/api/event", ev(), { ...J, Authorization: "Bearer nope" })).status, 401);
    assert.equal((await post(s.base, "/api/snapshot", {}, { ...J, Authorization: "Basic sekret" })).status, 401);
    assert.equal((await post(s.base, "/api/event", ev(), { ...J, Authorization: "Bearer sekret" })).status, 200);
    assert.equal((await fetch(s.base + "/api/health")).status, 200);
  } finally { s.stop(); }
});

test("non-loopback HOST with TOKEN: GETs stay open (browser case), POSTs need token", async () => {
  const s = await boot({ HOST: "0.0.0.0", TOKEN: "tk" });
  try {
    assert.equal((await fetch(s.base + "/")).status, 200);
    assert.equal((await fetch(s.base + "/wrapped/alice")).status, 200);
    assert.equal((await fetch(s.base + "/api/health")).status, 200);
    assert.equal((await post(s.base, "/api/event", ev())).status, 401);
    assert.equal((await post(s.base, "/api/snapshot", {})).status, 401);
    assert.equal((await post(s.base, "/api/users-list", { users: [] })).status, 401);
    assert.equal((await post(s.base, "/api/event", ev(), { ...J, Authorization: "Bearer tk" })).status, 200);
    assert.equal((await post(s.base, "/api/users-list", { users: [] }, { ...J, Authorization: "Bearer tk" })).status, 200);
  } finally { s.stop(); }
});

test("HOST=0.0.0.0 with empty TOKEN and ALLOW_OPEN_INGEST=1: warns loudly and keeps running", async () => {
  const port = nextPort++;
  const proc = spawn("node", [SERVER], { env: { ...process.env, PORT: String(port), HOST: "0.0.0.0", TOKEN: "", ALLOW_OPEN_INGEST: "1", DATA_DIR: mkdtempSync(join(tmpdir(), "nw-sec-")) }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "", exited = false;
  proc.stdout.on("data", (c) => (out += c));
  proc.stderr.on("data", (c) => (err += c));
  proc.on("exit", () => (exited = true));
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no start: " + out + err)), 8000);
      const iv = setInterval(() => { if (/listening on/.test(out) || exited) { clearTimeout(t); clearInterval(iv); resolve(); } }, 50);
    });
    assert.equal(exited, false);
    assert.match(err, /WARNING.*ALLOW_OPEN_INGEST.*unauthenticated/);
    assert.equal((await post(`http://127.0.0.1:${port}`, "/api/event", ev())).status, 200); // open ingest
  } finally { proc.kill(); }
});

test("empty TOKEN without ALLOW_OPEN_INGEST exits 1 (fail closed), with or without REQUIRE_TOKEN", async () => {
  const port = nextPort++;
  const proc = spawn("node", [SERVER], { env: { ...process.env, PORT: String(port), HOST: "0.0.0.0", TOKEN: "", REQUIRE_TOKEN: "1", DATA_DIR: mkdtempSync(join(tmpdir(), "nw-sec-")) }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  proc.stderr.on("data", (c) => (err += c));
  const code = await new Promise((r) => proc.on("exit", r));
  assert.equal(code, 1);
  assert.match(err, /FATAL.*TOKEN/);
  const p2 = spawn("node", [SERVER], { env: { ...process.env, PORT: String(nextPort++), TOKEN: "", ALLOW_OPEN_INGEST: "", DATA_DIR: mkdtempSync(join(tmpdir(), "nw-sec-")) }, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(await new Promise((r) => p2.on("exit", r)), 1);
});

test("POST without application/json gets 415", async () => {
  const s = await boot();
  try {
    const r = await fetch(s.base + "/api/event", { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(ev()) });
    assert.equal(r.status, 415);
    const r2 = await fetch(s.base + "/api/event", { method: "POST", body: JSON.stringify(ev()) });
    assert.equal(r2.status, 415);
  } finally { s.stop(); }
});

test("Host allowlist: IP literals + wrapped.local + localhost OK, unknown hostnames 403", async () => {
  const s = await boot({ HOSTS: "nd.example:80" });
  try {
    const get = (host, path = "/api/health") => new Promise((resolve, reject) => {
      import("node:http").then(({ request }) => {
        const q = request({ host: "127.0.0.1", port: s.port, path, headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); });
        q.on("error", reject); q.end();
      });
    });
    assert.equal(await get("evil.example"), 403);
    assert.equal(await get("evil.com:" + s.port), 403);
    assert.equal(await get("nd.example:81"), 403); // port-qualified entry is port-specific
    assert.equal(await get("wrapped.local.evil.com:8787"), 403);
    assert.equal(await get(`localhost:${s.port}`), 200);
    assert.equal(await get(`127.0.0.1:${s.port}`), 200);
    assert.equal(await get("wrapped.local:8787"), 200);   // plugin's Docker alias
    assert.equal(await get("wrapped.local:8787", "/"), 200);
    assert.equal(await get("100.64.0.1:8790"), 200);       // VPN IP via mapped port
    assert.equal(await get("172.20.0.6:8787"), 200);
    assert.equal(await get("[::1]:8787"), 200);
    assert.equal(await get("[fd7a:115c:a1e0::1]:8790"), 200);
    assert.equal(await get("nd.example:80"), 200);         // HOSTS extension
  } finally { s.stop(); }
});

test("user cap and snapshot cap (oldest dropped)", async () => {
  const s = await boot({ MAX_USERS: "2", MAX_SNAPSHOTS: "2" });
  try {
    assert.equal((await post(s.base, "/api/event", ev({ username: "a" }))).status, 200);
    assert.equal((await post(s.base, "/api/event", ev({ username: "b" }))).status, 200);
    assert.equal((await post(s.base, "/api/event", ev({ username: "c" }))).status, 429);
    assert.equal((await post(s.base, "/api/event", ev({ username: "a", trackId: "t2" }))).status, 200);
    for (const p of ["2021", "2022", "2023"]) {
      assert.equal((await post(s.base, "/api/snapshot", { user: "a", period: p, kind: "wrapped", json: { x: 1 } })).status, 200);
    }
    const list = await (await fetch(s.base + "/api/snapshots")).json();
    // the stored snapshots are capped (oldest dropped); the computed 1970 entry comes from the records
    assert.deepEqual(list.map((x) => x.period).filter((p) => p !== "1970").sort(), ["2022", "2023"]);
  } finally { s.stop(); }
});

test("event dedupe: scrobble+report in same minute count once, report preferred", async () => {
  const s = await boot();
  try {
    await post(s.base, "/api/event", ev({ source: "scrobble", playedMs: 1 }));
    await post(s.base, "/api/event", ev({ source: "report", playedAt: 6030, playedMs: 2 }));
    await post(s.base, "/api/event", ev({ source: "scrobble", playedAt: 6010, playedMs: 3 })); // must not clobber report
    const evs = await (await fetch(s.base + "/api/events/u")).json();
    assert.equal(evs.length, 1);
    assert.equal(evs[0].source, "report");
    assert.equal(evs[0].playedMs, 2);
    await post(s.base, "/api/event", ev({ playedAt: 6060 })); // next minute → distinct
    assert.equal((await (await fetch(s.base + "/api/events/u")).json()).length, 2);
  } finally { s.stop(); }
});

test("unknown fields are dropped; snapshot validation", async () => {
  const s = await boot();
  try {
    await post(s.base, "/api/event", ev({ evil: "x", __proto__: 1, title: "T" }));
    const [e] = await (await fetch(s.base + "/api/events/u")).json();
    assert.equal(e.title, "T");
    assert.ok(!("evil" in e));
    assert.equal((await post(s.base, "/api/snapshot", { user: "u", period: "2026" })).status, 400);
    assert.equal((await post(s.base, "/api/snapshot", { user: "u", period: "2026", kind: "k", json: [1] })).status, 400);
  } finally { s.stop(); }
});

test("flush appends JSONL lines and survives concurrent writes", async () => {
  const s = await boot();
  try {
    await Promise.all(Array.from({ length: 30 }, (_, i) => post(s.base, "/api/event", ev({ trackId: "t" + i }))));
    await new Promise((r) => setTimeout(r, 300));
    const lines = readFileSync(join(s.dir, "events.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 30);
    for (const l of lines) JSON.parse(l); // every line intact
  } finally { s.stop(); }
});

test("security headers present on API and static responses", async () => {
  const s = await boot();
  try {
    for (const p of ["/api/health", "/", "/nope"]) {
      const r = await fetch(s.base + p);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin", p);
      assert.equal(r.headers.get("x-frame-options"), "DENY", p);
      const csp = r.headers.get("content-security-policy");
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /fonts\.googleapis\.com/);
      assert.match(csp, /fonts\.gstatic\.com/);
      assert.match(csp, /frame-ancestors 'none'/);
    }
  } finally { s.stop(); }
});

test("malformed percent-encoding returns 400, not 500", async () => {
  const s = await boot();
  try {
    for (const p of ["/api/events/%E0%A4%A", "/api/stats/%zz/2026", "/api/users/%/periods"]) {
      assert.equal((await fetch(s.base + p)).status, 400, p);
    }
  } finally { s.stop(); }
});
