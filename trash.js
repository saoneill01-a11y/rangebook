/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Undelete (2.55.89): what someone deletes is kept in the "trash" table for a number of days the admin sets (1 to 90,
   setting trashDays, 30 to start), then removed for good. It works from the saves themselves, so it catches a delete from
   any device or page: an item missing from a list that's being saved, a recipe, a photo or a file.

   One row per deleted thing:
     kind    load | doc:<document>:<list> | in:<where>:<list> (a piece of something that's still here) | file:<table>
     ref     its own id
     link    the id of what it belongs to (a trip's profile, a photo's trip...)
     parent  the trash row it went with: a profile's trips, a trip's photos. Those aren't listed; they come back, or go for
             good, with the parent.
     data    the item as it was, or the photo's or file's database row. The file itself stays in the photo folder.
   Deleted things still count toward a person's storage. Files a note leaves behind when it's locked in the vault are
   never kept: they'd be readable copies of something that was just encrypted. */
"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");

const DAY = 86400000, MIN_DAYS = 1, MAX_DAYS = 90, DEF_DAYS = 30;
const LISTS = {
  calc: ["loads", "ranges"], trips: ["trips"], rifles: ["rows", "scopes", "parts", "cans", "inventory", "mags", "gnotes"],
  components: ["bullets", "powders", "primers", "brass", "patches"], ammo: ["rows"], notes: ["rows"],
  training: ["profiles", "sessions", "drills"], testing: ["sessions"],
};
// photo and file tables: the column that says what each belongs to
const TABLES = { photos: "load_id", trip_photos: "trip_id", gun_photos: "rifle_id", box_photos: "ammo_id", vault_docs: "item_id", gear_files: "item_id" };
const IMAGES = ["photos", "trip_photos", "gun_photos", "box_photos"];
const plain = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const arr = (x) => (Array.isArray(x) ? x : []);
const str = (x) => String(x == null ? "" : x).trim();
const num = (x) => (x === null || x === "" || x === undefined || !isFinite(Number(x)) ? null : Number(x));

