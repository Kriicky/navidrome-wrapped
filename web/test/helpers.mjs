// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const TONE_HZ = { a1: 440, b1: 554, c1: 660, d1: 880, e1: 990 };
function toneWav(hz, sec, rate = 8000) {
  const n = rate * sec, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 12000), 44 + i * 2);
  return b;
}
export const SERVER = join(__dirname, "..", "server.mjs");

/** Fake Navidrome: answers /rest/ping like the real one (HTTP 200 + status ok|failed). */
export async function fakeNavidrome(users) {
  const seen = [];
  const srv = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    seen.push(req.url);
    res.setHeader("Content-Type", "application/json");
    const name = u.searchParams.get("u"), salt = u.searchParams.get("s"), tok = u.searchParams.get("t");
    const pw = users[name];
    const ok = pw !== undefined && tok === createHash("md5").update(pw + salt).digest("hex");
    // /rest/stream: 2 MB of fake MP3 for a valid token; id "gone" answers like a deleted track (200 + JSON error).
    if (u.pathname === "/rest/stream" && ok && !["gone", "slow"].includes(u.searchParams.get("id"))) {
      res.setHeader("Content-Type", "audio/mpeg");
      // FAKE_STREAM_TONES=1: a 40 s pure tone per track id (WAV, 8 kHz mono; frequency from TONE_HZ) so tests can tell tracks apart in the output.
      if (process.env.FAKE_STREAM_TONES) return res.end(toneWav(TONE_HZ[u.searchParams.get("id")] || 440, 40));
      // FAKE_STREAM_REAL=<dir with r1..r4.mp3>: real transcoded previews, chunked with no Content-Length and throttled
      // (FAKE_STREAM_KBPS, default 400) like the live /api/preview.
      if (process.env.FAKE_STREAM_REAL) {
        const files = ["r1", "r2", "r3", "r4"], id = u.searchParams.get("id") || "";
        const buf = readFileSync(`${process.env.FAKE_STREAM_REAL}/${files[Math.max(0, ["a1", "b1", "c1", "d1", "e1"].indexOf(id)) % 4]}.mp3`);
        const rate = Number(process.env.FAKE_STREAM_KBPS || 400) * 1024, step = Math.ceil(rate / 20);
        let off = 0; const iv = setInterval(() => { if (off >= buf.length) { clearInterval(iv); return res.end(); } res.write(buf.subarray(off, off += step)); }, 50);
        res.on("close", () => clearInterval(iv));
        return;
      }
      // FAKE_STREAM_MP3=<file>: serve a real MP3 (browser playback tests); default: 2 MB of filler bytes.
      return res.end(process.env.FAKE_STREAM_MP3 ? readFileSync(process.env.FAKE_STREAM_MP3) : Buffer.alloc(2 * 1024 * 1024, 0x55));
    }
    // /rest/stream?id=slow: 16 KB every 100 ms for 5 s (client-abort tests); records "closed:slow" when the
    // service hangs up early.
    if (u.pathname === "/rest/stream" && ok && u.searchParams.get("id") === "slow") {
      res.setHeader("Content-Type", "audio/mpeg");
      let n = 0;
      const iv = setInterval(() => { if (++n > 50) { clearInterval(iv); return res.end(); } res.write(Buffer.alloc(16384, 0x55)); }, 100);
      res.on("close", () => { clearInterval(iv); if (n <= 50) seen.push("closed:slow"); });
      return;
    }
    if (u.pathname === "/rest/getSong" && ok) {
      const id = u.searchParams.get("id");
      return res.end(JSON.stringify({ "subsonic-response": id === "gone" ? { status: "failed", error: { code: 70 } } : { status: "ok", song: { id, albumId: "al-" + id, artistId: "ar-" + id, coverArt: "mf-" + id } } }));
    }
    if (u.pathname === "/rest/getCoverArt" && ok) {
      if (u.searchParams.get("id").includes("svg")) { res.setHeader("Content-Type", "image/svg+xml"); return res.end("<svg/>"); }
      res.setHeader("Content-Type", "image/png");
      return res.end(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(64)]));
    }
    if (u.pathname === "/rest/stream") {
      return res.end(JSON.stringify({ "subsonic-response": { status: "failed", error: { code: ok ? 70 : 40, message: ok ? "not found" : "Wrong username or password" } } }));
    }
    if (u.pathname !== "/rest/ping") { res.statusCode = 404; return res.end("{}"); }
    res.end(JSON.stringify({ "subsonic-response": ok
      ? { status: "ok", version: "1.16.1" }
      : { status: "failed", version: "1.16.1", error: { code: 40, message: "Wrong username or password" } } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => srv.close() };
}

let nextPort = 21000 + Math.floor(Math.random() * 3000) * 5 % 8000 + (process.pid % 50) * 100;
/** Start server.mjs on a free port; resolves { base, proc, stop }. */
export async function startService(env = {}) {
  const proc = spawn("node", [SERVER], {
    env: { ...process.env, PORT: String(nextPort++), ALLOW_OPEN_INGEST: "1", DATA_DIR: mkdtempSync(join(tmpdir(), "nw-auth-")), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buf = "";
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no port announced: " + buf)), 8000);
    proc.stdout.on("data", (c) => { buf += c; const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/); if (m) { clearTimeout(t); resolve(+m[1]); } });
    proc.stderr.on("data", (c) => { buf += c; });
    proc.on("exit", (code) => reject(new Error(`exited ${code}: ${buf}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  return { base, proc, logs: () => buf, stop: () => proc.kill() };
}

export const postJson = (base, path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Seed two users' snapshots + events. */
export async function seed(base) {
  for (const u of ["alice", "bob"]) {
    await postJson(base, "/api/snapshot", { user: u, period: "2026", kind: "wrapped", json: {
      period: "2026", totalPlays: u === "alice" ? 42 : 7, totalListeningMs: 7200000,
      topTracks: [{ title: `${u}-secret-track`, artist: "A", plays: 5 }], topArtists: [{ name: "A", plays: 5 }],
      topAlbums: [], topGenres: [], hourHistogram: new Array(24).fill(1), weekdayHistogram: new Array(7).fill(1),
      longestStreakDays: 3, newArtists: [] } });
    await postJson(base, "/api/event", { username: u, trackId: "t1", title: `${u}-secret-track`, artist: "A", playedAt: 1700000000 });
  }
}

/** A user whose all-time records (4 counted plays, 9 min, 3-day streak) differ from their 2026 year snapshot (42 plays). */
const DAY = 86400;
export const ALLTIME_D0 = Date.UTC(2023, 10, 14, 12) / 1000; // 2023-11-14 12:00 UTC
const T2026 = Date.UTC(2026, 0, 5, 12) / 1000;
// Counted: A,B,C (3 consecutive days, 2023) + E (2026). D is uncounted and must not count.
export const ALLTIME_EVENTS = [
  { trackId: "a", title: "A", artist: "X", album: "AL", genre: "rock", playedAt: ALLTIME_D0, durationSec: 180 },
  { trackId: "b", title: "B", artist: "X", album: "AL", genre: "rock", playedAt: ALLTIME_D0 + DAY, durationSec: 300, playedMs: 120000 },
  { trackId: "c", title: "C", artist: "Y", album: "BL", playedAt: ALLTIME_D0 + 2 * DAY, durationSec: 180 },
  { trackId: "d", title: "D", artist: "Z", playedAt: ALLTIME_D0 + 6 * DAY, durationSec: 200, counted: false },
  { trackId: "e", title: "E", artist: "X", album: "AL", playedAt: T2026, durationSec: 60 },
];
const YEAR_SNAPSHOT = { period: "2026", totalPlays: 42, totalListeningMs: 7200000, longestStreakDays: 9,
  topTracks: [], topArtists: [], topAlbums: [], topGenres: [], hourHistogram: new Array(24).fill(1),
  weekdayHistogram: new Array(7).fill(1), newArtists: [] };

export async function seedAllTime(base, user = "alice") {
  await postJson(base, "/api/snapshot", { user, period: "2026", kind: "wrapped", json: YEAR_SNAPSHOT });
  for (const e of ALLTIME_EVENTS) await postJson(base, "/api/event", { username: user, ...e });
}

