// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** auth.test.mjs — login, sessions, rate limiting, per-user authorization. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson, seed } from "./helpers.mjs";

let nd, svc, base;
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

before(async () => {
  nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob", "we ird&u=x": "p w" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "test-secret" });
  base = svc.base;
  await seed(base);
});
after(() => { svc?.stop(); nd?.close(); });

async function login(username, password, headers) {
  return postJson(base, "/api/login", { username, password }, headers);
}

test("correct credentials → session cookie with safe flags, personal stats load", async () => {
  const res = await login("alice", "pw-alice");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, user: "alice" });
  const sc = res.headers.get("set-cookie");
  assert.match(sc, /^nw_session=[\w-]+\.[\w-]+;/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  assert.match(sc, /Path=\//);
  assert.match(sc, /Max-Age=604800/);
  assert.doesNotMatch(sc, /Secure/, "plain-HTTP request must not get Secure");
  assert.ok(!sc.includes("pw-alice"), "password must not appear in the cookie");

  const cookie = cookieOf(res);
  const stats = await fetch(`${base}/api/stats/alice/2026`, { headers: { cookie } });
  assert.equal(stats.status, 200);
  assert.equal((await stats.json()).wrapped.totalPlays, 42);
  const ev = await fetch(`${base}/api/events/alice`, { headers: { cookie } });
  assert.equal(ev.status, 200);
  assert.equal((await ev.json()).length, 1);
  const who = await (await fetch(`${base}/api/session`, { headers: { cookie } })).json();
  assert.deepEqual(who, { user: "alice", loginRequired: true });
});

test("Secure flag is added when behind an https proxy with TRUST_PROXY", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url, TRUST_PROXY: "1" });
  try {
    const res = await postJson(s.base, "/api/login", { username: "bob", password: "pw-bob" }, { "X-Forwarded-Proto": "https" });
    assert.match(res.headers.get("set-cookie"), /; Secure/);
    const plain = await postJson(s.base, "/api/login", { username: "bob", password: "pw-bob" });
    assert.doesNotMatch(plain.headers.get("set-cookie"), /Secure/);
  } finally { s.stop(); }
});

test("no session → 401; wrong cookie / forged signature → 401", async () => {
  assert.equal((await fetch(`${base}/api/stats/alice/2026`)).status, 401);
  assert.equal((await fetch(`${base}/api/events/alice`)).status, 401);
  const good = cookieOf(await login("alice", "pw-alice"));
  const [name, val] = good.split("=");
  const forged = `${name}=${val.split(".")[0]}.AAAA`;
  assert.equal((await fetch(`${base}/api/stats/alice/2026`, { headers: { cookie: forged } })).status, 401);
  const noSig = `${name}=${val.split(".")[0]}`;
  assert.equal((await fetch(`${base}/api/stats/alice/2026`, { headers: { cookie: noSig } })).status, 401);
});

test("session user != path user → 403, and no data leaks", async () => {
  const cookie = cookieOf(await login("bob", "pw-bob"));
  for (const p of ["/api/stats/alice/2026", "/api/events/alice"]) {
    const r = await fetch(base + p, { headers: { cookie } });
    assert.equal(r.status, 403);
    assert.ok(!(await r.text()).includes("alice-secret-track"));
  }
  assert.equal((await fetch(`${base}/api/stats/bob/2026`, { headers: { cookie } })).status, 200);
});

test("GET /api/users and /api/snapshots stay public (aggregate / metadata only)", async () => {
  const r = await fetch(`${base}/api/users`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(body.users.some((u) => u.username === "alice"));
  assert.ok(!JSON.stringify(body).includes("secret-track"));
  assert.equal((await fetch(`${base}/api/snapshots`)).status, 200);
});

test("wrong password → 401 with no cookie; unknown user → 401; bad body → 400", async () => {
  const r = await login("alice", "nope");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal((await login("mallory", "x")).status, 401);
  assert.equal((await postJson(base, "/api/login", { username: "alice" })).status, 400);
  assert.equal((await postJson(base, "/api/login", { username: { a: 1 }, password: "x" })).status, 400);
});

test("username is URL-encoded in the Subsonic call; md5 token verified by the fake", async () => {
  const r = await login("we ird&u=x", "p w");
  assert.equal(r.status, 200, "token = md5(password+salt) accepted, odd characters survived encoding");
  const call = nd.seen.find((u) => u.includes("we%20ird") || u.includes("we+ird"));
  assert.ok(call, "ping URL: " + nd.seen.join(" | "));
  assert.ok(call.includes("%26u%3Dx"), "& and = in the username must be percent-encoded: " + call);
  assert.ok(!call.includes("p w") && !call.includes("p%20w") && !call.includes("p+w"), "password never sent in the URL");
  assert.match(call, /[?&]c=navidrome-wrapped/);
  assert.match(call, /[?&]f=json/);
});

test("logout destroys the session server-side", async () => {
  const cookie = cookieOf(await login("alice", "pw-alice"));
  assert.equal((await fetch(`${base}/api/stats/alice/2026`, { headers: { cookie } })).status, 200);
  const out = await postJson(base, "/api/logout", {}, { cookie });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await fetch(`${base}/api/stats/alice/2026`, { headers: { cookie } })).status, 401, "old cookie must be dead");
});

