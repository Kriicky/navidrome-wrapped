// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky
/**
 * auth.js — tiny session client shared by the dashboard (app.js) and the Wrapped page (story.js).
 * The server session (HttpOnly cookie, GET /api/session) is the only source of truth for "who am I".
 * localStorage "nw-user" is just a remembered *preferred* username for prefilling; it grants nothing.
 */

/** Current session: { user: string|null, loginRequired: boolean }. Offline/failed → locked + signed out. */
export async function getSession() {
  try {
    const r = await fetch("/api/session", { credentials: "same-origin" });
    if (r.ok) {
      const s = await r.json();
      return { user: s.user || null, loginRequired: s.loginRequired !== false };
    }
  } catch { /* fall through */ }
  return { user: null, loginRequired: true };
}

/** POST /api/login → { ok:true, user } or { ok:false, error } with a human-readable message (401, 429, network). */
export async function login(username, password) {
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username, password }),
    });
    let data = {};
    try { data = await res.json(); } catch { /* non-JSON error body */ }
    if (res.ok && data.user) return { ok: true, user: data.user };
    if (res.status === 429) {
      const mins = Math.max(1, Math.ceil((parseInt(res.headers.get("Retry-After") || "0", 10)) / 60));
      return { ok: false, status: 429, error: `Too many failed attempts. Try again in about ${mins} minute${mins !== 1 ? "s" : ""}.` };
    }
    return { ok: false, status: res.status, error: data.error || `Sign-in failed (HTTP ${res.status})` };
  } catch {
    return { ok: false, status: 0, error: "Could not reach the server. Check your connection and try again." };
  }
}

/** POST /api/logout (best effort: the cookie may linger until expiry if the request fails). */
export async function logout() {
  try {
    const r = await fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", credentials: "same-origin" });
    await r.text();
  } catch { /* ignore */ }
}

export const preferredUser = () => { try { return localStorage.getItem("nw-user"); } catch { return null; } };
export const rememberUser = (u) => { try { u ? localStorage.setItem("nw-user", u) : localStorage.removeItem("nw-user"); } catch { /* private mode */ } };
