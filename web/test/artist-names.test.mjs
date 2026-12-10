// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** artist-names.test.mjs — canonical artist names: case merging, display name, joint credits, allowlist, detail/rank/new-artists. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeNavidrome, startService, postJson } from "./helpers.mjs";

let nd, svc, base, ck;
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const get = (path) => fetch(base + path, { headers: { cookie: ck } }).then((r) => r.json());
const ev = (o) => postJson(base, "/api/event", { username: "alice", durationSec: 60, playedMs: 60000, counted: true, ...o });
let n = 0;
const play = (artist, extra = {}) => ev({ trackId: "t" + ++n, title: "T" + n, artist, album: "Al", playedAt: T("2026-12-01T10:00:00Z") + n * 60, ...extra });
const A = (id, name) => ({ id, name, mbid: "" });

before(async () => {
  nd = await fakeNavidrome({ alice: "a" });
  svc = await startService({ NAVIDROME_URL: nd.url, SESSION_SECRET: "s" });
  base = svc.base;
  ck = cookieOf(await postJson(base, "/api/login", { username: "alice", password: "a" }));
  // case variants: "Lil Uzi Vert" x3, "LIL UZI VERT" x2, " lil  uzi vert" x1 -> display "Lil Uzi Vert"
  for (let i = 0; i < 3; i++) await play("Lil Uzi Vert");
  for (let i = 0; i < 2; i++) await play("LIL UZI VERT");
  await play(" lil  uzi vert");
  // tie: ALL CAPS vs mixed case, 2 each -> mixed wins
  for (let i = 0; i < 2; i++) await play("PASTEL GHOST");
  for (let i = 0; i < 2; i++) await play("Pastel Ghost");
  // curly apostrophe / dash variants
  await play("Guns N’ Roses"); await play("Guns N' Roses"); await play("Guns N' Roses");
  await play("Jay–Z"); await play("Jay-Z"); await play("Jay-Z");
  // joint credits in the raw string (history backfill: no artists[])
  await play("Lil Uzi Vert, Pharrell Williams");
  await play("Playboi Carti & Lil Uzi Vert");
  await play("Snow Strippers feat. Lil Uzi Vert");
  await play("Yeat x Lil Uzi Vert");
  await play("Playboi Carti"); await play("Playboi Carti"); await play("Pharrell Williams");
  // joint credit through artists[] (>1 entries): credits each, raw string ignored
  await play("Ken Carson & Destroy Lonely", { artists: [A("1", "Ken Carson"), A("2", "Destroy Lonely")] });
  await play("Destroy Lonely");
  // allowlist: appears >= 3 times on its own and its parts are not artists on their own
  for (let i = 0; i < 3; i++) await play("Earth, Wind & Fire");
  for (let i = 0; i < 3; i++) await play("Simon & Garfunkel");
  // allowlist from artists[]: one entry whose name has a comma and parts that are not solo artists
  await play("Tyler, The Creator", { artists: [A("9", "Tyler, The Creator")] });
  // appears only twice and not known -> splits
  for (let i = 0; i < 2; i++) await play("Brooks & Dunn");
  // a single-entry artists[] with a joint string does NOT keep it whole when a part is a solo artist
  await play("Playboi Carti, Travis Scott", { artists: [A("7", "Playboi Carti, Travis Scott")] });
  await play("Travis Scott");
  // uncounted play: never ranked
  await play("Ghost Act", { counted: false });
});
after(() => { svc?.stop(); nd?.close(); });

const top = async (period = "all") => (await get(`/api/summary/alice/${period}`)).topArtists;
// canonical artist via the detail route (any spelling resolves); undefined when no record credits it
const named = async (name) => {
  const d = await get("/api/artist/" + encodeURIComponent(name) + "?user=alice");
  return d.totals.plays > 0 && d.artist === name ? { name: d.artist, plays: d.totals.plays } : undefined;
};
test("case, whitespace, apostrophe and dash variants are one artist; display = most frequent spelling", async () => {
  const t = await top();
  assert.equal(t.filter((a) => /uzi/i.test(a.name)).length, 1);
  assert.equal(t[0].name, "Lil Uzi Vert");
  // 3 + 2 + 1 own plays, plus Pharrell credit, Carti & Uzi, Snow Strippers feat., Yeat x -> 6 + 4
  assert.deepEqual(await named("Lil Uzi Vert"), { name: "Lil Uzi Vert", plays: 10 });
  assert.equal((await named("Guns N' Roses")).plays, 3); // 2x straight apostrophe beats 1x curly
  assert.equal((await named("Jay-Z")).plays, 3);
});

test("ties prefer mixed case over ALL CAPS", async () => {
  assert.equal((await named("Pastel Ghost")).plays, 4);
  assert.equal(await named("PASTEL GHOST"), undefined);
});

test("joint credits in the raw string credit every artist", async () => {
  assert.equal((await named("Pharrell Williams")).plays, 2); // "Lil Uzi Vert, Pharrell Williams" + solo
  assert.equal((await named("Playboi Carti")).plays, 4); // 2 solo + "& Lil Uzi Vert" + "Playboi Carti, Travis Scott"
  assert.equal((await named("Yeat")).plays, 1);
  assert.equal((await named("Snow Strippers")).plays, 1);
  assert.equal(await named("Lil Uzi Vert, Pharrell Williams"), undefined);
  assert.equal(await named("Yeat x Lil Uzi Vert"), undefined);
});

test("artists[] with several entries credits each entry (and ignores the raw string)", async () => {
  assert.equal((await named("Ken Carson")).plays, 1);
  assert.equal((await named("Destroy Lonely")).plays, 2);
  assert.equal(await named("Ken Carson & Destroy Lonely"), undefined);
});

