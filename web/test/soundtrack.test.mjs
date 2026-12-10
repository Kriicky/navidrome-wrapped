// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
// Wrapped soundtrack: /api/soundtrack lists candidate previews per top item; /api/preview streams a capped
// MP3 from Navidrome with the session's own Subsonic token, only for tracks in the user's own records.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, s;
const T0 = Date.UTC(2026, 3, 10, 18) / 1000;
const login = async (u) => {
  const r = await postJson(s.base, "/api/login", { username: u, password: "pw-" + u });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
};
before(async () => {
  nd = await fakeNavidrome({ alice: "pw-alice", bob: "pw-bob" });
  s = await startService({ NAVIDROME_URL: nd.url });
  const ev = (i, trackId, artist, album, genre) => ({ username: "alice", trackId, title: "T-" + trackId, artist, album, genre, durationSec: 300, counted: true, playedAt: T0 + i * 3600 });
  const events = [ev(0, "a1", "Ada", "First", "Jazz"), ev(1, "a1", "Ada", "First", "Jazz"), ev(2, "a2", "Ada", "First", "Jazz"), ev(3, "b1", "Bea", "Second", "Folk"), ev(4, "gone", "Bea", "Second", "Folk"), ev(5, "slow", "Cy", "Third", "Folk"), ev(6, "svg", "Cy", "Third", "Folk")];
  for (const e of events) assert.equal((await postJson(s.base, "/api/event", e)).status, 200);
});
after(() => { s?.stop(); nd?.close(); });

test("soundtrack: candidates per top track/artist/album/genre, most played first; gated to the session user", async () => {
  assert.equal((await fetch(`${s.base}/api/soundtrack/alice/2026`)).status, 401);
  const bob = await login("bob");
  assert.equal((await fetch(`${s.base}/api/soundtrack/alice/2026`, { headers: { cookie: bob } })).status, 403);
  const c = await login("alice");
  const st = await (await fetch(`${s.base}/api/soundtrack/alice/2026`, { headers: { cookie: c } })).json();
  assert.equal(st.enabled, true);
  assert.deepEqual(st.byArtist.Ada.map((t) => t.id), ["a1", "a2"]);
  assert.deepEqual(st.byAlbum.Second.map((t) => t.id).sort(), ["b1", "gone"]);
  assert.equal(st.byGenre.jazz[0].id, "a1");
  assert.equal(st.tracks.a1[0].title, "T-a1");
  assert.equal((await fetch(`${s.base}/api/soundtrack/alice/nonsense`, { headers: { cookie: c } })).status, 400);
});

