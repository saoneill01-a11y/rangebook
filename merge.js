/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Merging saves from more than one phone or computer.

   Each kind of data (Shooting profiles, guns, ammo, a reloading recipe...) is saved as one whole document.
   When a device saves, it also sends the version it started from ("base"; pages older than 2.55.82 send what
   they last saved as "base" and what they last loaded as "seen"). The server compares three versions, piece by piece:
     - pieces this device didn't change keep whatever the server has now (another device's edits stay);
     - pieces only this device changed take this device's value;
     - pieces both changed keep the newest edit (by the time each edit was made).
   Lists of things with an id (loads, guns, trips, shots...) are matched by id, so adding, editing or
   deleting one item doesn't touch the others. Other lists and plain values are compared as a whole.

   The same path scheme is copied in public/index.html (rbDiffPaths) for the offline queue; keep them in step. */
"use strict";

const SEP = "\u001f";
const plain = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function eq(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    // treat numbers that JSON makes identical as equal (e.g. NaN never appears in saved data)
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!eq(a[k], b[k])) return false;
  return true;
}

// a list whose every entry is an object with its own, unique id
function idList(x) {
  if (!Array.isArray(x)) return false;
  const seen = new Set();
  for (const o of x) {
    if (!plain(o) || o.id === undefined || o.id === null || o.id === "") return false;
    const k = String(o.id);
    if (seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}
const byId = (x) => { const m = new Map(); if (Array.isArray(x)) for (const o of x) m.set(String(o.id), o); return m; };

// every place two versions differ: changed values, and items added or removed from id lists
function diffPaths(a, b, p = "", out = []) {
  if (eq(a, b)) return out;
  if (plain(a) && plain(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[k], b[k], p + SEP + k, out);
    return out;
  }
  if (idList(a) && idList(b) && (a.length || b.length)) {
    const A = byId(a), B = byId(b);
    for (const k of new Set([...A.keys(), ...B.keys()])) diffPaths(A.get(k), B.get(k), p + SEP + "#" + k, out);
    return out;
  }
  out.push(p);
  return out;
}

// the latest time recorded at this path, inside it, or on anything that contains it
function timeAt(times, p, dflt) {
  let m = -1;
  if (times) for (const k in times) {
    if (k === p || k.startsWith(p + SEP) || p.startsWith(k + SEP)) { const v = Number(times[k]); if (v > m) m = v; }
  }
  return m < 0 ? dflt : m;
}

/* The same answers as timeAt, for asking about many places: timeAt looks through every recorded time for each one, which froze
   the server for seconds on a long list (2.56.3). Here each time is filed once under every place that contains it. */
function timeIndex(times) {
  const at = new Map(), inside = new Map();
  if (times) for (const k in times) {
    const v = Number(times[k]); if (!(v >= 0)) continue;
    at.set(k, v);
    for (let p = k; ; p = p.slice(0, p.lastIndexOf(SEP))) { if (!(inside.get(p) >= v)) inside.set(p, v); if (p.lastIndexOf(SEP) < 0) break; }
  }
  return (p, dflt) => {
    let m = inside.has(p) ? inside.get(p) : -1;
    for (let i = p.lastIndexOf(SEP); i >= 0; i = i ? p.lastIndexOf(SEP, i - 1) : -1) { const v = at.get(p.slice(0, i)); if (v > m) m = v; }
    return m < 0 ? dflt : m;
  };
}

/* opts: base, seen (optional; pass hasSeen), mine, theirs, tMine(path), tTheirs(path) */
function merge3(opts) {
  const { hasSeen, tMine, tTheirs } = opts;
  function go(b, s, m, t, p) {
    if (eq(m, t)) return m;
    if (eq(m, b) || (hasSeen && eq(m, s))) return t; // this device didn't change it
    if (eq(t, b)) return m; // only this device changed it
    // both changed it
    if (plain(m) && plain(t)) {
      const out = {};
      for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
        const v = go(plain(b) ? b[k] : undefined, plain(s) ? s[k] : undefined, m[k], t[k], p + SEP + k);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    if (idList(m) && idList(t)) {
      const B = idList(b) ? byId(b) : new Map(), S = idList(s) ? byId(s) : new Map(), M = byId(m), T = byId(t);
      const res = new Map();
      for (const k of new Set([...M.keys(), ...T.keys()])) {
        const v = go(B.get(k), S.get(k), M.get(k), T.get(k), p + SEP + "#" + k);
        if (v !== undefined) res.set(k, v);
      }
      // keep this device's order, and put items only the server has after the one they followed there
      // (one pass over each list: looking every item up in the other list took seconds on a long one, 2.56.3)
      const after = new Map(), out = [], put = (k) => { for (; k !== undefined; k = after.get(k)) out.push(res.get(k)); };
      let prev = null;
      for (const k of T.keys()) { if (!res.has(k)) continue; if (!M.has(k)) after.set(prev, k); prev = k; }
      put(after.get(null));
      for (const k of M.keys()) if (res.has(k)) put(k);
      return out;
    }
    // the same value changed on both: the newest edit wins (this device on a tie)
    return tMine(p) >= tTheirs(p) ? m : t;
  }
  return go(opts.base, opts.seen, opts.mine, opts.theirs, "");
}

/* The ids inside saved or imported data ("id", and links like "ladderId" or "gunIds") are made by the app: letters, digits,
   dashes and underscores. One with anything else (quotes, angle brackets, spaces) didn't come from Range Book, and could be
   an attempt to run code on the page of whoever opens it (2.55.82). Returns true if there is one. */
const ID_OK = /^[A-Za-z0-9_.:-]{0,120}$/;
function badIds(o) {
  if (Array.isArray(o)) return o.some(badIds);
  if (!plain(o)) return false;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (k === "id" || /Ids?$/.test(k)) for (const x of Array.isArray(v) ? v : [v]) if (typeof x === "string" && !ID_OK.test(x)) return true;
    if (v !== null && typeof v === "object" && badIds(v)) return true;
  }
  return false;
}

module.exports = { SEP, badIds, eq, idList, diffPaths, timeAt, timeIndex, merge3 };
