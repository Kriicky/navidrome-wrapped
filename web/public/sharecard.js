// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * sharecard.js — the Wrapped share card: the "liner notes" as a PNG, drawn client-side on a canvas.
 *
 * Pure helpers (buildCardModel, layoutFor, fitText, cardFilename) have no DOM access so node tests can import them.
 * Drawing uses system fonts only (same stacks as theme.css) and flat paper/ink/vermilion colours: no gradients,
 * no shadows. Images come from same-origin endpoints (/api/cover, /api/artwork) so the canvas is never tainted.
 * Data is whatever the story already loaded for the signed-in user; nothing extra is fetched except the cover art.
 */

export const FORMATS = {
  story: { w: 1080, h: 1920 },
  square: { w: 1080, h: 1080 },
};
export const COLORS = { // sRGB equivalents of theme.css (light): --background, --card, --foreground, --muted-foreground, --border, --brand
  paper: "#f7f2e8", card: "#fdfaf4", ink: "#1d140d", muted: "#5b5048", rule: "#d8d0c3", brand: "#bd2900", onBrand: "#fdfcf8",
};
export const FONTS = {
  serif: `"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", "Source Serif 4", Charter, Georgia, serif`,
  sans: `system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Roboto, sans-serif`,
};

const clean = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
const num = (n) => (Number.isFinite(+n) ? Math.max(0, Math.round(+n)) : 0);

/** Turn the story's stats payload into exactly what the card prints (top 5s, labels, counts). */
export function buildCardModel(data, { user = "", locale } = {}) {
  data = data || {};
  const raw = data.period && data.period !== "all-time" && data.period !== "all" ? String(data.period) : "all";
  const periodLabel = /^\d{4}$/.test(raw) ? raw : raw === "all" ? "All time" : clean(raw);
  const mins = Math.round(num(data.totalListeningMs) / 60000);
  const plays = num(data.totalPlays);
  const top = (arr, f) => (Array.isArray(arr) ? arr : []).slice(0, 5).map(f).filter((r) => r.name);
  const artists = top(data.topArtists, (a) => ({ name: clean(a?.name), plays: num(a?.plays) }));
  const tracks = top(data.topTracks, (t) => ({ name: clean(t?.title), sub: clean(t?.artist), plays: num(t?.plays) }));
  const genre = clean(data.topGenres?.[0]?.name);
  const streak = num(data.longestStreakDays);
  const fmt = (n) => n.toLocaleString(locale);
  return {
    user: clean(user), period: raw, periodLabel,
    minutes: mins, minutesText: fmt(mins), plays, playsText: fmt(plays),
    artists, tracks, genre, streak,
    topArtist: artists[0]?.name || "",
    facts: [
      ["Plays", fmt(plays)],
      genre ? ["Top genre", genre] : null,
      streak ? ["Longest streak", `${fmt(streak)} day${streak === 1 ? "" : "s"}`] : null,
    ].filter(Boolean),
    empty: plays === 0 && !artists.length && !tracks.length,
  };
}

export function cardFilename(user, period, format = "story") {
  const slug = (s) => clean(s).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 40) || "x";
  return `wrapped-${slug(user)}-${slug(period === "all-time" ? "all" : period)}${format === "square" ? "-square" : ""}.png`;
}

/** Boxes for each block, in canvas pixels. Pure so tests can check nothing overlaps or leaves the canvas. */
export function layoutFor(format) {
  const { w, h } = FORMATS[format] || FORMATS.story;
  const m = 80, inner = w - m * 2;
  if (format === "square") {
    const cover = 240;
    return {
      w, h, m, inner, kind: "square",
      head: { x: m, y: 50, w: inner - cover - 40, h: cover }, cover: { x: w - m - cover, y: 50, w: cover, h: cover },
      stats: { x: m, y: 330, w: inner, h: 230 },
      lists: [
        { key: "artists", title: "Top artists", x: m, y: 590, w: 440, rows: 5, rowH: 58 },
        { key: "tracks", title: "Top tracks", x: w - m - 440, y: 590, w: 440, rows: 5, rowH: 58 },
      ],
      foot: { x: m, y: h - 64, w: inner },
    };
  }
  const cover = 380;
  return {
    w, h, m, inner, kind: "story",
    head: { x: m, y: 80, w: inner - cover - 40, h: cover }, cover: { x: w - m - cover, y: 80, w: cover, h: cover },
    stats: { x: m, y: 570, w: inner, h: 330 },
    lists: [
      { key: "artists", title: "Top artists", x: m, y: 915, w: inner, rows: 5, rowH: 76 },
      { key: "tracks", title: "Top tracks", x: m, y: 1365, w: inner, rows: 5, rowH: 76 },
    ],
    foot: { x: m, y: h - 72, w: inner },
  };
}

