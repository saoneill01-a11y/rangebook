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

   The same path scheme is copied in public/index.html (rbDiffPaths) for the offline queue, and so is fingerprint (rbPrint);
   keep them in step. */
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

/* Saving only what changed (2.56.29). A page used to send the whole document twice for each edit, what it is now and what it
   started from: 676 KB for one shot on a long list of range trips. Now it sends just the places that differ (rbParts in
   public/index.html):
     c: [{p: path, b: what was there, m: what is there now}]   (no b: added; no m: removed)
     o: [{p: path of a list, ids: its ids in this device's order}]   (only for lists where that changed)
   A path is a list of keys, with an item of an id list as [id]. fromParts puts the rest in from what the server has: anything
   the page didn't change comes out the same in both versions, and merge3 keeps the server's for those anyway. So merging the two
   gives what merging the whole documents would. It returns null when a place isn't there any more (its item was deleted on
   another device, say) or anything doesn't add up, and the page then sends all of it. */
function fingerprint(x) {
  const w = (v) => {
    if (v === null || typeof v !== "object") return v === undefined ? "null" : JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(w).join(",") + "]";
    return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + w(v[k])).join(",") + "}";
  };
  const s = w(x);
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return s.length + "." + (b >>> 0).toString(36) + "." + (a >>> 0).toString(36);
}
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
function fromParts(theirs, parts) {
  if (!plain(theirs) || !plain(parts) || !Array.isArray(parts.c) || !Array.isArray(parts.o)) return null;
  const NO = {}, node = () => ({ leaf: null, keys: new Map(), ids: new Map(), ord: null }), root = node();
  const at = (p) => {
    if (!Array.isArray(p) || p.length > 200) throw NO;
    let n = root;
    for (const k of p) {
      const item = Array.isArray(k), key = item ? k[0] : k;
      if (typeof key !== "string" || (item && k.length !== 1) || (!item && key === "__proto__")) throw NO;
      const m = item ? n.ids : n.keys;
      if (!m.has(key)) m.set(key, node());
      n = m.get(key);
    }
    return n;
  };
  // [what this device started from, what it has now] at one place
  const go = (n, t) => {
    const inside = n.keys.size + n.ids.size > 0 || n.ord;
    if (n.leaf) { if (inside) throw NO; return [own(n.leaf, "b"), own(n.leaf, "m")]; }
    if (n.ids.size || n.ord) {
      if (n.keys.size || !idList(t)) throw NO;
      const T = byId(t), B = [], M = [], listed = new Set(n.ord || []);
      for (const id of n.ord || T.keys()) {
        const kid = n.ids.get(id);
        if (kid) {
          if (!kid.leaf && !T.has(id)) throw NO; // changed here, deleted on another device: that needs the whole item
          const [b, m] = go(kid, T.get(id));
          if (m === undefined && n.ord) throw NO;
          if (b !== undefined) B.push(b);
          if (m !== undefined) M.push(m);
        } else if (T.has(id)) { B.push(T.get(id)); M.push(T.get(id)); }
      }
      for (const [id, kid] of n.ids) {
        if (n.ord ? listed.has(id) : T.has(id)) continue;
        if (!n.ord || !kid.leaf || own(kid.leaf, "m") !== undefined) throw NO;
        if (own(kid.leaf, "b") !== undefined) B.push(kid.leaf.b);
      }
      // the list was put in another order here: what it started from can't look the same, or merge3 would take it as unchanged
      if (n.ord) { const pos = new Map([...T.keys()].map((id, i) => [id, i])), i = (x) => (pos.has(String(x.id)) ? pos.get(String(x.id)) : T.size); B.sort((x, y) => i(x) - i(y)); }
      return [B, M];
    }
    if (!plain(t)) throw NO;
    const B = { ...t }, M = { ...t };
    for (const [k, kid] of n.keys) {
      const [b, m] = go(kid, own(t, k));
      if (b === undefined) delete B[k]; else B[k] = b;
      if (m === undefined) delete M[k]; else M[k] = m;
    }
    return [B, M];
  };
  try {
    for (const x of parts.c) { if (!plain(x) || !Array.isArray(x.p) || !x.p.length) return null; const n = at(x.p); if (n.leaf) return null; n.leaf = x; }
    for (const x of parts.o) {
      if (!plain(x) || !Array.isArray(x.ids) || x.ids.some((i) => typeof i !== "string") || new Set(x.ids).size !== x.ids.length) return null;
      const n = at(x.p); if (n.ord) return null; n.ord = x.ids;
    }
    const [base, mine] = go(root, theirs);
    // the server still has exactly what this device started from: then what was put together has to be exactly what's on its screen
    if (parts.hb === fingerprint(theirs) && parts.hm !== fingerprint(mine)) return null;
    return { base, mine };
  } catch (e) { if (e === NO) return null; throw e; }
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

/* What's on hand, when two devices changed it (2.56.52). A phone with no signal logs a trip (90 left of 100) while a computer types in a
   new count (200): the newest number used to win, and the other change was lost. Components keep a record of what was taken out (tripUse:
   {trip, session, batch or ladder: {part id: [kind, used, taken]}}), so each side's count with that put back is the count somebody
   entered. That's what is compared (the newest wins), and then everything taken out, on both, comes off it. */
function fixStock(base, mine, theirs, data) {
  if (![base, mine, theirs, data].every(plain)) return data;
  const near = (a, b) => Math.abs(a - b) < 0.0015, n = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const took = (d) => { const m = new Map(); if (plain(d.tripUse)) for (const t of Object.values(d.tripUse)) if (plain(t)) for (const [id, x] of Object.entries(t)) if (Array.isArray(x)) m.set(id, (m.get(id) || 0) + (n(x[2]) || 0)); return m; };
  const tb = took(base), tm = took(mine), tt = took(theirs), td = took(data);
  if (!tb.size && !tm.size && !tt.size) return data;
  let out = data;
  for (const kind of ["bullets", "powders", "primers", "brass", "patches"]) {
    if (![base[kind], mine[kind], theirs[kind], data[kind]].every(idList)) continue;
    const Bi = byId(base[kind]), M = byId(mine[kind]), T = byId(theirs[kind]);
    const list = data[kind].map((c) => {
      const id = String(c.id), h = [Bi, M, T].map((x) => (x.has(id) ? n(x.get(id).onHand) : null));
      if (h.includes(null) || n(c.onHand) === null) return c;
      const [gb, gm, gt] = [h[0] + (tb.get(id) || 0), h[1] + (tm.get(id) || 0), h[2] + (tt.get(id) || 0)];
      const g = near(gm, gb) ? gt : near(gt, gb) ? gm : c.onHand === h[2] && h[1] !== h[2] ? gt : gm;
      const v = Math.round((g - (td.get(id) || 0)) * 1000) / 1000;
      return near(v, c.onHand) ? c : { ...c, onHand: v };
    });
    if (list.some((c, i) => c !== data[kind][i])) out = { ...out, [kind]: list };
  }
  return out;
}
/* The same for an ammo entry's rounds loaded or bought (2.56.53): made is what was added, {batch or purchase: rounds}. The rest of the
   count is what somebody typed (the newest wins), and everything added, on both devices, goes on top. */
function fixMade(base, mine, theirs, data) {
  if (![base, mine, theirs, data].every((d) => plain(d) && idList(d.rows))) return data;
  const n = (v) => (typeof v === "number" && isFinite(v) ? v : null), sum = (a) => (plain(a.made) ? Object.values(a.made).reduce((x, v) => x + (n(v) || 0), 0) : 0);
  const Bi = byId(base.rows), M = byId(mine.rows), T = byId(theirs.rows);
  const rows = data.rows.map((a) => {
    const h = [Bi, M, T].map((x) => x.get(String(a.id))); if (h.some((x) => !x || n(x.bought) === null) || n(a.bought) === null || !h.some((x) => sum(x))) return a;
    const [gb, gm, gt] = h.map((x) => x.bought - sum(x));
    const g = gm === gb ? gt : gt === gb ? gm : a.bought === h[2].bought && h[1].bought !== h[2].bought ? gt : gm, v = Math.max(0, g + sum(a));
    return v === a.bought ? a : { ...a, bought: v };
  });
  return rows.some((a, i) => a !== data.rows[i]) ? { ...data, rows } : data;
}
module.exports = { fixStock, fixMade, fingerprint, fromParts, SEP, badIds, eq, idList, diffPaths, timeAt, timeIndex, merge3 };
