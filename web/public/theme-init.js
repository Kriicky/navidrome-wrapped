// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * theme-init.js — classic (blocking) script loaded in <head> BEFORE app.js.
 * First visit only (no saved choice): follow the OS colour scheme instead of forcing dark.
 * It persists that first choice under the same 'nw-theme' key app.js reads, so app.js's
 * own apply() lands on the same theme and the toggle keeps working. An explicit saved
 * choice is never touched.
 */
(function () {
  try {
    var root = document.documentElement;
    var saved = localStorage.getItem("nw-theme");
    if (saved !== "light" && saved !== "dark") {
      saved = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
      localStorage.setItem("nw-theme", saved);
    }
    root.classList.toggle("light", saved === "light");
    root.classList.toggle("dark", saved !== "light");
  } catch (e) { /* storage blocked: app.js falls back to dark */ }
})();