/** Shorten `text` with an ellipsis so it fits `maxW` in the context's current font. */
export function fitText(ctx, text, maxW) {
  text = String(text ?? "");
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = Array.from(text);
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, mid).join("").trimEnd() + "…").width <= maxW) lo = mid; else hi = mid - 1;
  }
  return chars.slice(0, lo).join("").trimEnd() + "…";
}

/** Largest font size (<= max, >= min) at which `text` fits on one line; the caller sets the font via `setFont(size)`. */
export function fitSize(ctx, text, maxW, max, min, setFont) {
  for (let s = max; s > min; s -= 2) { setFont(s); if (ctx.measureText(text).width <= maxW) return s; }
  setFont(min);
  return min;
}

/** Load the first URL that yields an image; null if none (missing art is fine, the card draws a flat block). */
export function loadImage(urls, timeoutMs = 8000) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  const one = (src) => new Promise((resolve) => {
    const img = new Image();
    const t = setTimeout(() => { img.onload = img.onerror = null; resolve(null); }, timeoutMs);
    img.onload = () => { clearTimeout(t); resolve(img.naturalWidth > 0 ? img : null); };
    img.onerror = () => { clearTimeout(t); resolve(null); };
    img.src = src;
  });
  return (async () => { for (const u of list) { const i = await one(u); if (i) return i; } return null; })();
}

function drawCover(ctx, img, box, name) {
  const { x, y, w, h } = box;
  ctx.fillStyle = COLORS.ink; ctx.fillRect(x, y, w, h);
  if (img) {
    const s = Math.max(w / img.naturalWidth, h / img.naturalHeight), sw = w / s, sh = h / s;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
  } else {
    ctx.fillStyle = COLORS.paper; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    ctx.font = `700 ${Math.round(h * 0.5)}px ${FONTS.serif}`;
    ctx.fillText((Array.from(name || "")[0] || "♪").toUpperCase(), x + w / 2, y + h * 0.66);
    ctx.textAlign = "left";
  }
  ctx.strokeStyle = COLORS.ink; ctx.lineWidth = 4; ctx.strokeRect(x - 2, y - 2, w + 4, h + 4);
}

function drawList(ctx, L, spec, items, sub) {
  const { x, y, w, rows, rowH, title } = spec;
  ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
  ctx.fillStyle = COLORS.ink; ctx.fillRect(x, y, w, 4);
  ctx.font = `700 22px ${FONTS.sans}`; ctx.fillStyle = COLORS.muted;
  ctx.fillText(title.toUpperCase().split("").join(" "), x, y + 38);
  const big = L.kind === "story", ns = big ? 40 : 28, ss = big ? 24 : 18;
  for (let i = 0; i < rows; i++) {
    const it = items[i], top = y + 58 + i * rowH, base = top + rowH * (sub ? 0.5 : 0.62);
    ctx.fillStyle = COLORS.rule; ctx.fillRect(x, top + rowH - 1, w, 2);
    if (!it) continue;
    const rankW = big ? 64 : 44;
    ctx.font = `700 ${big ? 38 : 26}px ${FONTS.serif}`; ctx.fillStyle = i === 0 ? COLORS.brand : COLORS.muted;
    ctx.fillText(String(i + 1), x, base);
    const right = `${it.plays.toLocaleString()}`;
    ctx.font = `700 ${ss + 2}px ${FONTS.serif}`; ctx.textAlign = "right"; ctx.fillStyle = COLORS.ink;
    ctx.fillText(right, x + w, base);
    const rw = ctx.measureText(right).width + 16;
    ctx.textAlign = "left";
    const maxW = w - rankW - rw;
    ctx.font = `${i === 0 ? 700 : 600} ${ns}px ${FONTS.serif}`; ctx.fillStyle = COLORS.ink;
    ctx.fillText(fitText(ctx, it.name, maxW), x + rankW, base);
    if (sub && it.sub) {
      ctx.font = `${ss}px ${FONTS.sans}`; ctx.fillStyle = COLORS.muted;
      ctx.fillText(fitText(ctx, it.sub, maxW), x + rankW, base + ss + 8);
    }
  }
}

