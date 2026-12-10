// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** round3.test.mjs — regression tests for the 2026-12-09 round 3 security audit (see SECURITY.md §J). */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

const stops = [];
after(() => stops.forEach((f) => { try { f(); } catch { /* already down */ } }));
const svcOf = async (env) => { const s = await startService(env); stops.push(s.stop); return s; };
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

/** Navidrome stand-in that answers slowly, so parallel logins really overlap. */
async function slowNavidrome(users, delayMs) {
  let pings = 0;
  const srv = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    pings++;
    setTimeout(() => {
      const pw = users[u.searchParams.get("u")];
      const ok = pw !== undefined && u.searchParams.get("t") === createHash("md5").update(pw + u.searchParams.get("s")).digest("hex");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ "subsonic-response": { status: ok ? "ok" : "failed" } }));
    }, delayMs);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  stops.push(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}`, pings: () => pings };
}

test("R3-1 login rate limit holds against PARALLEL guesses (limit is reserved before awaiting Navidrome)", async () => {
  const nd = await slowNavidrome({ alice: "right" }, 200);
  const s = await svcOf({ NAVIDROME_URL: nd.url });
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => postJson(s.base, "/api/login", { username: "alice", password: "guess" + i })));
  const codes = results.map((r) => r.status);
  assert.equal(codes.filter((c) => c === 401).length, 5, `exactly 5 guesses may reach Navidrome, got ${codes}`);
  assert.equal(codes.filter((c) => c === 429).length, 20);
  assert.equal(nd.pings(), 5);
  // locked now, even for the correct password
  assert.equal((await postJson(s.base, "/api/login", { username: "alice", password: "right" })).status, 429);
});

test("R3-1b a successful login does not consume failure budget", async () => {
  const nd = await fakeNavidrome({ alice: "right" });
  stops.push(nd.close);
  const s = await svcOf({ NAVIDROME_URL: nd.url });
  const bad = () => postJson(s.base, "/api/login", { username: "alice", password: "nope" });
  for (let i = 0; i < 4; i++) assert.equal((await bad()).status, 401);
  assert.equal((await postJson(s.base, "/api/login", { username: "alice", password: "right" })).status, 200);
  assert.equal((await bad()).status, 401); // 5th failure still allowed through (the success was released)
  assert.equal((await bad()).status, 429);
});

test("R3-1c unreachable Navidrome (502) does not burn the attempt budget", async () => {
  const s = await svcOf({ NAVIDROME_URL: "http://127.0.0.1:1" });
  for (let i = 0; i < 8; i++) assert.equal((await postJson(s.base, "/api/login", { username: "a", password: "b" })).status, 502);
});

test("R3-2 IPv6 clients share one rate-limit bucket per /64 (TRUST_PROXY)", async () => {
  const nd = await fakeNavidrome({ alice: "right" });
  stops.push(nd.close);
  const s = await svcOf({ NAVIDROME_URL: nd.url, TRUST_PROXY: "1" });
  const from = (ip) => postJson(s.base, "/api/login", { username: "alice", password: "x" }, { "X-Forwarded-For": ip });
  for (let i = 1; i <= 5; i++) assert.equal((await from(`2001:db8:1:2::${i}`)).status, 401);
  assert.equal((await from("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).status, 429, "same /64, different host part");
  assert.equal((await from("2001:db8:1:3::1")).status, 401, "another /64 is a separate bucket");
  assert.equal((await from("203.0.113.9")).status, 401, "IPv4 unaffected");
});

test("R3-3 garbage numeric env values fall back to safe defaults (NaN would disable the limiter and session expiry)", async () => {
  const nd = await fakeNavidrome({ alice: "right" });
  stops.push(nd.close);
  const s = await svcOf({ NAVIDROME_URL: nd.url, LOGIN_MAX_FAILS: "five", LOGIN_WINDOW_MS: "", SESSION_TTL_MS: "soon", MAX_USERS: "x" });
  const ok = await postJson(s.base, "/api/login", { username: "alice", password: "right" });
  assert.match(ok.headers.get("set-cookie"), /Max-Age=604800/);
  for (let i = 0; i < 5; i++) await postJson(s.base, "/api/login", { username: "alice", password: "bad" });
  assert.equal((await postJson(s.base, "/api/login", { username: "alice", password: "bad" })).status, 429);
});

test("R3-4 one account cannot evict others' sessions by logging in repeatedly (per-user cap 20)", async () => {
  const nd = await fakeNavidrome({ alice: "a", bob: "b" });
  stops.push(nd.close);
  const s = await svcOf({ NAVIDROME_URL: nd.url });
  const bob = cookieOf(await postJson(s.base, "/api/login", { username: "bob", password: "b" }));
  const alice = [];
  for (let i = 0; i < 25; i++) alice.push(cookieOf(await postJson(s.base, "/api/login", { username: "alice", password: "a" })));
  const who = async (cookie) => (await (await fetch(s.base + "/api/session", { headers: { cookie } })).json()).user;
  assert.equal(await who(bob), "bob");
  assert.equal(await who(alice[0]), null, "oldest alice session dropped");
  assert.equal(await who(alice[4]), null);
  assert.equal(await who(alice[5]), "alice");
  assert.equal(await who(alice[24]), "alice");
});

test("R3-5 artwork file count is capped (MAX_ARTWORK_FILES)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-r3-"));
  const s = await svcOf({ REQUIRE_LOGIN: "0", DATA_DIR: dir, MAX_ARTWORK_FILES: "2" });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]).toString("base64");
  for (const id of ["a1", "a2", "a3", "a4"]) {
    assert.equal((await postJson(s.base, "/api/event", { username: "u", trackId: id, playedAt: 1, artworkThumb: jpeg })).status, 200, "event is still stored");
  }
  assert.equal(readdirSync(join(dir, "artwork")).filter((f) => f.endsWith(".jpg")).length, 2);
  assert.equal((await fetch(s.base + "/api/artwork/a1")).headers.get("content-type"), "image/jpeg");
  assert.equal((await fetch(s.base + "/api/artwork/a3")).headers.get("content-type"), "image/svg+xml");
  const events = await (await fetch(s.base + "/api/events/u")).json();
  assert.equal(events.length, 4);
});

test("R3-5b the cap survives a restart (counter is seeded from the directory)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-r3-"));
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]).toString("base64");
  const s1 = await svcOf({ REQUIRE_LOGIN: "0", DATA_DIR: dir, MAX_ARTWORK_FILES: "2" });
  for (const id of ["b1", "b2"]) await postJson(s1.base, "/api/event", { username: "u", trackId: id, playedAt: 1, artworkThumb: jpeg });
  s1.stop();
  const s2 = await svcOf({ REQUIRE_LOGIN: "0", DATA_DIR: dir, MAX_ARTWORK_FILES: "2" });
  await postJson(s2.base, "/api/event", { username: "u", trackId: "b3", playedAt: 1, artworkThumb: jpeg });
  assert.equal(readdirSync(join(dir, "artwork")).filter((f) => f.endsWith(".jpg")).length, 2);
});

test("R3-6 stored strings are well-formed UTF-16 even when truncation splits an emoji; object ids are rejected", async () => {
  const s = await svcOf({ REQUIRE_LOGIN: "0" });
  const title = "x".repeat(511) + "🎸" + "tail"; // surrogate pair straddles the 512 limit
  assert.equal((await postJson(s.base, "/api/event", { username: "u", trackId: "t1", title, artist: "\ud83d", playedAt: 5 })).status, 200);
  const [rec] = await (await fetch(s.base + "/api/events/u")).json();
  assert.ok(rec.title.isWellFormed() && rec.artist.isWellFormed(), "no lone surrogates may be stored");
  assert.doesNotThrow(() => encodeURIComponent(rec.title));
  for (const bad of [{}, [], true, ["x"]]) {
    assert.equal((await postJson(s.base, "/api/event", { username: "u", trackId: bad, playedAt: 6 })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await postJson(s.base, "/api/event", { username: "u", trackId: 42, playedAt: 7 })).status, 200, "numeric ids still accepted");
});

test("R3-7 users-list keeps only username/name/isAdmin (memory, users.json, /api/users)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-r3-"));
  const s = await svcOf({ DATA_DIR: dir });
  const r = await postJson(s.base, "/api/users-list", { users: [
    { username: "alice", name: "Alice", isAdmin: true, junk: "J".repeat(100000), password: "hunter2", nested: { a: [1, 2] }, __proto__: { x: 1 } },
    { username: "bob", name: { evil: 1 }, isAdmin: "yes" },
    "carol",
    { username: { not: "a string" } },
  ] });
  assert.equal((await r.json()).known, 3);
  const file = readFileSync(join(dir, "users.json"), "utf8");
  assert.ok(file.length < 1000, "junk must not be persisted");
  assert.ok(!/junk|hunter2|nested/.test(file));
  assert.deepEqual(JSON.parse(file).users, [{ username: "alice", name: "Alice", isAdmin: true }, { username: "bob" }, { username: "carol" }]);
  // reload path applies the same whitelist
  s.stop();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "users.json"), JSON.stringify({ users: [{ username: "dave", secret: "s", name: 5 }] }));
  const s2 = await svcOf({ DATA_DIR: dir });
  const body = await (await fetch(s2.base + "/api/users")).json();
  assert.deepEqual(body.users.map((u) => u.username), ["dave"]);
  assert.ok(!JSON.stringify(body).includes('"s"'));
});

test("R3-8 artwork placeholder never embeds control / non-XML characters from ?name=", async () => {
  const s = await svcOf({ REQUIRE_LOGIN: "0" });
  for (const name of ["%01", "%00", "%EF%BF%BE", "%08", "%1F"]) {
    const r = await fetch(`${s.base}/api/artwork/nothing?name=${name}`);
    assert.equal(r.headers.get("content-type"), "image/svg+xml");
    const svg = await r.text();
    assert.match(svg, />♪<\/text>/, name);
    assert.doesNotMatch(svg, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/);
  }
  // markup characters are still escaped, not dropped
  assert.match(await (await fetch(`${s.base}/api/artwork/nothing?name=%3Cscript%3E`)).text(), />&lt;<\/text>/);
  assert.match(await (await fetch(`${s.base}/api/artwork/nothing?name=%22`)).text(), />&quot;<\/text>/);
  const ok = await (await fetch(`${s.base}/api/artwork/nothing?name=%C3%A9x`)).text();
  assert.match(ok, />É<\/text>/);
});

test("R3-9 client encodeSafe never throws on lone surrogates; detail links stay '#/…'", async () => {
  const { encodeSafe, artLabel, detailHref } = await import("../public/detail.js");
  assert.throws(() => encodeURIComponent("a\ud83d"), "sanity: the native function throws");
  assert.equal(encodeSafe("a\ud83d"), "a%EF%BF%BD");
  assert.equal(encodeSafe("\ude00b"), "%EF%BF%BDb");
  assert.equal(encodeSafe("😀 &"), "%F0%9F%98%80%20%26", "valid pairs untouched");
  assert.equal(artLabel("A🎸B"), "A🎸", "label slices by code point");
  for (const id of ["javascript:alert(1)", "a\ud83d", "\"><img src=x onerror=1>"]) {
    const h = detailHref("artist", id, "2026");
    assert.ok(h.startsWith("#/artist/"), h);
    assert.ok(!/["<>\s]/.test(h), h);
  }
});

test("R3-10 static files: sibling-prefix and traversal attempts are 404", async () => {
  const s = await svcOf({ REQUIRE_LOGIN: "0" });
  for (const p of ["/..%2fserver.mjs", "/%2e%2e/server.mjs", "/..%5cserver.mjs", "/../public-evil/x", "//etc/passwd", "/%00"]) {
    const r = await fetch(s.base + p);
    assert.ok([400, 404].includes(r.status), `${p} → ${r.status}`);
    assert.ok(!(await r.text()).includes("createServer"), p);
  }
  assert.equal((await fetch(s.base + "/app.js")).status, 200);
});