test("allowlist: frequent / artists[]-known names with separators stay whole; rare ones split; solo parts force a split", async () => {
  assert.equal((await named("Earth, Wind & Fire")).plays, 3);
  assert.equal((await named("Simon & Garfunkel")).plays, 3);
  assert.equal((await named("Tyler, The Creator")).plays, 1);
  assert.equal(await named("Tyler"), undefined);
  assert.equal((await named("Brooks")).plays, 2);
  assert.equal((await named("Dunn")).plays, 2);
  // artists[] said "Playboi Carti, Travis Scott" as one entry, but both parts are solo artists elsewhere
  assert.equal(await named("Playboi Carti, Travis Scott"), undefined);
  assert.equal((await named("Travis Scott")).plays, 2);
});

test("highlights artists list, artist of the period and the users card use canonical names", async () => {
  const hl = await get("/api/highlights/alice/all");
  const plays = hl.lists.artists.plays;
  assert.equal(plays[0].name, "Lil Uzi Vert");
  assert.equal(plays[0].plays, 10);
  assert.equal(new Set(plays.map((a) => a.name.toLowerCase())).size, plays.length);
  assert.equal(hl.artist.name, "Lil Uzi Vert");
  const users = await get("/api/users");
  assert.equal(users.users.find((u) => u.username === "alice").topArtist, "Lil Uzi Vert");
});

test("artist detail finds every variant and every credit position; any spelling resolves", async () => {
  const d = await get("/api/artist/" + encodeURIComponent("Lil Uzi Vert") + "?user=alice");
  assert.equal(d.artist, "Lil Uzi Vert");
  assert.equal(d.totals.plays, 10);
  const viaCaps = await get("/api/artist/" + encodeURIComponent("LIL UZI VERT") + "?user=alice");
  assert.equal(viaCaps.artist, "Lil Uzi Vert");
  assert.equal(viaCaps.totals.plays, 10);
  const pharrell = await get("/api/artist/Pharrell%20Williams?user=alice");
  assert.equal(pharrell.totals.plays, 2);
  assert.equal(pharrell.tracks.length, 2);
  const ken = await get("/api/artist/Ken%20Carson?user=alice");
  assert.equal(ken.totals.plays, 1);
  const none = await get("/api/artist/Nobody?user=alice");
  assert.equal(none.totals.plays, 0);
  assert.equal(none.rank, null);
});

test("rank and artistCount use canonical artists (ties by display name)", async () => {
  const uzi = await get("/api/artist/Lil%20Uzi%20Vert?user=alice");
  assert.equal(uzi.rank, 1);
  const carti = await get("/api/artist/Playboi%20Carti?user=alice");
  assert.equal(carti.rank, 3); // Uzi 10, then Pastel Ghost and Playboi Carti at 4 (tie: name order)
  assert.equal((await get("/api/artist/PASTEL%20GHOST?user=alice")).rank, 2);
  // distinct canonical artists with a counted play: far fewer than the raw strings (no variants, no joint strings)
  assert.equal(carti.artistCount, 16);
  const ghost = await get("/api/artist/Ghost%20Act?user=alice");
  assert.equal(ghost.rank, null); // uncounted only
});

test("new artists: canonical, first credit counts, variants are not new twice", async () => {
  const rep = await get("/api/summary/alice/all");
  const names = rep.newArtists.map((a) => a.name);
  assert.equal(names.filter((x) => /uzi/i.test(x)).length, 1);
  assert.ok(names.includes("Pharrell Williams"));
  assert.ok(names.includes("Snow Strippers"));
  assert.ok(!names.includes("Lil Uzi Vert, Pharrell Williams"));
  const uzi = rep.newArtists.find((a) => a.name === "Lil Uzi Vert");
  assert.equal(uzi.firstPlayAt, T("2026-12-01T10:00:00Z") + 60); // the very first spelling counts
});

test("soundtrack byArtist and genre detail top artists use canonical names", async () => {
  await ev({ trackId: "gx1", title: "G1", artist: "LIL UZI VERT, Pharrell Williams", album: "G", genre: "Rap", playedAt: T("2026-12-02T10:00:00Z") });
  await ev({ trackId: "gx2", title: "G2", artist: "Lil Uzi Vert", album: "G", genre: "Rap", playedAt: T("2026-12-02T11:00:00Z") });
  const g = await get("/api/genre/Rap?user=alice");
  assert.deepEqual(g.artists.map((a) => [a.name, a.plays]).sort(), [["Lil Uzi Vert", 2], ["Pharrell Williams", 1]]);
  const st = await get("/api/soundtrack/alice/all");
  if (st.enabled) {
    assert.ok(st.byArtist["Lil Uzi Vert"]);
    assert.ok(!Object.keys(st.byArtist).some((k) => k === "LIL UZI VERT" || k === "LIL UZI VERT, Pharrell Williams" || k === "Lil Uzi Vert, Pharrell Williams"));
  }
});

test("canonical names follow new records (memo invalidated)", async () => {
  const before = (await get("/api/artist/Fresh%20Face?user=alice")).totals.plays;
  assert.equal(before, 0);
  await play("Fresh Face"); await play("FRESH FACE"); await play("FRESH FACE");
  const d = await get("/api/artist/fresh%20face?user=alice");
  assert.equal(d.artist, "FRESH FACE"); // 2 vs 1: most frequent spelling
  assert.equal(d.totals.plays, 3);
  await play("Fresh Face"); await play("Fresh Face");
  assert.equal((await get("/api/artist/fresh%20face?user=alice")).artist, "Fresh Face");
});