module.exports = function trash({ db, q, MERGE, HttpError, getDoc, putDoc, getTimes, putTimes, getSetting, PHOTO_DIR, SIZE_CACHE }) {
  db.exec(`CREATE TABLE IF NOT EXISTS trash(
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    link TEXT,
    parent TEXT,
    name TEXT NOT NULL DEFAULT '',
    date TEXT,
    data TEXT NOT NULL,
    file TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS trash_owner ON trash(owner_id, ref);
  CREATE INDEX IF NOT EXISTS trash_parent ON trash(parent);`);

  const days = () => { const d = Math.round(Number(getSetting("trashDays", DEF_DAYS))); return d >= MIN_DAYS && d <= MAX_DAYS ? d : DEF_DAYS; };
  let depth = 0;
  function tx(fn) {
    if (depth) return fn();
    db.exec("BEGIN"); depth++;
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } finally { depth--; }
  }

  /* ---- what to call it in the list ---- */
  const words = (...a) => a.map(str).filter(Boolean).join(" ");
  const firstLine = (t) => str(t).split("\n")[0].slice(0, 80);
  function label(kind, x) {
    const list = kind.split(":")[2] || "";
    if (kind === "load") return [str(x.title) || str(x.cartridge), null];
    if (kind === "doc:rifles:gnotes" && x.locked) return ["Locked note", null];
    if (kind === "doc:trips:trips") return [str(x.place), str(x.date)];
    if (kind === "doc:training:sessions" || kind === "doc:testing:sessions") return [str(x.name) || str(x.place), str(x.date)];
    if (kind === "doc:rifles:gnotes" || kind === "doc:notes:rows") return [firstLine(x.title) || firstLine(x.body), null];
    if (kind === "doc:rifles:mags") return [words(str(x.num) ? "#" + str(x.num) : "", x.mfr, x.model), null];
    if (kind === "doc:rifles:rows" || list === "scopes") return [str(x.nick) || str(x.name) || words(x.mfr, x.model), null];
    if (kind.startsWith("in:")) return [str(x.name) || (num(x.charge) != null ? num(x.charge) + " gr" : ""), str(x.date || x.tested || x.loaded)];
    return [str(x.name) && !str(x.mfr) ? str(x.name) : words(x.mfr, x.name || x.model || x.line, x.name ? "" : x.bullet) || str(x.title), null];
  }
  // nothing was ever typed into it (a new one left blank is dropped by the app): not worth keeping
  const DULL = new Set(["id", "kind", "type", "typeChecked", "typeGuessed", "created", "updated", "at", "builtin", "nameAuto", "favN", "ordN", "notes", "bcm", "unit", "click", "fp", "retMode", "look", "caliberUnit", "calUnit"]);
  function hollow(kind, x) {
    if (str(x.notes)) return false;
    if (kind === "doc:calc:loads") return !!x.nameAuto && !str(x.rifleId) && !str(x.ammoId) && !str(x.cart) && !["w", "mv", "bc"].some((k) => num(x[k]) != null);
    return !Object.keys(x).some((k) => { if (DULL.has(k)) return false; const v = x[k]; return typeof v === "string" ? v.trim() !== "" : typeof v === "number" ? true : Array.isArray(v) ? v.length > 0 : plain(v) ? Object.values(v).some((y) => y !== null && y !== "" && y !== undefined) : false; });
  }

  /* ---- putting things in ---- */
  const insert = (uid, e) => {
    const id = crypto.randomUUID(), text = JSON.stringify(e.data), size = e.file ? e.size : Buffer.byteLength(text);
    // it went with something that's already here, or was just deleted a moment before it
    const up = e.link ? q("SELECT id FROM trash WHERE owner_id=? AND ref=? AND file IS NULL ORDER BY deleted_at DESC LIMIT 1").get(uid, e.link) : null;
    q("INSERT INTO trash(id,owner_id,kind,ref,link,parent,name,date,data,file,size,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, uid, e.kind, String(e.ref), e.link || null, up ? up.id : null, str(e.name).slice(0, 200), str(e.date) || null, text, e.file || null, size, Date.now());
    if (!e.file) q("UPDATE trash SET parent=? WHERE owner_id=? AND link=? AND parent IS NULL AND id<>? AND deleted_at>?").run(id, uid, String(e.ref), id, Date.now() - 120000);
    return id;
  };
  const addRow = (uid, kind, x, i, more = {}) => { const [name, date] = label(kind, x); return insert(uid, { kind, ref: more.ref || x.id, link: more.link, name, date, data: { row: x, i, ...(more.data || {}) } }); };
  // the items of one list that are missing from the next version of it; null when it isn't a list of items
  const missing = (a, b) => {
    if (!Array.isArray(a) || !a.length || !MERGE.idList(a) || (Array.isArray(b) && b.length && !MERGE.idList(b))) return null;
    const left = new Set(arr(b).map((x) => String(x.id)));
    return a.map((x, i) => [x, i]).filter(([x]) => !left.has(String(x.id)));
  };
  const each = (a, b, fn) => { if (!Array.isArray(a) || !MERGE.idList(a) || !Array.isArray(b)) return; const B = new Map(b.map((x) => [String(x && x.id), x])); for (const x of a) { const y = B.get(String(x.id)); if (y) fn(x, y); } };
  const patRef = (e) => (e.photoId ? "ph:" + e.photoId : e.id);

  function captureDoc(uid, key, before, after) {
    if (!LISTS[key] || !plain(before)) return;
    const next = plain(after) ? after : {};
    for (const list of LISTS[key]) {
      const kind = `doc:${key}:${list}`;
      for (const [x, i] of missing(before[list], next[list]) || []) if (!hollow(kind, x)) addRow(uid, kind, x, i, { link: kind === "doc:trips:trips" ? str(x.trajId) : kind === "doc:training:sessions" ? str(x.profileId) : "" });
    }
    if (key === "trips") each(before.trips, next.trips, (x, y) => { for (const [s, i] of missing(x.strings, y.strings) || []) if (arr(s.shots).some((v) => num(v) > 0)) addRow(uid, "in:trips:strings", s, i, { data: { of: x.id, ofName: str(x.place), ofDate: str(x.date) } }); });
    if (key === "calc") each(before.loads, next.loads, (x, y) => { for (const [s, i] of missing(x.patterns, y.patterns) || []) addRow(uid, "in:calc:patterns", s, i, { ref: patRef(s), data: { of: x.id, ofName: str(x.name) } }); });
  }
  // a ladder goes with its groups; a group on its own is kept once something was shot or measured
  function captureLoad(uid, id, before, after) {
    if (!plain(before) || !plain(after)) return;
    const shot = (g) => arr(g.shots).some((v) => num(v) > 0) || num(g.groupSize) > 0, of = { of: id, ofName: str(after.title) || str(after.cartridge) };
    const L = missing(before.ladders, after.ladders) || [], G = missing(before.groups, after.groups) || [], gone = new Set(L.map(([l]) => String(l.id)));
    for (const [l, i] of L) { const gs = G.map(([g]) => g).filter((g) => String(g.ladderId) === String(l.id)); if (gs.some((g) => num(g.charge) != null || shot(g))) addRow(uid, "in:load:ladders", l, i, { data: { ...of, groups: gs } }); }
    for (const [g, i] of G) if (!gone.has(String(g.ladderId)) && shot(g)) addRow(uid, "in:load:groups", g, i, { data: of });
  }
  // an item that's in the list again (Undo, or another device had changed it): its trash row goes, and its photos come back
  function revive(uid, kind, ref) { for (const e of q("SELECT * FROM trash WHERE owner_id=? AND ref=? AND kind=?").all(uid, String(ref), kind)) putBack(uid, e, true); }
  function reviveNew(uid, pre, before, after, refOf = (x) => x.id) { for (const [x] of missing(after, arr(before)) || []) revive(uid, pre, refOf(x)); }
  function saveDoc(uid, key, before, after) {
    spare.length = 0;
    tx(() => {
      captureDoc(uid, key, before, after); putDoc(uid, key, after);
      if (!LISTS[key] || !plain(after) || !q("SELECT 1 AS x FROM trash WHERE owner_id=? LIMIT 1").get(uid)) return;
      const was = plain(before) ? before : {};
      for (const list of LISTS[key]) reviveNew(uid, `doc:${key}:${list}`, was[list], after[list]);
      if (key === "trips") each(after.trips, arr(was.trips), (x, y) => reviveNew(uid, "in:trips:strings", y.strings, x.strings));
      if (key === "calc") each(after.loads, arr(was.loads), (x, y) => reviveNew(uid, "in:calc:patterns", y.patterns, x.patterns, patRef));
    });
    cleanUp();
  }
  function saveLoad(uid, id, before, after, write) {
    spare.length = 0;
    tx(() => {
      captureLoad(uid, id, before, after); write();
      if (before == null) return revive(uid, "load", id);
      reviveNew(uid, "in:load:ladders", before.ladders, after.ladders); reviveNew(uid, "in:load:groups", before.groups, after.groups);
    });
    cleanUp();
  }
  function dropLoad(uid, row) {
    tx(() => {
      const d = JSON.parse(row.data), [name] = label("load", d);
      insert(uid, { kind: "load", ref: row.id, name, data: { row: d, created: row.created_at, shares: q("SELECT user_id FROM load_shares WHERE load_id=?").all(row.id).map((r) => r.user_id) } });
      dropFiles(uid, "photos", q("SELECT * FROM photos WHERE load_id=?").all(row.id));
      q("DELETE FROM loads WHERE id=?").run(row.id);
      q("DELETE FROM edit_times WHERE user_id=? AND key=?").run(uid, "load:" + row.id);
    });
  }

  /* ---- photos and files ---- */
  const fpath = (f) => path.join(PHOTO_DIR, path.basename(f));
  const inUse = (f) => Object.keys(TABLES).some((t) => q(`SELECT 1 AS x FROM ${t} WHERE file=? LIMIT 1`).get(f)) || !!q("SELECT 1 AS x FROM trash WHERE file=? LIMIT 1").get(f);
  function unlink(f) { if (!f || inUse(f)) return; SIZE_CACHE.delete(path.basename(f)); try { fs.unlinkSync(fpath(f)); } catch {} }
  const linkOf = (t, r) => { const v = str(r[TABLES[t]]); return t === "trip_photos" && !v ? "ph:" + r.id : t === "gun_photos" ? v.replace(/^pic-/, "") : v; };
  // the note these were on is locked: what's left outside the vault is a readable copy
  function lockedNote(uid, link) {
    const n = arr((getDoc(uid, "rifles") || {}).gnotes).find((x) => x && String(x.id) === link); if (n) return !!n.locked;
    const e = q("SELECT data FROM trash WHERE owner_id=? AND ref=? AND kind='doc:rifles:gnotes'").get(uid, link); return !!(e && (JSON.parse(e.data).row || {}).locked);
  }
  // rows: whole rows of that table. purge: a spare copy (something was moved or locked), so it isn't kept
  function dropFiles(uid, table, rows, purge) {
    const out = [];
    tx(() => { for (const r of rows) {
      const link = linkOf(table, r);
      if (!purge && !((table === "gun_photos" || table === "gear_files") && lockedNote(uid, link))) {
        let size = 0; try { size = fs.statSync(fpath(r.file)).size; } catch { size = -1; } // no file left: nothing to keep
        if (size >= 0) insert(uid, { kind: "file:" + table, ref: r.id, link, name: str(r.name || r.caption), date: null, data: r, file: r.file, size });
      }
      q(`DELETE FROM ${table} WHERE id=?`).run(r.id); out.push(r.file);
    } });
    out.forEach(unlink); // kept ones are still in use by their trash row
  }

  /* ---- putting things back ---- */
  const GONE = "That isn't here anymore. It was restored, or removed for good.";
  function knownIds(uid) { const s = new Set(); for (const k of Object.keys(LISTS)) { const d = getDoc(uid, k); if (plain(d)) for (const l of LISTS[k]) for (const x of arr(d[l])) if (x && x.id != null) s.add(String(x.id)); } return s; }
  const intoList = (list, x, i) => { const a = arr(list).slice(); if (!a.some((y) => y && String(y.id) === String(x.id))) a.splice(Math.min(Math.max(0, i | 0), a.length), 0, x); return a; };
  // say it was changed now, so an older edit still waiting on another device doesn't beat it
  const stamp = (uid, key, ...p) => { const t = getTimes(uid, key); t[p.map((x) => MERGE.SEP + x).join("")] = Date.now(); putTimes(uid, key, t); };
  function putRow(uid, e) {
    const d = JSON.parse(e.data), [where, key, list] = e.kind.split(":");
    if (e.kind === "load") {
      const have = q("SELECT owner_id FROM loads WHERE id=?").get(e.ref); if (have && have.owner_id !== uid) throw new HttpError(409, GONE);
      if (have) return;
      q("INSERT INTO loads(id,owner_id,data,created_at,updated_at) VALUES(?,?,?,?,?)").run(e.ref, uid, JSON.stringify(d.row), d.created || Date.now(), Date.now());
      for (const u of arr(d.shares)) if (q("SELECT 1 AS x FROM users WHERE id=?").get(u)) q("INSERT OR IGNORE INTO load_shares(load_id,user_id) VALUES(?,?)").run(e.ref, u);
      return;
    }
    if (where === "doc") {
      const doc = getDoc(uid, key), cur = plain(doc) ? doc : {}, x = d.row;
      if (key === "ammo") delete x.shared; // deleting it stopped sharing it
      putDoc(uid, key, { ...cur, [list]: intoList(cur[list], x, d.i) }); stamp(uid, "doc:" + key, list, "#" + x.id); return;
    }
    if (where === "in" && key === "load") {
      const L = q("SELECT data FROM loads WHERE id=? AND owner_id=?").get(d.of, uid); if (!L) throw new HttpError(409, "The load it was on has been deleted. If that's in the list too, restore the load first.");
      const o = JSON.parse(L.data);
      if (list === "ladders") { o.ladders = intoList(o.ladders, d.row, d.i); for (const g of arr(d.groups)) o.groups = intoList(o.groups, g, 1e9); }
      else { if (!arr(o.ladders).some((l) => String(l.id) === String(d.row.ladderId)) && arr(o.ladders).length) d.row.ladderId = o.ladders[0].id; o.groups = intoList(o.groups, d.row, d.i); }
      q("UPDATE loads SET data=?, updated_at=? WHERE id=?").run(JSON.stringify(o), Date.now(), d.of); stamp(uid, "load:" + d.of, list, "#" + d.row.id); return;
    }
    if (where === "in") {
      const doc = getDoc(uid, key), inner = key === "trips" ? "trips" : "loads", o = arr(doc && doc[inner]).find((x) => x && String(x.id) === String(d.of));
      if (!o) throw new HttpError(409, `The ${key === "trips" ? "range trip" : "profile"} it was on has been deleted. If that's in the list too, restore it first.`);
      o[list] = intoList(o[list], d.row, d.i);
      if (list === "strings") { // the trip's average and SD, worked out the way the app does
        const v = o.strings.flatMap((s) => arr(s.shots)).map(Number).filter((n) => isFinite(n) && n > 0).map(Math.round), n = v.length, m = n ? v.reduce((a, b) => a + b, 0) / n : 0;
        o.avgVel = n ? Math.round(m) : null; o.sd = n > 1 ? Math.trunc(Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / n) * 10) / 10 : null;
      }
      putDoc(uid, key, doc); stamp(uid, "doc:" + key, inner, "#" + d.of, list, "#" + d.row.id); return;
    }
    // a photo or file
    const t = key; if (!TABLES[t]) throw new HttpError(409, GONE);
    if (!fs.existsSync(fpath(e.file))) throw new HttpError(409, "Its file is missing on the server, so it can't be restored.");
    if (t === "photos" && !q("SELECT 1 AS x FROM loads WHERE id=? AND owner_id=?").get(d.load_id, uid)) throw new HttpError(409, "The load it was on has been deleted. If that's in the list too, restore the load first.");
    if (["trip_photos", "gun_photos", "gear_files"].includes(t) && e.link && !e.link.startsWith("ph:") && !knownIds(uid).has(e.link)) throw new HttpError(409, "What it was attached to has been deleted. If that's in the list too, restore it first.");
    const cols = q(`PRAGMA table_info(${t})`).all().map((c) => c.name).filter((c) => c in d);
    q(`INSERT OR IGNORE INTO ${t}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`).run(...cols.map((c) => d[c]));
  }
  // here: the item itself is already back, so only what went with it is needed
  function putBack(uid, e, here) {
    if (!here) putRow(uid, e);
    for (const c of q("SELECT * FROM trash WHERE parent=? AND owner_id=?").all(e.id, uid)) {
      try { putBack(uid, c, false); } catch (err) { if (!(err instanceof HttpError)) throw err; q("UPDATE trash SET parent=NULL WHERE id=?").run(c.id); }
    }
    q("DELETE FROM trash WHERE id=?").run(e.id);
    if (e.file) spare.push(e.file);
  }
  // a photo that was already back (from an imported backup, say) keeps the file it has, and the deleted one's file goes
  const spare = [];
  const cleanUp = () => { if (!depth) spare.splice(0).forEach(unlink); };
  const mine = (uid, id) => { const e = q("SELECT * FROM trash WHERE id=? AND owner_id=?").get(String(id), uid); if (!e) throw new HttpError(404, GONE); return e; };
  const restore = (uid, id) => { spare.length = 0; tx(() => putBack(uid, mine(uid, id), false)); cleanUp(); };

  /* ---- for good ---- */
  function removeTree(ids) {
    const files = [];
    tx(() => { const go = (id) => { for (const c of q("SELECT id FROM trash WHERE parent=?").all(id)) go(c.id); const r = q("SELECT file FROM trash WHERE id=?").get(id); if (r && r.file) files.push(r.file); q("DELETE FROM trash WHERE id=?").run(id); }; ids.forEach(go); });
    files.forEach(unlink);
  }
  const remove = (uid, id) => removeTree([mine(uid, id).id]);
  const empty = (uid) => removeTree(q("SELECT id FROM trash WHERE owner_id=? AND parent IS NULL").all(uid).map((r) => r.id));
  function expire() { const ids = q("SELECT id FROM trash WHERE parent IS NULL AND deleted_at<?").all(Date.now() - days() * DAY).map((r) => r.id); if (ids.length) { removeTree(ids); console.log(`Undelete: removed ${ids.length} item${ids.length === 1 ? "" : "s"} for good (deleted more than ${days()} day${days() === 1 ? "" : "s"} ago).`); } return ids.length; }
  // an account being deleted: its files (the rows go with the account)
  function dropAccount(uid) { const f = q("SELECT file FROM trash WHERE owner_id=? AND file IS NOT NULL").all(uid).map((r) => r.file); q("DELETE FROM trash WHERE owner_id=?").run(uid); return f; }

  /* ---- the list ---- */
  function list(uid) {
    expire();
    const rows = q("SELECT id, kind, ref, parent, name, date, data, file, size, deleted_at FROM trash WHERE owner_id=? ORDER BY deleted_at DESC").all(uid), kids = new Map();
    for (const r of rows) if (r.parent) { if (!kids.has(r.parent)) kids.set(r.parent, []); kids.get(r.parent).push(r); }
    const keep = days() * DAY, img = (r) => (r.file && IMAGES.includes(r.kind.slice(5)) ? r.id : null);
    const items = rows.filter((r) => !r.parent).map((r) => {
      const has = {}; let bytes = 0, thumb = null;
      const go = (x, top) => { bytes += x.size; thumb = thumb || img(x); if (!top) has[x.kind] = (has[x.kind] || 0) + 1; for (const c of kids.get(x.id) || []) go(c, false); };
      go(r, true);
      const o = { id: r.id, kind: r.kind, name: r.name, date: r.date, at: r.deleted_at, until: r.deleted_at + keep, bytes, has, thumb: thumb ? `/api/trash/${thumb}/photo` : null };
      if (r.kind.startsWith("in:") || r.kind === "file:vault_docs") { const d = JSON.parse(r.data); if (d.of) { o.on = d.ofName || ""; o.onDate = d.ofDate || ""; } if (r.kind === "in:load:ladders") o.groups = arr(d.groups).length; if (d.meta) { try { o.meta = JSON.parse(d.meta); } catch {} } }
      return o;
    });
    return { days: days(), bytes: rows.reduce((a, r) => a + r.size, 0), items };
  }
  function photo(uid, id) { const e = q("SELECT kind, file FROM trash WHERE id=? AND owner_id=?").get(id, uid); return e && e.file && IMAGES.includes(e.kind.slice(5)) && fs.existsSync(fpath(e.file)) ? fpath(e.file) : null; }
  const bytes = (uid) => q("SELECT COALESCE(SUM(size),0) AS s FROM trash WHERE owner_id=?").get(uid).s || 0;
  const allBytes = () => q("SELECT owner_id, SUM(size) AS s FROM trash GROUP BY owner_id").all();

  return { days, saveDoc, saveLoad, dropLoad, dropFiles, restore, remove, empty, expire, dropAccount, list, photo, bytes, allBytes, MIN_DAYS, MAX_DAYS };
};