test("preview: streams capped audio for own tracks; 404 for others' or deleted tracks; token never in the response", async () => {
  assert.equal((await fetch(`${s.base}/api/preview/a1`)).status, 401);
  const c = await login("alice");
  const r = await fetch(`${s.base}/api/preview/a1`, { headers: { cookie: c } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/mpeg");
  assert.equal(r.headers.get("cache-control"), "no-store");
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(buf.length > 100000 && buf.length <= 16000 * 45 + 1, `capped near 45 s of 128k audio, got ${buf.length}`);
  const up = nd.seen.filter((u) => u.startsWith("/rest/stream")).at(-1);
  const q = new URL(up, "http://x").searchParams;
  assert.equal(q.get("format"), "mp3"); assert.equal(q.get("maxBitRate"), "128");
  assert.equal(q.get("timeOffset"), "100", "a third into a 300 s track");
  assert.equal((await fetch(`${s.base}/api/preview/zzz`, { headers: { cookie: c } })).status, 404, "not in the user's history");
  assert.equal((await fetch(`${s.base}/api/preview/gone`, { headers: { cookie: c } })).status, 404, "Navidrome JSON error → 404");
  const bob = await login("bob");
  assert.equal((await fetch(`${s.base}/api/preview/a1`, { headers: { cookie: bob } })).status, 404, "alice's track is not in bob's history");
  assert.ok(!s.logs().includes(q.get("t")), "token never logged");
});

test("a preview that failed upstream is remembered: the dead track drops out of later soundtracks", async () => {
  const c = await login("alice");
  assert.equal((await fetch(`${s.base}/api/preview/gone`, { headers: { cookie: c } })).status, 404);
  const st = await (await fetch(`${s.base}/api/soundtrack/alice/2026`, { headers: { cookie: c } })).json();
  assert.deepEqual(st.byAlbum.Second.map((t) => t.id), ["b1"], "deleted track filtered out");
  assert.ok(!JSON.stringify(st).includes('"gone"'));
});

test("PREVIEWS=0 turns the soundtrack off", async () => {
  const s2 = await startService({ NAVIDROME_URL: nd.url, PREVIEWS: "0" });
  try {
    const r = await postJson(s2.base, "/api/login", { username: "alice", password: "pw-alice" });
    const c = r.headers.get("set-cookie").split(";")[0];
    const st = await (await fetch(`${s2.base}/api/soundtrack/alice/2026`, { headers: { cookie: c } })).json();
    assert.equal(st.enabled, false); assert.equal(st.reason, "disabled");
    assert.equal((await fetch(`${s2.base}/api/preview/a1`, { headers: { cookie: c } })).status, 409);
  } finally { s2.stop(); }
});

test("preview: a client that hangs up mid-stream stops the upstream transcode", async () => {
  const c = await login("alice");
  // A raw request whose socket we destroy after the first bytes, like a browser dropping an <audio> src
  // (Node's fetch abort keeps draining the connection, so it can't model this).
  await new Promise((resolve, reject) => {
    const rq = http.get(`${s.base}/api/preview/slow`, { headers: { cookie: c } }, (res) => {
      assert.equal(res.statusCode, 200);
      res.once("data", () => { rq.destroy(); resolve(); });
    });
    rq.on("error", (e) => { if (e.code !== "ECONNRESET") reject(e); });
  });
  const t0 = Date.now();
  while (!nd.seen.includes("closed:slow") && Date.now() - t0 < 3000) await new Promise((res) => setTimeout(res, 50));
  assert.ok(nd.seen.includes("closed:slow"), "upstream request closed within 3 s of the client abort");
  // the service is still healthy afterwards
  assert.equal((await fetch(`${s.base}/api/health`)).status, 200);
});

test("cover: 600px hero art via getSong → getCoverArt, own tracks only, images only", async () => {
  assert.equal((await fetch(`${s.base}/api/cover/a1`)).status, 401);
  const c = await login("alice");
  const r = await fetch(`${s.base}/api/cover/a1?kind=artist`, { headers: { cookie: c } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.match(r.headers.get("cache-control"), /private/);
  const q = new URL(nd.seen.filter((u) => u.startsWith("/rest/getCoverArt")).at(-1), "http://x").searchParams;
  assert.equal(q.get("id"), "ar-ar-a1", "artist image id"); assert.equal(q.get("size"), "600");
  await fetch(`${s.base}/api/cover/a1`, { headers: { cookie: c } });
  assert.equal(new URL(nd.seen.filter((u) => u.startsWith("/rest/getCoverArt")).at(-1), "http://x").searchParams.get("id"), "al-a1", "album cover by default");
  assert.equal((await fetch(`${s.base}/api/cover/zzz`, { headers: { cookie: c } })).status, 404, "not in history");
  assert.equal((await fetch(`${s.base}/api/cover/gone`, { headers: { cookie: c } })).status, 404, "deleted track");
  assert.equal((await fetch(`${s.base}/api/cover/svg`, { headers: { cookie: c } })).status, 404, "SVG is never relayed");
  const bob = await login("bob");
  assert.equal((await fetch(`${s.base}/api/cover/a1`, { headers: { cookie: bob } })).status, 404, "alice's track is not bob's");
});
