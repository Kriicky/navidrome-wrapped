// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/** Shared check: no visible backdrop piece may intersect the active story slide's content or the controls. Call after the slide has settled. */
export async function overlaps(page) {
  return page.evaluate(() => {
    const sl = document.querySelector(".st-slide.is-active"), bad = [];
    if (!sl) return ["no active slide"];
    const rs = [];
    const add = (r, what) => { if (r.width > 1 && r.height > 1) rs.push({ l: r.left, t: r.top, r: r.right, b: r.bottom, what }); };
    for (const e of sl.querySelectorAll("*")) {
      if (e.closest(".st-ghost") || e.closest("[hidden]") || (e.closest("svg") && e.tagName.toLowerCase() !== "svg")) continue;
      const cs = getComputedStyle(e); if (cs.visibility === "hidden" || cs.display === "none" || +cs.opacity === 0) continue;
      const svg = e.tagName.toLowerCase() === "svg";
      if (!svg && e.children.length) continue;
      if (!svg && (e.textContent || "").trim() && !/^(IMG|I)$/.test(e.tagName)) { const g = document.createRange(); g.selectNodeContents(e); add(g.getBoundingClientRect(), e.className || e.tagName); }
      else add(e.getBoundingClientRect(), e.className || e.tagName);
    }
    document.querySelectorAll(".st-top > *, .st-nav button").forEach((c) => { if (!c.hidden) add(c.getBoundingClientRect(), "ctl:" + (c.id || c.className)); });
    document.querySelectorAll(".bd-mv").forEach((p, i) => {
      if (+getComputedStyle(p).opacity < 0.05) return;
      const r = p.getBoundingClientRect();
      for (const c of rs) if (r.left < c.r && r.right > c.l && r.top < c.b && r.bottom > c.t) { bad.push(`piece${i} x ${c.what} [${Math.round(c.l)},${Math.round(c.t)},${Math.round(c.r)},${Math.round(c.b)}] piece[${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}]`); break; }
    });
    return bad;
  });
}