test("session expires", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url, SESSION_TTL_MS: "400" });
  try {
    await seed(s.base);
    const cookie = cookieOf(await postJson(s.base, "/api/login", { username: "alice", password: "pw-alice" }));
    assert.equal((await fetch(`${s.base}/api/stats/alice/2026`, { headers: { cookie } })).status, 200);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal((await fetch(`${s.base}/api/stats/alice/2026`, { headers: { cookie } })).status, 401);
  } finally { s.stop(); }
});

test("CSRF: cross-origin login POST is refused; text/plain refused; same-origin OK", async () => {
  const evil = await login("alice", "pw-alice", { Origin: "http://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("set-cookie"), null);
  const plain = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"username":"alice","password":"pw-alice"}' });
  assert.equal(plain.status, 415);
  const same = await login("alice", "pw-alice", { Origin: base });
  assert.equal(same.status, 200);
});

test("rate limit: 5 failures per IP → 429 with Retry-After, even for correct credentials", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url });
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal((await postJson(s.base, "/api/login", { username: "alice", password: "bad" + i })).status, 401);
    }
    const blocked = await postJson(s.base, "/api/login", { username: "alice", password: "pw-alice" });
    assert.equal(blocked.status, 429);
    assert.ok(parseInt(blocked.headers.get("retry-after"), 10) > 0);
    assert.equal(blocked.headers.get("set-cookie"), null);
  } finally { s.stop(); }
});

test("rate limit is not bypassed by a spoofed X-Forwarded-For (TRUST_PROXY off)", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url });
  try {
    for (let i = 0; i < 5; i++) await postJson(s.base, "/api/login", { username: "alice", password: "bad" }, { "X-Forwarded-For": `10.0.0.${i}` });
    const r = await postJson(s.base, "/api/login", { username: "alice", password: "bad" }, { "X-Forwarded-For": "10.9.9.9" });
    assert.equal(r.status, 429);
  } finally { s.stop(); }
});

test("Navidrome unreachable → 502 (not 200, not a crash); password never logged", async () => {
  const s = await startService({ NAVIDROME_URL: "http://127.0.0.1:1" });
  try {
    const r = await postJson(s.base, "/api/login", { username: "alice", password: "hunter2-secret" });
    assert.equal(r.status, 502);
    assert.ok(!s.logs().includes("hunter2-secret"));
  } finally { s.stop(); }
});

test("login endpoint is not gated by the ingest TOKEN, ingest still is", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url, TOKEN: "ingest-tok" });
  try {
    assert.equal((await postJson(s.base, "/api/login", { username: "alice", password: "pw-alice" })).status, 200);
    assert.equal((await postJson(s.base, "/api/event", { username: "a", trackId: "1" })).status, 401);
  } finally { s.stop(); }
});

test("REQUIRE_LOGIN=0 → picker mode: personal reads open, /api/session says so", async () => {
  const s = await startService({ NAVIDROME_URL: nd.url, REQUIRE_LOGIN: "0" });
  try {
    await seed(s.base);
    assert.equal((await fetch(`${s.base}/api/stats/alice/2026`)).status, 200);
    assert.deepEqual(await (await fetch(`${s.base}/api/session`)).json(), { user: null, loginRequired: false });
  } finally { s.stop(); }
});

test("login is case-insensitive onto the canonical pushed name", async () => {
  const nd2 = await fakeNavidrome({ ALICE: "pw" });
  const s = await startService({ NAVIDROME_URL: nd2.url });
  try {
    await seed(s.base);
    const r = await postJson(s.base, "/api/login", { username: "ALICE", password: "pw" });
    assert.equal((await r.json()).user, "alice");
    const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
    assert.equal((await fetch(`${s.base}/api/stats/alice/2026`, { headers: { cookie } })).status, 200);
  } finally { s.stop(); nd2.close(); }
});