/** Draw the card onto `canvas` (sized to the format). `images.cover` is an already loaded Image or null. */
export function drawCard(canvas, model, format = "story", images = {}) {
  const L = layoutFor(format);
  canvas.width = L.w; canvas.height = L.h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = COLORS.paper; ctx.fillRect(0, 0, L.w, L.h);
  ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
  const story = L.kind === "story";

  // Head: heavy rule, kicker, user, year numeral | cover
  const H = L.head;
  ctx.fillStyle = COLORS.brand; ctx.fillRect(L.m, H.y - 28, L.inner, 8);
  ctx.font = `700 22px ${FONTS.sans}`; ctx.fillStyle = COLORS.brand;
  ctx.fillText("LINER NOTES".split("").join(" "), H.x, H.y + 22);
  ctx.fillStyle = COLORS.ink;
  const userSize = fitSize(ctx, model.user, H.w, story ? 58 : 40, 28, (s) => { ctx.font = `italic 400 ${s}px ${FONTS.serif}`; });
  ctx.fillText(fitText(ctx, model.user, H.w), H.x, H.y + 22 + userSize + 18);
  const yearText = model.periodLabel;
  const yearSize = fitSize(ctx, yearText, H.w, story ? 250 : 130, 60, (s) => { ctx.font = `700 ${s}px ${FONTS.serif}`; });
  ctx.fillText(yearText, H.x, H.y + H.h - 6);
  drawCover(ctx, images.cover || null, L.cover, model.topArtist || model.user);

  // Stats: minutes numeral + small facts
  const S = L.stats;
  ctx.fillStyle = COLORS.ink; ctx.fillRect(S.x, S.y, S.w, 4);
  ctx.font = `700 22px ${FONTS.sans}`; ctx.fillStyle = COLORS.muted;
  ctx.fillText("MINUTES LISTENED".split("").join(" "), S.x, S.y + 44);
  const numMax = S.w;
  const numSize = fitSize(ctx, model.minutesText, numMax, story ? 190 : 100, 60, (s) => { ctx.font = `700 ${s}px ${FONTS.serif}`; });
  ctx.fillStyle = COLORS.ink;
  const numBase = S.y + 44 + 24 + numSize * 0.8;
  ctx.fillText(model.minutesText, S.x, numBase);
  // Facts row beneath the numeral
  const facts = model.facts, fy = numBase + (story ? 60 : 38), colW = S.w / Math.max(1, facts.length);
  facts.forEach(([k, v], i) => {
    const fx = S.x + i * colW;
    ctx.font = `600 18px ${FONTS.sans}`; ctx.fillStyle = COLORS.muted;
    ctx.fillText(k.toUpperCase().split("").join(" "), fx, fy);
    ctx.font = `700 ${story ? 38 : 26}px ${FONTS.serif}`; ctx.fillStyle = COLORS.ink;
    ctx.fillText(fitText(ctx, v, colW - 24), fx, fy + (story ? 44 : 32));
  });

  // Lists
  for (const spec of L.lists) {
    drawList(ctx, L, spec, spec.key === "artists" ? model.artists : model.tracks, spec.key === "tracks");
  }
  if (model.empty) {
    ctx.font = `italic 400 36px ${FONTS.serif}`; ctx.fillStyle = COLORS.muted;
    ctx.fillText("No plays in this period yet.", L.lists[0].x, L.lists[0].y + 120);
  }

  // Foot
  ctx.fillStyle = COLORS.ink; ctx.fillRect(L.foot.x, L.foot.y - 30, L.foot.w, 2);
  ctx.font = `600 20px ${FONTS.sans}`; ctx.fillStyle = COLORS.muted;
  ctx.fillText("Made from what I actually played", L.foot.x, L.foot.y + 2);
  ctx.textAlign = "right"; ctx.fillStyle = COLORS.brand;
  ctx.fillText("Navidrome Wrapped", L.foot.x + L.foot.w, L.foot.y + 2);
  ctx.textAlign = "left";
  return canvas;
}

export const canvasToBlob = (canvas) => new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Could not encode image"))), "image/png"));

/** Render the card to a PNG Blob. `coverUrls`: candidate URLs for the hero image, best first. */
export async function renderCardBlob(data, { user, format = "story", coverUrls = [] } = {}) {
  try { await document.fonts?.ready; } catch { /* system fonts: nothing to wait for */ }
  const model = buildCardModel(data, { user });
  const cover = await loadImage(coverUrls);
  const canvas = document.createElement("canvas");
  drawCard(canvas, model, format, { cover });
  return { blob: await canvasToBlob(canvas), model };
}

/** Share the image with the OS share sheet when the device supports files (phones), else download it. */
export async function shareOrDownload(blob, filename, { title = "My Navidrome Wrapped", preferShare = true } = {}) {
  const file = new File([blob], filename, { type: "image/png" });
  if (preferShare && navigator.canShare?.({ files: [file] }) && navigator.share) {
    try { await navigator.share({ files: [file], title }); return "shared"; }
    catch (e) { if (e?.name === "AbortError") return "cancelled"; /* else fall through to download */ }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.rel = "noopener";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return "downloaded";
}
