// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * backdrop.js — cut-paper layer between the paper and the content cards (on by default).
 * Opt out with ?backdrop=off (stored in localStorage nw-backdrop=off); ?backdrop=on / cutpaper clears the opt-out.
 * Dashboard: absolutely positioned layer behind <main>/hero; flat vermilion/ink shapes peek out from behind the
 * opaque cards, plus outlined serif numerals (year, SIDE A) in the side margins (desktop) or between sections (phone).
 * Story: a layer inside the fixed .st stage, beneath the slides. Three pieces re-composed per slide (event nw:slide from story.js), CSS-transitioned; slow idle drift.
 */
(function () {
  "use strict";
  var KEY = "nw-backdrop", off = false;
  try {
    var q = new URLSearchParams(location.search).get("backdrop");
    if (q !== null) { if (q === "off") localStorage.setItem(KEY, "off"); else localStorage.removeItem(KEY); off = q === "off"; }
    else off = localStorage.getItem(KEY) === "off";
  } catch (e) { /* storage blocked */ }
  if (off) return;
  var root = document.documentElement;
  root.setAttribute("data-backdrop", "cutpaper");

  var layer, storyHost, raf = 0;
  function year() {
    var s = document.getElementById("period-year");
    if (s && /^\d{4}$/.test(s.value)) return s.value;
    var c = document.getElementById("cover-year");
    if (c && /^\d{4}$/.test((c.textContent || "").trim())) return c.textContent.trim();
    return String(new Date().getFullYear());
  }
  function el(cls, css, html) {
    var d = document.createElement("div"); d.className = "bd-p " + (cls || "");
    if (css) d.style.cssText = css; if (html) d.innerHTML = html; return d;
  }
  function px(o) { var s = ""; for (var k in o) s += k.replace(/[A-Z]/g, function (c) { return "-" + c.toLowerCase(); }) + ":" + (typeof o[k] === "number" ? Math.round(o[k]) + "px" : o[k]) + ";"; return s; }
  /** Shape for slot k centred at (x,y); s = base size, side = -1 left / 1 right. */
  function piece(k, x, y, s, side) {
    var kind = [0, 1, 3][k % 3];
    if (kind === 0) return el("bd-circle", px({ width: s * 1.3, height: s * 1.3, left: x - s * 0.65, top: y - s * 0.65 }));
    if (kind === 1) return el("bd-bars", px({ width: s * 1.1, height: s * 1.5, left: x - s * 0.55, top: y - s * 0.75, "--w": Math.max(8, s * 0.07), transform: "rotate(" + (side * 12) + "deg)" }));
    return el("bd-circle bd-arc", px({ width: s * 1.5, height: s * 1.5, left: x - s * 0.75, top: y - s * 0.75, borderWidth: s * 0.13 }));
  }
  /** Outlined serif words placed where nothing sits on top of them: vertical in the side margins (desktop), horizontal in the gaps between sections (phone). */
  function numerals(anchors, wide, vw, H) {
    var words = [year(), "SIDE A"];
    anchors.sort(function (a, b) { return a.t - b.t; });
    if (wide) {
      var ls = [], rs = [];
      anchors.forEach(function (a) { if (a.r - a.l > 500 && a.r - a.l < vw - 60) { ls.push(a.l); rs.push(a.r); } });
      if (!ls.length) return;
      ls.sort(function (x, y) { return x - y; }); rs.sort(function (x, y) { return x - y; });
      var l = ls[ls.length >> 1], r = rs[rs.length >> 1];
      if (l < 110 || r > vw - 110) return;
      var fs = Math.min(150, (l - 24) / 0.85), ys = [1500, 3300];
      words.forEach(function (w, i) {
        var y = Math.min(ys[i], H - 500), onLeft = i === 0, mx = onLeft ? l / 2 : (r + vw) / 2;
        layer.appendChild(el("bd-num bd-vert", px({ fontSize: fs, left: mx - fs * 0.4, top: y }), w));
      });
      return;
    }
    var gaps = [];
    for (var i = 1; i < anchors.length; i++) { var g = anchors[i].t - anchors[i - 1].b; if (g > 40) gaps.push({ y: anchors[i - 1].b, g: g }); }
    [0, 3].forEach(function (gi, i) {
      var gp = gaps[gi + 1]; if (!gp) return;
      var fs = Math.min(84, gp.g * 1.15);
      layer.appendChild(el("bd-num", px({ fontSize: fs, left: i ? vw - fs * 3.6 : 14, top: gp.y + (gp.g - fs * 0.8) / 2 }), words[i]));
    });
  }
  function renderDash() {
    var host = document.body, vw = root.clientWidth, H;
    if (!layer) { layer = document.createElement("div"); layer.id = "bd-layer"; layer.setAttribute("aria-hidden", "true"); host.insertBefore(layer, host.firstChild); }
    var sparse = /^#\/(artist|album|track|genre|blend)/.test(location.hash);
    root.classList.toggle("bd-tail", sparse && vw < 900);
    layer.textContent = ""; layer.style.height = "0px"; // collapse first: the layer's own old height must not feed back into the page height
    var H0 = Math.max(root.scrollHeight, document.body.scrollHeight); H = H0; layer.style.height = H + "px";
    var sy = window.pageYOffset, anchors = [];
    [].forEach.call(document.querySelectorAll(".fx-hero:not([hidden]), main > :not([hidden])"), function (e) {
      var r = e.getBoundingClientRect(); if (r.width > 200 && r.height > 40) anchors.push({ t: r.top + sy, b: r.bottom + sy, l: r.left, r: r.right });
    });
    var wide = vw >= 900;
    if (sparse) return renderSparse(anchors, wide, vw, H, sy);
    var s = wide ? 230 : 150, step = wide ? 560 : 420, k = 0;
    for (var y = wide ? 200 : 170; y < H - 60 && k < 14; y += step, k++) {
      var side = k % 2 ? 1 : -1, best = null, bd = 230, edge = 0;
      anchors.forEach(function (a) {
        if (Math.abs(a.t - y) < bd) { bd = Math.abs(a.t - y); best = a; edge = -1; }
        if (Math.abs(a.b - y) < bd) { bd = Math.abs(a.b - y); best = a; edge = 1; }
      });
      var cy = best ? (edge < 0 ? best.t - s * 0.14 : best.b + s * 0.14) : y, x;
      x = side < 0 ? (wide ? (best ? best.l : 170) - s * 0.2 : s * 0.4) : (wide ? (best ? best.r : vw - 170) + s * 0.2 : vw - s * 0.4);
      layer.appendChild(piece(k, x, cy, s, side));
    }
    numerals(anchors, wide, vw, H);
  }
  /** Detail + blend routes are short: few pieces, kept out of the content column, measured so nothing overlaps or is clipped.
   *  Desktop: pieces sit in the side margins, centred on the canvas edge (a clean half bleed). Phone: one piece in a reserved band below the content. */
  function renderSparse(anchors, wide, vw, H, sy) {
    var cl = 1e9, cr = 0, cb = 0, placed = [], hash = location.hash, seed = 0, i;
    for (i = 0; i < hash.length; i++) seed += hash.charCodeAt(i);
    anchors.forEach(function (a) { if (a.r - a.l > 200) { cl = Math.min(cl, a.l); cr = Math.max(cr, a.r); } cb = Math.max(cb, a.b); });
    if (cl > cr) return;
    var top = 140;
    function hit(r, gap) { return placed.some(function (p) { return r.left < p.right + gap && r.right > p.left - gap && r.top < p.bottom + gap && r.bottom > p.top - gap; }); }
    function box(e) { var r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top + sy - 0, bottom: r.bottom + sy - 0 }; }
    /* try to place; shrink piece up to 3 times until its box clears the content column and every other piece */
    function tryPlace(make, ok, shrinks) {
      for (var f = 1, n = 0; n <= shrinks; n++, f *= 0.85) {
        var e = make(f); layer.appendChild(e); var r = box(e);
        if (ok(r) && !hit(r, 28)) { placed.push(r); return true; }
        layer.removeChild(e);
      }
      return false;
    }
    if (wide) {
      var m = Math.min(cl, vw - cr), span = H - top - 90;
      if (m < 80) return;
      var n = Math.max(1, Math.min(4, Math.round(span / 520)));
      for (var j = 0; j < n; j++) {
        var cy = top + (j + 0.5) * span / n, side = (j + seed) % 2 ? 1 : -1, ex = side < 0 ? 0 : vw, kk = (j + seed) % 3;
        var s0 = Math.min(230, (m - 20) * 2 / 1.5);
        tryPlace(function (f) { return piece(kk, ex, cy, s0 * f, side); },
          function (r) { return side < 0 ? r.right <= cl - 16 : r.left >= cr + 16; }, 3);
      }
      /* one outlined word on a long page, fully inside the canvas, only where it clears everything */
      if (n >= 3 && m >= 110) {
        var fs = Math.min(120, (m - 24) / 0.85), w = year();
        for (var q = 0; q < n * 2; q++) {
          var onL = q % 2 === 0, yy = top + ((q >> 1) + 0.5) * span / n;
          var done = tryPlace(function () { return el("bd-num bd-vert", px({ fontSize: fs, left: onL ? (cl - fs) / 2 : cr + (vw - cr - fs) / 2, top: yy - fs * 1.2 }), w); },
            function (r) { return r.left >= 6 && r.right <= vw - 6 && r.top >= top && r.bottom <= H - 20; }, 0);
          if (done) break;
        }
      }
      return;
    }
    /* phone: no margins. One piece in the padded band under the content (main gets padding via .bd-tail). */
    var band = Math.min(220, H - cb - 24);
    if (band < 110) return;
    var d = Math.min(band - 20, 190), kind = seed % 3, by = cb + 20 + band / 2 - 10, bx = seed % 2 ? vw : 0;
    tryPlace(function (f) { return piece(kind, bx, by, d / 1.5 * f, bx ? 1 : -1); }, function (r) { return r.top >= cb + 8 && r.bottom <= H; }, 3);
  }
  /* ---- story: persistent pieces, one composition per slide, CSS-transitioned between them ---- */
  var pieces = [], sIdx = 0, sDir = 1, sBase = 140, reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)");
  function hash(i, p, n) { var h = Math.imul(i + 1, 2654435761) ^ Math.imul(p * 7 + n + 1, 40503); h = Math.imul(h ^ (h >>> 15), 2246822519); h ^= h >>> 13; return ((h >>> 0) % 1000) / 1000; }
  /** Deterministic composition for slide i: three pieces in three of the four corners (the unused corner rotates), bleeding off-canvas,
   *  so the centred text column stays clear. Returns [cx, cy, scale, rotation] per piece, in px. */
  function compose(i, vw, vh, s) {
    var port = vh > vw * 1.1; // phone: text runs from the top bar down to ~60% height, so the pieces live low and on the edges
    var slots = port ? [[0, 1], [1, 1], [1, 0.74], [0, 0.72]] : [[0, 0], [1, 0], [0, 1], [1, 1]], free = i % 4, use = [], out = [], p;
    for (p = 0; p < 4; p++) if (p !== free) use.push(slots[p]);
    var rot = (i >> 2) % 3; // which piece takes which slot changes every 4 slides
    for (p = 0; p < 3; p++) {
      var c = use[(p + i + rot) % 3], sc = port ? 0.7 + hash(i, p, 0) * 0.35 : 0.75 + hash(i, p, 0) * 0.65, inset = (hash(i, p, 1) * 0.5 - 0.15) * s * sc;
      var cx = c[0] * vw + (c[0] ? -1 : 1) * inset, cy = c[1] === 0 ? inset : c[1] === 1 ? vh - inset : c[1] * vh + (hash(i, p, 4) - 0.5) * vh * 0.06;
      if (!port) cx += (hash(i, p, 2) - 0.5) * vw * 0.16 * (c[0] ? -1 : 1); // slide along the edge a little
      out.push([cx, cy, sc, Math.round((hash(i, p, 3) - 0.5) * 120)]);
    }
    return out;
  }
  /* ---- content-aware placement: measure what is on the active slide (text, art, grids, chart bars) and the controls; keep pieces off them ---- */
  var fitCache = {}, slideRO = null, roTimer = 0;
  /** Content rects in host coords. Layout (offset*) geometry, so entry animations and transforms do not skew it; text leaves are tightened to their text range. */
  function measure() {
    var sl = storyHost.querySelector(".st-slide.is-active"), out = [];
    if (!sl) return out;
    var hr = storyHost.getBoundingClientRect(), sr = sl.getBoundingClientRect(), ox = sr.left - hr.left - sl.scrollLeft, oy = sr.top - hr.top - sl.scrollTop;
    function lay(e) { // offset box inside the slide
      var x = 0, y = 0, n = e;
      while (n && n !== sl) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; }
      return n === sl ? { l: ox + x, t: oy + y, r: ox + x + e.offsetWidth, b: oy + y + e.offsetHeight } : null;
    }
    function add(b) { if (b && b.r - b.l > 1 && b.b - b.t > 1) out.push(b); }
    var all = sl.querySelectorAll("*"), kids = new Map(), i;
    for (i = 0; i < all.length; i++) {
      var e = all[i];
      if (e.closest(".st-ghost") || e.hidden || e.closest("[hidden]") || e.closest("svg") && e.tagName.toLowerCase() !== "svg") continue;
      var svg = e.tagName.toLowerCase() === "svg", html = e instanceof HTMLElement;
      if (!svg && (!html || e.children.length)) continue;
      var h = html ? e : e.parentElement; if (!h || !h.offsetParent) continue;
      var b = lay(h); if (!b) continue;
      var cs = getComputedStyle(h);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      if (html && (e.textContent || "").trim() && !/^(IMG|I)$/.test(e.tagName)) { // text: shrink to the glyph box
        try { var rg = document.createRange(); rg.selectNodeContents(e); var tr = rg.getBoundingClientRect(), er = e.getBoundingClientRect();
          if (tr.width && er.width && er.width < b.r - b.l + 2) { b = { l: b.l + (tr.left - er.left), t: b.t + (tr.top - er.top), r: b.l + (tr.right - er.left), b: b.t + (tr.bottom - er.top) }; } } catch (x) { /* keep box */ }
      }
      add(b);
      var par = e.parentElement; if (par && par !== sl) kids.set(par, (kids.get(par) || 0) + 1);
    }
    sl.querySelectorAll(".st-disc").forEach(function (d) { var b = lay(d); if (b) add({ l: b.l, t: b.t, r: b.r + (b.r - b.l) * 0.38, b: b.b }); }); // the record slides out sideways (animation, not layout)
    kids.forEach(function (n, par) { if (n >= 6 && par instanceof HTMLElement) add(lay(par)); }); // a grid / chart reads as one block
    storyHost.querySelectorAll(".st-top > *, .st-nav button").forEach(function (c) {
      var r = c.getBoundingClientRect(); if (r.width && !c.hidden) add({ l: r.left - hr.left, t: r.top - hr.top, r: r.right - hr.left, b: r.bottom - hr.top });
    });
    return out;
  }
  function boxOf(cx, cy, w, h, sc, rot) {
    var a = rot * Math.PI / 180, W = w * sc, H = h * sc, bw = Math.abs(W * Math.cos(a)) + Math.abs(H * Math.sin(a)), bh = Math.abs(W * Math.sin(a)) + Math.abs(H * Math.cos(a));
    return { l: cx - bw / 2, r: cx + bw / 2, t: cy - bh / 2, b: cy + bh / 2 };
  }
  function hits(b, rs, g) { for (var i = 0; i < rs.length; i++) { var r = rs[i]; if (b.l < r.r + g && b.r > r.l - g && b.t < r.b + g && b.b > r.t - g) return true; } return false; }
  function seen(b, vw, vh) { var w = b.r - b.l, h = b.b - b.t; return Math.max(0, Math.min(b.r, vw) - Math.max(b.l, 0)) * Math.max(0, Math.min(b.b, vh) - Math.max(b.t, 0)) / (w * h); }
  /** Keep the composed slot when it is clear; otherwise the nearest clear spot (grid of positions incl. half-bleed at the edges), shrinking before giving up; hidden if nothing fits. */
  function fit(c, vw, vh, rs) {
    var FS = [1, 0.8, 0.62, 0.46], xs = [-0.08, 0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1, 1.08], ys = xs, placed = [];
    return c.map(function (q, p) {
      var e = pieces[p], best = null, f, bestScore = 1e18, j, k;
      function ok(cx, cy, sc) { var b = boxOf(cx, cy, e._w, e._h, sc, q[3]); return seen(b, vw, vh) >= 0.35 && !hits(b, rs, 12) ? b : null; }
      for (f = 0; f < FS.length && !best; f++) { var b0 = ok(q[0], q[1], q[2] * FS[f]); if (b0 && !hits(b0, placed, 0)) best = { v: [q[0], q[1], q[2] * FS[f], q[3], 1], b: b0 }; }
      if (!best) for (f = 0; f < FS.length; f++) for (j = 0; j < xs.length; j++) for (k = 0; k < ys.length; k++) {
        var cx = xs[j] * vw, cy = ys[k] * vh, sc = q[2] * FS[f], bb = ok(cx, cy, sc); if (!bb) continue;
        var sc2 = Math.hypot(cx - q[0], cy - q[1]) + (1 - FS[f]) * vw * 0.6 + (hits(bb, placed, 0) ? vw : 0);
        if (sc2 < bestScore) { bestScore = sc2; best = { v: [cx, cy, sc, q[3], 1], b: bb }; }
      }
      if (!best) return [q[0], q[1], q[2], q[3], 0];
      placed.push(best.b); return best.v;
    });
  }
  function composed() {
    var vw = storyHost.clientWidth, vh = storyHost.clientHeight, key = sIdx + "|" + vw + "|" + vh;
    return fitCache[key] || (fitCache[key] = fit(compose(sIdx, vw, vh, sBase), vw, vh, measure()));
  }
  function place(animate) {
    var c = composed(), n = pieces.length;
    pieces.forEach(function (e, p) {
      var d = animate && !(reduce && reduce.matches) ? (sDir > 0 ? p : n - 1 - p) * 70 : 0;
      e.style.transitionDelay = d + "ms";
      e.style.transitionDuration = animate && !(reduce && reduce.matches) ? "" : "0s";
      e.style.opacity = c[p][4] ? "" : "0";
      e.style.transform = "translate3d(" + Math.round(c[p][0] - e._w / 2) + "px," + Math.round(c[p][1] - e._h / 2) + "px,0) rotate(" + c[p][3] + "deg) scale(" + c[p][2].toFixed(2) + ")";
    });
    watchSlide();
  }
  /** Content that arrives late (the streak grid, count-ups, images) changes the slide's size: drop its cached fit and re-place. */
  function watchSlide() {
    if (!window.ResizeObserver) return;
    if (!slideRO) slideRO = new ResizeObserver(function () {
      clearTimeout(roTimer);
      roTimer = setTimeout(function () { if (!storyHost || !pieces.length) return; var vw = storyHost.clientWidth, vh = storyHost.clientHeight; delete fitCache[sIdx + "|" + vw + "|" + vh]; place(true); }, 120);
    });
    slideRO.disconnect();
    var sl = storyHost.querySelector(".st-slide.is-active");
    if (sl) { slideRO.observe(sl); sl.querySelectorAll(".st-inner, .st-inner *").forEach(function (n) { if (n.children.length > 2 || n.matches(".st-inner")) slideRO.observe(n); }); }
  }
  function renderStory() {
    var vw = storyHost.clientWidth, vh = storyHost.clientHeight, m = Math.min(vw, vh), s = Math.max(130, m * 0.36);
    if (!layer) { layer = document.createElement("div"); layer.id = "bd-layer"; layer.className = "bd-story"; layer.setAttribute("aria-hidden", "true"); storyHost.insertBefore(layer, storyHost.firstChild); }
    layer.textContent = ""; pieces = []; sBase = s; fitCache = {};
    [piece(0, 0, 0, s, 1), piece(1, 0, 0, s, 1), piece(2, 0, 0, s, -1)].forEach(function (e, p) {
      e.style.left = e.style.top = "0px"; e.className += " bd-mv"; e.style.transform = "none";
      e.style.setProperty("--dr", p % 2 ? "-1" : "1"); e.style.animationDuration = (17 + p * 4) + "s"; e.style.animationDelay = (-p * 5) + "s";
      layer.appendChild(e); e._w = e.offsetWidth; e._h = e.offsetHeight; pieces.push(e);
    });
    place(false);
  }
  document.addEventListener("nw:slide", function (ev) {
    var d = ev.detail || {}, i = +d.index; if (!(i >= 0)) return;
    sDir = d.dir || (i >= sIdx ? 1 : -1); sIdx = i;
    if (storyHost && pieces.length) place(true);
  });
  function render() { raf = 0; try { storyHost ? renderStory() : renderDash(); } catch (e) { /* decoration only */ } }
  function queue() { if (!raf) raf = requestAnimationFrame(render); }

  function init() {
    storyHost = document.querySelector("main.st");
    render();
    window.addEventListener("resize", queue); document.addEventListener("change", queue); window.addEventListener("hashchange", queue); window.addEventListener("load", queue);
    if (window.ResizeObserver) new ResizeObserver(queue).observe(storyHost || document.body);
    var m = document.querySelector("main"); if (m && window.MutationObserver && !storyHost) new MutationObserver(queue).observe(m, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "src"] });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
