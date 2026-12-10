// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * blend.mjs — taste overlap of two listeners ("Blend"). Pure functions, no I/O: server.mjs feeds them the users'
 * records together with its own artist-credit and genre helpers, so "X"/"x" and joint credits merge exactly as
 * everywhere else.
 *
 * Score (0-100), over ARTISTS only:
 *   share_u(k) = credited plays of artist k / all credits of user u in the period      (sums to 1)
 *   score      = round(100 * sum_k sqrt(share_a(k) * share_b(k)))
 * That is the Bhattacharyya coefficient of the two artist-share distributions: 1 for identical tastes, 0 for no
 * artist in common. The square root keeps one dominant artist from deciding everything, and it makes the score
 * independent of how many plays each person has (15k vs 1.5k plays compare as shares, not counts).
 * Genres get the same coefficient, reported separately and only when both sides have >= MIN_GENRE_PLAYS tagged plays.
 */

export const MIN_GENRE_PLAYS = 30; // tagged plays per side before a genre score is shown (tags are sparse)
export const MIN_ONLY_PLAYS = 3;   // an artist is a "standout" for one side only from this many plays
const TOP_SHARED = 12, TOP_TRACKS = 10, TOP_ONLY = 8, TOP_GENRES = 8;

/**
 * Aggregate counted plays. `credits(r)` -> [{key,name}], `genreKeys(r)` -> [{key,name}] (both optional-safe).
 * Returns { plays, credits, artists: Map(key -> {name, plays, top: Map(trackId -> {title, plays})}),
 *           tracks: Map(trackId -> {title, artist, plays}), genres: Map(key -> {name, plays}), genrePlays }.
 */
export function summarize(plays, credits, genreKeys) {
  const s = { plays: plays.length, credits: 0, artists: new Map(), tracks: new Map(), genres: new Map(), genrePlays: 0 };
  for (const r of plays) {
    let t = null;
    if (r.trackId) {
      t = s.tracks.get(r.trackId);
      if (!t) s.tracks.set(r.trackId, (t = { title: r.title ?? "", artist: r.artist ?? "", plays: 0 }));
      t.plays++;
    }
    for (const c of credits(r)) {
      s.credits++;
      let a = s.artists.get(c.key);
      if (!a) s.artists.set(c.key, (a = { name: c.name, plays: 0, top: new Map() }));
      a.plays++;
      if (r.trackId) {
        const e = a.top.get(r.trackId);
        if (e) e.plays++; else a.top.set(r.trackId, { title: r.title ?? "", plays: 1 });
      }
    }
    const gk = genreKeys ? genreKeys(r) : [];
    if (gk.length) s.genrePlays++;
    for (const g of gk) {
      const e = s.genres.get(g.key);
      if (e) e.plays++; else s.genres.set(g.key, { name: g.name, plays: 1 });
    }
  }
  return s;
}

/** Bhattacharyya coefficient of two count maps (key -> {plays}) normalised by their totals; 0 when either is empty. */
export function overlapScore(ma, mb, totalA, totalB) {
  if (!(totalA > 0) || !(totalB > 0)) return 0;
  let sum = 0;
  for (const [k, x] of ma) {
    const y = mb.get(k);
    if (y) sum += Math.sqrt((x.plays / totalA) * (y.plays / totalB));
  }
  return Math.min(1, sum);
}

const topTrack = (a) => {
  let best = null, id = null;
  for (const [tid, t] of a.top) if (!best || t.plays > best.plays) { best = t; id = tid; }
  return best ? { trackId: id, title: best.title, plays: best.plays } : null;
};

/**
 * Blend two summaries. `opts.viewer` ("a" | "b" | null): whose own records the signed-in viewer may preview;
 * a track is `playable` only when the viewer's own history holds it (shared tracks always do).
 */
export function computeBlend(A, B, opts = {}) {
  const sa = A.summary, sb = B.summary, viewer = opts.viewer || null;
  const out = {
    a: { user: A.user, plays: sa.plays, artists: sa.artists.size },
    b: { user: B.user, plays: sb.plays, artists: sb.artists.size },
    score: null, genre: { available: false, score: null, shared: [], coverage: { a: sa.genrePlays, b: sb.genrePlays } },
    sharedArtists: [], sharedArtistCount: 0, sharedTracks: [], sharedTrackCount: 0, onlyA: [], onlyB: [],
  };
  if (!sa.plays || !sb.plays || !sa.credits || !sb.credits) return out;

  out.score = Math.round(100 * overlapScore(sa.artists, sb.artists, sa.credits, sb.credits));

  const shared = [];
  for (const [k, x] of sa.artists) {
    const y = sb.artists.get(k);
    if (!y) continue;
    const ta = topTrack(x), tb = topTrack(y);
    const pick = viewer === "b" ? tb : ta; // the viewer's own favourite: previewable and the artwork id
    shared.push({ name: x.name, a: x.plays, b: y.plays, weight: Math.sqrt((x.plays / sa.credits) * (y.plays / sb.credits)),
      trackId: (pick || ta || tb)?.trackId ?? null });
  }
  shared.sort((p, q) => q.weight - p.weight || q.a + q.b - (p.a + p.b) || p.name.localeCompare(q.name));
  out.sharedArtistCount = shared.length;
  out.sharedArtists = shared.slice(0, TOP_SHARED).map(({ weight, ...e }) => ({ ...e, share: Math.round(weight * 1000) / 1000 }));

  const st = [];
  for (const [id, x] of sa.tracks) {
    const y = sb.tracks.get(id);
    if (y) st.push({ trackId: id, title: x.title || y.title, artist: x.artist || y.artist, a: x.plays, b: y.plays, playable: viewer !== null });
  }
  st.sort((p, q) => Math.min(q.a, q.b) - Math.min(p.a, p.b) || q.a + q.b - (p.a + p.b) || p.title.localeCompare(q.title));
  out.sharedTrackCount = st.length;
  out.sharedTracks = st.slice(0, TOP_TRACKS);

  // "Only X": X's heavy artists the other never played. Doubles as the recommendation list for the other side.
  const only = (mine, theirs, side) => {
    const l = [];
    for (const [k, x] of mine.artists) {
      if (x.plays < MIN_ONLY_PLAYS || theirs.artists.has(k)) continue;
      const t = topTrack(x);
      l.push({ name: x.name, plays: x.plays, trackId: t?.trackId ?? null, track: t?.title ?? null, playable: !!t && viewer === side });
    }
    return l.sort((p, q) => q.plays - p.plays || p.name.localeCompare(q.name)).slice(0, TOP_ONLY);
  };
  out.onlyA = only(sa, sb, "a");
  out.onlyB = only(sb, sa, "b");

  if (sa.genrePlays >= MIN_GENRE_PLAYS && sb.genrePlays >= MIN_GENRE_PLAYS) {
    out.genre.available = true;
    out.genre.score = Math.round(100 * overlapScore(sa.genres, sb.genres, sa.genrePlays, sb.genrePlays));
    const g = [];
    for (const [k, x] of sa.genres) {
      const y = sb.genres.get(k);
      if (y) g.push({ name: x.name, a: x.plays, b: y.plays, weight: Math.sqrt((x.plays / sa.genrePlays) * (y.plays / sb.genrePlays)) });
    }
    g.sort((p, q) => q.weight - p.weight);
    out.genre.shared = g.slice(0, TOP_GENRES).map(({ weight, ...e }) => e);
  }
  return out;
}
