"use strict";
/*
 * Copyright (C) 2026 Sean O'Neill
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Range Book is free software under the GNU Affero General Public License, version 3 or later. See the LICENSE file.
 *
 * Range Book server — trajectory calculator + reloading log with user accounts.
 * No third-party packages: Node's built-in http, crypto and sqlite only.
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const net = require("node:net");
const { DatabaseSync } = require("node:sqlite");
const { Readable } = require("node:stream"), { pipeline } = require("node:stream/promises");
const { exportXlsx, exportPdf, targetPdf, tripReportPdf, gunsXlsx, gunsPdf, buildXlsx, zipStream, zipSize, crcOf } = require("./export.js");
const backupKit = require("./backup.js");
const shareKit = require("./shares.js");
const MERGE = require("./merge.js");
const HOSTED_KIT = require("./hosted.js");
const trashKit = require("./trash.js");

/* ---------------- configuration ---------------- */
const PORT = parseInt(process.env.PORT || "9090", 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const PUBLIC_DIR = path.join(__dirname, "public");
const SEED_FILE = process.env.SEED_FILE || path.join(__dirname, "seed", "initial.json");
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "admin").trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
// the version is the newest entry in public/changelog.json (the What's new page reads the same file)
// where people can get this copy's source code (the AGPL asks a hosted copy to say); shown on the Help page
// the official project; a changed copy run for other people should set SOURCE_URL to where its own code is published
const DEFAULT_SOURCE_URL = "https://github.com/saoneill01-a11y/rangebook";
const SOURCE_URL = /^https?:\/\/[^\s"'<>]+$/.test(process.env.SOURCE_URL || "") ? process.env.SOURCE_URL : DEFAULT_SOURCE_URL;
const APP_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, "public", "changelog.json"), "utf8")).releases[0].version; } catch { return "dev"; } })();
const COOKIE_SECURE = /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE || "");
const SESSION_DAYS = Math.max(1, parseInt(process.env.SESSION_DAYS || "30", 10));
const TRUST_PROXY = /^(1|true|yes|cloudflare)$/i.test(process.env.TRUST_PROXY || "");
// TRUST_PROXY=cloudflare: only Cloudflare reaches this server (a tunnel, or Cloudflare's proxy), so its CF-Connecting-IP
// header is the visitor's address. With plain true it's ignored, since behind Nginx or Caddy a visitor could send any.
const TRUST_CF = /^cloudflare$/i.test(process.env.TRUST_PROXY || "");
const COOKIE = "rb_session";
const PHOTO_DIR = path.join(DATA_DIR, "photos");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP || "14", 10));
const BACKUP_HOUR = Math.min(23, Math.max(0, parseInt(process.env.BACKUP_HOUR || "3", 10)));
// a hosted, paid Range Book (HOSTED=true, 2.54): sign-up, email, Stripe billing. Off for everyone who runs their own.
const HCFG = HOSTED_KIT.config();
const HOSTED = HCFG.hosted;
// emailed links (reset a password, confirm an address) must point at our own address, never at whatever Host a request claims
if (HOSTED && !HCFG.publicUrl) { console.error("Hosted mode needs PUBLIC_URL (like https://app.rangebook.org) so emailed links point at the right site. Set it and start again."); process.exit(1); }
const NO_HOSTED_SHARING = "Sharing with other people isn't available on hosted Range Book yet.";

fs.mkdirSync(PHOTO_DIR, { recursive: true });

/* When started as root (the Docker default), hand the data folder to PUID/PGID
   (Unraid's nobody:users = 99:100 by default) and drop root before doing anything else. */
if (typeof process.getuid === "function" && process.getuid() === 0 && !/^(0|false|no)$/i.test(process.env.DROP_ROOT || "")) {
  const uid = parseInt(process.env.PUID || "99", 10), gid = parseInt(process.env.PGID || "100", 10);
  const walk = (p) => { try { fs.lchownSync(p, uid, gid); } catch {} try { if (fs.lstatSync(p).isDirectory()) for (const f of fs.readdirSync(p)) walk(path.join(p, f)); } catch {} };
  walk(DATA_DIR);
  process.setgroups([gid]); process.setgid(gid); process.setuid(uid); // drop root's extra groups too
  console.log(`Running as uid ${uid}, gid ${gid}.`);
}

/* ---------------- database ---------------- */
const db = new DatabaseSync(path.join(DATA_DIR, "rangebook.db"));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL DEFAULT '',
  pass TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 1,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login INTEGER
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deletes_done(
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signed_out(
  token_hash TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS loads(
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS load_shares(
  load_id TEXT NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(load_id, user_id)
);
CREATE TABLE IF NOT EXISTS photos(
  id TEXT PRIMARY KEY,
  load_id TEXT NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  caption TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  w INTEGER, h INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trip_photos(
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  caption TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  w INTEGER, h INTEGER,
  measure TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_ammo(
  id TEXT PRIMARY KEY,
  owner_id INTEGER,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS box_photos(
  id TEXT PRIMARY KEY,
  cat_item TEXT,
  ammo_id TEXT,
  owner_id INTEGER,
  file TEXT NOT NULL,
  w INTEGER, h INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gun_photos(
  id TEXT PRIMARY KEY,
  rifle_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file TEXT NOT NULL,
  w INTEGER, h INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_keys(
  owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_docs(
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  meta TEXT NOT NULL,
  file TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gear_files(
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  file TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_docs(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, key)
);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS loads_owner ON loads(owner_id);
CREATE INDEX IF NOT EXISTS photos_load ON photos(load_id);
CREATE INDEX IF NOT EXISTS trip_photos_trip ON trip_photos(owner_id, trip_id);
CREATE INDEX IF NOT EXISTS shares_user ON load_shares(user_id);
CREATE INDEX IF NOT EXISTS gun_photos_owner ON gun_photos(owner_id, rifle_id);
CREATE TABLE IF NOT EXISTS item_shares(
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  everyone INTEGER NOT NULL DEFAULT 0,
  users TEXT NOT NULL DEFAULT '[]',
  opts TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id, kind, item_id)
);
`);
const q = (sql) => db.prepare(sql);
if (!q("PRAGMA table_info(photos)").all().some((c) => c.name === "measure")) db.exec("ALTER TABLE photos ADD COLUMN measure TEXT");
// which ladder test (inside the load's data) a target photo was shot with
if (!q("PRAGMA table_info(photos)").all().some((c) => c.name === "ladder_id")) db.exec("ALTER TABLE photos ADD COLUMN ladder_id TEXT");
if (!q("PRAGMA table_info(users)").all().some((c) => c.name === "accepted_terms")) db.exec("ALTER TABLE users ADD COLUMN accepted_terms INTEGER");
// storage limit for one person (2.43.16): NULL = the server's limit, -1 = no limit, a number = that many MB
if (!q("PRAGMA table_info(users)").all().some((c) => c.name === "quota_mb")) db.exec("ALTER TABLE users ADD COLUMN quota_mb INTEGER");
// a nickname each person can choose (2.51): what everyone else here sees on things they share; blank uses their name
if (!q("PRAGMA table_info(users)").all().some((c) => c.name === "nickname")) db.exec("ALTER TABLE users ADD COLUMN nickname TEXT");
// when they last downloaded their own backup (2.56.34), for the line at the top of Account
if (!q("PRAGMA table_info(users)").all().some((c) => c.name === "backup_at")) db.exec("ALTER TABLE users ADD COLUMN backup_at INTEGER");
/* each sign-in's device and when it was last used (2.56.11), for Account › Signed-in devices. signed_out holds the ones signed
   out from another device, until their cookie would have run out: the page there clears its offline copy when it hears so. */
{ const have = new Set(q("PRAGMA table_info(sessions)").all().map((c) => c.name));
  for (const [c, t] of [["device", "TEXT"], ["seen", "INTEGER"]]) if (!have.has(c)) db.exec(`ALTER TABLE sessions ADD COLUMN ${c} ${t}`); }
/* email and billing (2.54): an email address for sign-in and password resets (any Range Book can store one; a hosted one
   needs it), and on a hosted Range Book the free trial and the Stripe subscription. Self-hosted accounts leave them empty. */
{
  const have = new Set(q("PRAGMA table_info(users)").all().map((c) => c.name));
  for (const [c, t] of [["email", "TEXT"], ["email_verified", "INTEGER NOT NULL DEFAULT 0"], ["tos_at", "INTEGER"], ["trial_ends", "INTEGER"],
    ["sub_status", "TEXT"], ["plan", "TEXT"], ["paid_until", "INTEGER"], ["cancel_at", "INTEGER"], ["stripe_customer", "TEXT"], ["stripe_sub", "TEXT"],
    ["sub_event_at", "INTEGER"], ["lapsed_at", "INTEGER"], ["trial_warned", "INTEGER"], ["lapse_warned", "INTEGER"],
    // 1 from sign-up until the email is first confirmed: a sign-up nobody confirms is deleted after 7 days
    ["unconfirmed_signup", "INTEGER"],
    // 1 = a free account the admin gave someone: never asked to pay, needs no email, never lapses (no admin powers)
    ["free_account", "INTEGER"]])
    if (!have.has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email COLLATE NOCASE) WHERE email IS NOT NULL;
    CREATE INDEX IF NOT EXISTS users_stripe ON users(stripe_customer);
    CREATE TABLE IF NOT EXISTS email_tokens(
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      expires INTEGER NOT NULL
    );`);
  // the address each link was sent to (2.56.3): it only works while that's still the account's address
  if (!q("PRAGMA table_info(email_tokens)").all().some((c) => c.name === "email")) db.exec("ALTER TABLE email_tokens ADD COLUMN email TEXT");
}
const ladderIdOf = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : null);
const parseMeasure = (t) => { try { return t ? JSON.parse(t) : null; } catch { return null; } };
// sharing ammo with everyone (box photos of catalog ammo, loads people share, and their photos) is on unless the
// admin turns it off (Admin › Community sharing, 2.42.5), e.g. on a big public server
const shareBoxPhotos = () => getSetting("shareAmmo", true) !== false;
/* The super admin (2.42.7): the first admin account, or whoever it's been handed to. Other admins can't delete, turn off,
   demote, rename, export or reset the password of this account, and only it can hand the role on, download the whole
   site or restore it. Stored as the setting "superAdmin" (a user id); if that's missing or no longer an active admin
   (an older Range Book, a restore), it goes to the oldest active admin. */
function superId() {
  const v = getSetting("superAdmin", null);
  if (v != null && q("SELECT 1 AS ok FROM users WHERE id=? AND is_admin=1 AND disabled=0").get(v)) return v;
  const r = q("SELECT id FROM users WHERE is_admin=1 AND disabled=0 ORDER BY created_at, id LIMIT 1").get();
  if (r) { setSetting("superAdmin", r.id); return r.id; }
  return null;
}
const isSuper = (u) => !!u && u.id === superId();
const getSetting = (k, d) => { const r = q("SELECT value FROM settings WHERE key=?").get(k); return r ? JSON.parse(r.value) : d; };
const setSetting = (k, v) => q("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));
const now = () => Date.now();
/* ---- storage per person (2.43.16): everything someone has saved on the server (photos, documents, files, and their loads,
   profiles and other data) counts toward a limit the admin sets for everyone (setting quotaMB; 0 = none), which can be
   changed for one person on the Admin page. Only uploads are refused when it's full; typing and saving data never is. ---- */
const MB = 1024 * 1024;
/* Each photo file's size is looked up once and remembered (2.54): file names are never reused, so the Admin page's list
   of everyone's storage doesn't have to check every file on disk each time it opens. */
const SIZE_CACHE = new Map();
function userUsage(uid) {
  let b = 0;
  const st = (f) => { const n = path.basename(f); let v = SIZE_CACHE.get(n); if (v === undefined) { try { v = fs.statSync(path.join(PHOTO_DIR, n)).size; SIZE_CACHE.set(n, v); } catch { v = 0; } } return v; };
  for (const t of ["photos", "trip_photos", "box_photos", "gun_photos"]) for (const r of q(`SELECT file FROM ${t} WHERE owner_id=?`).all(uid)) b += st(r.file);
  for (const t of ["vault_docs", "gear_files"]) b += q(`SELECT COALESCE(SUM(size),0) AS s FROM ${t} WHERE owner_id=?`).get(uid).s || 0;
  b += q("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))),0) AS s FROM loads WHERE owner_id=?").get(uid).s || 0;
  b += q("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))),0) AS s FROM user_docs WHERE user_id=?").get(uid).s || 0;
  b += q("SELECT COALESCE(SUM(LENGTH(data)),0) AS s FROM shared_ammo WHERE owner_id=?").get(uid).s || 0;
  return b + TRASH.bytes(uid); // deleted things still take room until they're removed for good
}
// everyone's storage at once, for the Admin page's list (2.54): one pass over each table instead of six lookups per person
function allUsage() {
  const out = new Map(), add = (uid, b) => { if (uid != null) out.set(uid, (out.get(uid) || 0) + (Number(b) || 0)); };
  const st = (f) => { const n = path.basename(f); let v = SIZE_CACHE.get(n); if (v === undefined) { try { v = fs.statSync(path.join(PHOTO_DIR, n)).size; SIZE_CACHE.set(n, v); } catch { v = 0; } } return v; };
  for (const t of ["photos", "trip_photos", "box_photos", "gun_photos"]) for (const r of q(`SELECT owner_id, file FROM ${t}`).all()) add(r.owner_id, st(r.file));
  for (const t of ["vault_docs", "gear_files"]) for (const r of q(`SELECT owner_id, SUM(size) AS s FROM ${t} GROUP BY owner_id`).all()) add(r.owner_id, r.s);
  for (const r of q("SELECT owner_id, SUM(LENGTH(CAST(data AS BLOB))) AS s FROM loads GROUP BY owner_id").all()) add(r.owner_id, r.s);
  for (const r of q("SELECT user_id, SUM(LENGTH(CAST(data AS BLOB))) AS s FROM user_docs GROUP BY user_id").all()) add(r.user_id, r.s);
  for (const r of TRASH.allBytes()) add(r.owner_id, r.s);
  return out;
}
const serverQuotaMB = () => Math.max(0, Math.round(Number(getSetting("quotaMB", 0)) || 0));
// bytes this person may keep, or null for no limit
function userLimit(uid) {
  const r = q("SELECT quota_mb FROM users WHERE id=?").get(uid);
  const o = r ? r.quota_mb : null;
  if (o === -1) return null;
  if (o > 0) return o * MB;
  const g = serverQuotaMB();
  return g > 0 ? g * MB : null;
}
const fmtMB = (b) => (b >= 1024 * MB ? (b / 1024 / MB).toFixed(1).replace(/\.0$/, "") + " GB" : (b / MB).toFixed(b < 10 * MB ? 1 : 0) + " MB");
/* On a hosted Range Book, keep some of the disk free whatever each person's limit adds up to: a full disk stops saving for
   everyone (2.56.3). */
function diskRoom(add) {
  if (!HOSTED) return;
  let free; try { const s = fs.statfsSync(DATA_DIR); free = s.bavail * s.bsize; } catch { return; }
  if (free - add < 200 * MB) { console.error(`The disk is nearly full (${fmtMB(free)} left): an upload was refused.`); throw new HttpError(507, "Range Book's server is nearly full, so that can't be added right now. Your data is safe. Please try again later."); }
}
// words are never refused for going over a limit, but on a hosted Range Book not without end: 200 MB past it, saving stops (2.56.3)
const TEXT_IN = new Map();
function textRoom(req, user) {
  if (!HOSTED || user.is_admin) return;
  const n = (TEXT_IN.get(user.id) || 0) + (Number(req.headers["content-length"]) || 0);
  if (n < 20 * MB) { TEXT_IN.set(user.id, n); return; } // adding it all up reads everything: every 20 MB is enough
  TEXT_IN.set(user.id, 20 * MB); diskRoom(0);
  const lim = userLimit(user.id);
  if (lim != null && userUsage(user.id) > lim + 200 * MB) throw new HttpError(413, `You're well past your ${fmtMB(lim)} on this Range Book, so nothing more can be saved. Delete photos or files you don't need, then remove them for good in Account › Undelete.`);
  TEXT_IN.set(user.id, 0);
}
/* A file to import. On a hosted Range Book each person sends one at a time, 20 in 15 minutes, and what's being received for
   everybody together stays within what the server's memory can hold (2.56.3). */
const UPLOADS = new Map();
async function bigUpload(req, user, max) {
  if (!HOSTED) return readBody(req, max);
  const k = "im:" + user.id, len = Number(req.headers["content-length"]);
  if (!(len >= 0)) throw new HttpError(411, "That upload didn't say how big it is.");
  if (len > max) throw new HttpError(413, "That upload is too large.");
  if (throttled(k, 20)) throw new HttpError(429, "That's a lot of imports. Wait 15 minutes and try again.");
  let busy = 0; for (const n of UPLOADS.values()) busy += n;
  if (UPLOADS.has(user.id) || (UPLOADS.size && busy + len > 250 * MB)) throw new HttpError(503, UPLOADS.has(user.id) ? "Your last import is still going. Wait for it to finish." : "Range Book is busy with other imports. Try again in a minute.");
  noteFail(k); UPLOADS.set(user.id, len);
  try { return await readBody(req, max); } finally { UPLOADS.delete(user.id); }
}
// refuse an upload that would go over this person's limit
function needRoom(user, add, used = null) {
  if (!user || !user.id) return;
  diskRoom(add);
  const lim = userLimit(user.id);
  if (lim == null) return;
  if (used == null) used = userUsage(user.id);
  if (used + add > lim) {
    const t = TRASH.bytes(user.id);
    throw new HttpError(413, `There's no room for that. You've used ${fmtMB(used)} of your ${fmtMB(lim)} on this Range Book. ` + (t >= 0.05 * MB ? `${fmtMB(t)} of that is things you deleted: remove them for good in Account › Undelete, or ask the admin for more room.` : "Delete photos or files you don't need (then remove them for good in Account › Undelete), or ask the admin for more room."));
  }
}
// Live target remote sessions (in memory): id -> { uid, device, frame, state, cmds, waiters, ... }
const REMOTE = new Map();
function remoteEnd(id) { const r = REMOTE.get(id); if (!r) return; REMOTE.delete(id); for (const w of r.waiters) w(); r.waiters.clear(); }
setInterval(() => { const t = Date.now(); for (const r of REMOTE.values()) if (t - r.last > 900000) remoteEnd(r.id); }, 30000).unref();

/* ---------------- passwords ---------------- */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
function verifyPassword(pw, stored) {
  try {
    const [alg, N, r, p, salt, key] = String(stored).split("$");
    if (alg !== "scrypt") return false;
    const want = Buffer.from(key, "base64");
    const got = crypto.scryptSync(pw, Buffer.from(salt, "base64"), want.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}
/* Checking a password at sign-in on a background thread (2.54): scrypt is deliberately slow, and done on the main thread
   a burst of sign-ins held up everyone else's requests. Same result as verifyPassword. */
function verifyPasswordAsync(pw, stored) {
  return new Promise((resolve) => {
    try {
      const [alg, N, r, p, salt, key] = String(stored).split("$");
      if (alg !== "scrypt") return resolve(false);
      const want = Buffer.from(key, "base64");
      crypto.scrypt(pw, Buffer.from(salt, "base64"), want.length, { N: +N, r: +r, p: +p, maxmem: 256 * 1024 * 1024 }, (err, got) => {
        if (err) return resolve(false);
        try { resolve(crypto.timingSafeEqual(want, got)); } catch { resolve(false); }
      });
    } catch { resolve(false); }
  });
}
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString("hex"));
function passwordProblem(pw) {
  if (typeof pw !== "string" || pw.length < 8) return "Passwords need at least 8 characters.";
  if (pw.length > 200) return "That password is too long.";
  return null;
}
function tempPassword() {
  const words = "able acorn amber anvil arrow aspen badge birch blaze brass cedar cliff comet copper crane delta eagle ember falcon fern flint forge grove hawk hazel iron jasper kestrel lake maple meadow mesa oak onyx otter pine quail raven ridge river sage scout slate spruce stone summit thistle timber trail valley willow".split(" ");
  const pick = () => words[crypto.randomInt(words.length)];
  return `${pick()}-${pick()}-${crypto.randomInt(100, 1000)}`;
}

/* ---------------- first run ---------------- */
const needsSetup = () => q("SELECT COUNT(*) AS n FROM users").get().n === 0;
function firstRun() {
  if (!needsSetup()) return;
  // No ADMIN_PASSWORD: leave it to the setup page, where the first person to open Range Book creates the admin account.
  if (!ADMIN_PASSWORD) {
    console.log("======================================================");
    console.log(" Range Book: no accounts yet. Open it in your browser to");
    console.log(" create the admin account (do this right away).");
    console.log("======================================================");
    return;
  }
  const pw = ADMIN_PASSWORD;
  const info = q("INSERT INTO users(username,display_name,pass,is_admin,must_change,created_at) VALUES(?,?,?,?,?,?)")
    .run(ADMIN_USERNAME, ADMIN_USERNAME, hashPassword(pw), 1, ADMIN_PASSWORD ? 0 : 1, now());
  const adminId = Number(info.lastInsertRowid);
  setSetting("superAdmin", adminId);
  console.log("======================================================");
  console.log(` Range Book: created admin account "${ADMIN_USERNAME}"`);
  if (!ADMIN_PASSWORD) console.log(` Temporary password: ${pw}   (you'll be asked to change it)`);
  else console.log(" Password: the ADMIN_PASSWORD you set");
  console.log("======================================================");
  maybeImportSeed(adminId, ADMIN_USERNAME);
}
function maybeImportSeed(uid, uname) {
  if (fs.existsSync(SEED_FILE) && !/^(0|false|no)$/i.test(process.env.IMPORT_SEED || "")) {
    try { importSeed(uid, JSON.parse(fs.readFileSync(SEED_FILE, "utf8")), uname); }
    catch (e) { console.error("Seed import failed:", e.message); }
  }
}
function importSeed(uid, seed, uname) {
  const t = now();
  let nl = 0, np = 0;
  db.exec("BEGIN");
  try {
    /* the sample load keeps its own id for the first account; every later account gets its own copy with a new id
       (2.54: before, a new account took over the earlier account's sample load, and its photos were deleted with it) */
    const ids = {};
    for (const L of seed.loads || []) {
      const lid = q("SELECT 1 AS x FROM loads WHERE id=?").get(L.id) ? `${L.id}-${crypto.randomBytes(6).toString("hex")}` : L.id;
      ids[L.id] = lid;
      const data = L.data && typeof L.data === "object" && L.data.id === L.id ? { ...L.data, id: lid } : L.data;
      q("INSERT INTO loads(id,owner_id,data,created_at,updated_at) VALUES(?,?,?,?,?)").run(lid, uid, JSON.stringify(data), t, t); nl++;
    }
    if (seed.brass) q("INSERT OR REPLACE INTO user_docs(user_id,key,data,updated_at) VALUES(?,?,?,?)").run(uid, "brass", JSON.stringify(seed.brass), t);
    for (const p of seed.photos || []) {
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(p.data || "");
      if (!m) continue;
      const id = crypto.randomUUID(), file = `${id}.${m[1] === "jpeg" ? "jpg" : m[1]}`;
      fs.writeFileSync(path.join(PHOTO_DIR, file), Buffer.from(m[2], "base64"));
      q("INSERT INTO photos(id,load_id,owner_id,caption,file,w,h,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, ids[p.loadId] || p.loadId, uid, p.caption || "", file, p.w || null, p.h || null, p.createdAt || t); np++;
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(` Imported ${nl} loads and ${np} photos into ${uname || ADMIN_USERNAME}'s account.`);
}

/* ---------------- sessions ---------------- */
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
function parseCookies(req) {
  const out = {};
  // one badly made cookie (a stray % from some other page on this address) is skipped instead of breaking every request
  (req.headers.cookie || "").split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) { const v = p.slice(i + 1).trim(); try { out[p.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[p.slice(0, i).trim()] = v; } } });
  return out;
}
// Did this request reach us over https? Direct TLS, or (with TRUST_PROXY) the Cloudflare tunnel, which says so in its headers.
// A plain http visit on the home network (http://<server IP>:9090) is not.
function viaHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  if (!TRUST_PROXY) return false;
  if (/^https$/i.test(String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim())) return true;
  return /"scheme"\s*:\s*"https"/i.test(String(req.headers["cf-visitor"] || ""));
}
// With COOKIE_SECURE on, the sign-in cookie is https-only on the Cloudflare address, and a normal cookie on the local
// http address (a browser throws away an https-only cookie it gets over http, so local sign-in would never stick).
function cookieHeader(req, value, maxAgeSec) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${COOKIE_SECURE && viaHttps(req) ? "; Secure" : ""}`;
}
// what to call a device, from what its browser says it is. An iPad's Safari says it's a Mac, so the page says so itself (X-RB-Pad).
function deviceName(req, was) {
  const ua = String(req.headers["user-agent"] || "").slice(0, 400);
  const br = /\bEdg(e|A|iOS)?\//.test(ua) ? "Edge" : /\bOPR\/|\bOPiOS\//.test(ua) ? "Opera" : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /\bFirefox\/|\bFxiOS\//.test(ua) ? "Firefox" :
    /\bCriOS\/|\bChrome\/|\bHeadlessChrome\//.test(ua) ? "Chrome" : /\bVersion\/[\d.]+.*Safari\//.test(ua) ? "Safari" : "";
  const name = (os) => os + (br ? " · " + br : "");
  if (/iPhone|iPod/.test(ua)) return name("iPhone");
  if (/iPad/.test(ua)) return name("iPad");
  if (/Macintosh/.test(ua)) return name(req.headers["x-rb-pad"] || was === name("iPad") ? "iPad" : "Mac");
  if (/Android/.test(ua)) return name(/Mobile/.test(ua) ? "Android phone" : "Android tablet");
  return name(/CrOS/.test(ua) ? "Chromebook" : /Windows/.test(ua) ? "Windows computer" : /Linux|X11/.test(ua) ? "Linux computer" : "Unknown device");
}
function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const ms = SESSION_DAYS * 86400000;
  const old = parseCookies(req)[COOKIE]; // signing in again here takes the place of this browser's last sign-in, so it isn't listed twice
  if (old) q("DELETE FROM sessions WHERE token_hash=?").run(sha(old));
  q("INSERT INTO sessions(token_hash,user_id,created_at,expires,device,seen) VALUES(?,?,?,?,?,?)").run(sha(token), userId, now(), now() + ms, deviceName(req), now());
  res.setHeader("Set-Cookie", cookieHeader(req, token, Math.floor(ms / 1000)));
}
/* Signed out from another device (2.56.11), all of an account's sign-ins or just the ones in "only", but never "keep": each is
   remembered, so a lost phone clears what it has saved the next time it reaches the server. */
function signOutDevices(userId, keep, only) {
  let n = 0;
  for (const s of q("SELECT token_hash, expires FROM sessions WHERE user_id=?").all(userId)) {
    if (s.token_hash === keep || (only && sessionId(s.token_hash) !== only)) continue;
    q("INSERT OR REPLACE INTO signed_out(token_hash,expires) VALUES(?,?)").run(s.token_hash, s.expires);
    q("DELETE FROM sessions WHERE token_hash=?").run(s.token_hash); n++;
  }
  return n;
}
const sessionId = (tokenHash) => sha("device:" + tokenHash).slice(0, 24); // what the page calls a sign-in: no use for signing in
function wasSignedOut(req) { const t = parseCookies(req)[COOKIE]; return !!(t && q("SELECT 1 AS x FROM signed_out WHERE token_hash=? AND expires>?").get(sha(t), now())); }
function deviceList(user) {
  return q("SELECT token_hash, created_at, device, seen FROM sessions WHERE user_id=? AND expires>? ORDER BY COALESCE(seen, created_at) DESC").all(user.id, now())
    .map((s) => ({ id: sessionId(s.token_hash), current: s.token_hash === user.token_hash, device: s.device || "", signedIn: s.created_at, seen: s.seen || null }))
    .sort((a, b) => b.current - a.current);
}
// the page says who it's signed in as (X-RB-User); older pages don't
const otherPerson = (req, user) => { const w = req.headers["x-rb-user"]; return !!(user && w && String(w) !== String(user.id)); };
function getUser(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const h = sha(token);
  const row = q(`SELECT s.expires, s.device AS sess_device, s.seen AS sess_seen, u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(h);
  if (!row) return null;
  if (row.expires < now() || row.disabled) { q("DELETE FROM sessions WHERE token_hash=?").run(h); return null; }
  // slide the expiry forward when more than a day has passed
  const ms = SESSION_DAYS * 86400000;
  if (row.expires - now() < ms - 86400000) {
    q("UPDATE sessions SET expires=? WHERE token_hash=?").run(now() + ms, h);
    res.setHeader("Set-Cookie", cookieHeader(req, token, Math.floor(ms / 1000)));
  }
  // which device this is, and that it's in use (written at most once an hour)
  const dn = deviceName(req, row.sess_device);
  if (dn !== row.sess_device || now() - (row.sess_seen || 0) > 3600000) q("UPDATE sessions SET device=?, seen=? WHERE token_hash=?").run(dn, now(), h);
  row.token_hash = h;
  return row;
}
setInterval(() => { try { q("DELETE FROM sessions WHERE expires<?").run(now()); q("DELETE FROM signed_out WHERE expires<?").run(now()); q("DELETE FROM deletes_done WHERE at<?").run(now() - 180 * 86400000); } catch {} }, 3600000).unref();
// failed sign-ins older than the 15-minute window are dropped every 10 minutes, so the map can't grow without end
setInterval(() => { const t = now(); for (const [k, f] of fails) if (t - f.first > 15 * 60000) fails.delete(k); }, 600000).unref();

/* ---------------- login throttling ---------------- */
const fails = new Map();
const ON_FLY = !!process.env.FLY_APP_NAME; // Fly sets this on every machine
function clientIp(req) {
  // on Fly there's no Cloudflare in front, so a CF-Connecting-IP header came from the visitor and could say anything;
  // Fly-Client-IP is set by Fly's own proxy, which replaces any copy the visitor sent
  if (TRUST_PROXY && ON_FLY && req.headers["fly-client-ip"]) return String(req.headers["fly-client-ip"]).trim();
  if (TRUST_CF && !ON_FLY && req.headers["cf-connecting-ip"]) return String(req.headers["cf-connecting-ip"]).trim(); // Cloudflare tunnel or proxy
  // the last address is the one your own proxy added (Nginx, Caddy and Traefik append; anything before it came from the client)
  if (TRUST_PROXY && req.headers["x-forwarded-for"]) { const xs = String(req.headers["x-forwarded-for"]).split(","); return xs[xs.length - 1].trim(); }
  return req.socket.remoteAddress || "?";
}
// (2.55.56) an admin whose own visit came through Cloudflare on a server set to TRUST_PROXY=true is told to set it to
// cloudflare. Only the admin's own visit counts, so a stranger sending made-up Cloudflare headers can't trigger it.
let proxyHintLogged = false;
function proxyHint(req, user) {
  if (!user || !user.is_admin || !TRUST_PROXY || TRUST_CF || ON_FLY || HOSTED) return false;
  if (!req.headers["cf-ray"] || !req.headers["cf-connecting-ip"]) return false;
  if (!proxyHintLogged) { proxyHintLogged = true; console.log(" Range Book: this server is reached through Cloudflare. Change TRUST_PROXY from true to cloudflare in your Docker or Unraid settings and restart, so sign-in limits see each visitor's real address."); }
  return true;
}
/* The address a limit counts by (2.56.11). A home or phone on IPv6 has a whole block of addresses (a /64) and can use a new
   one for every try, so the block counts as one. An IPv4 address written the IPv6 way is that IPv4 address. */
function ipBlock(ip, bits = 64) {
  const s = String(ip).split("%")[0];
  if (!net.isIPv6(s)) return ip;
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s), hex = v4 ? v4[1] + ((+v4[2] << 8) | +v4[3]).toString(16) + ":" + ((+v4[4] << 8) | +v4[5]).toString(16) : s;
  const [a, b] = hex.split("::"), A = a ? a.split(":") : [], B = b ? b.split(":") : [];
  const g = (b === undefined ? A : [...A, ...Array(8 - A.length - B.length).fill("0"), ...B]).map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => !x) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  return g.slice(0, bits / 16).map((x) => x.toString(16)).join(":") + "::/" + bits;
}
function throttled(key, max = 10) {
  const f = fails.get(key);
  if (!f) return false;
  if (now() - f.first > 15 * 60000) { fails.delete(key); return false; }
  return f.n >= max;
}
function noteFail(key) {
  const f = fails.get(key);
  if (!f || now() - f.first > 15 * 60000) fails.set(key, { n: 1, first: now() }); else f.n++;
}

// a signed-in person's password again, before a change to the account: 10 wrong ones and it waits, as at sign-in
function checkPassword(user, pw, msg) {
  const k = "pw:" + user.id;
  if (throttled(k)) throw new HttpError(429, "Too many wrong passwords. Wait 15 minutes and try again.");
  if (!verifyPassword(String(pw || ""), user.pass)) { noteFail(k); throw new HttpError(400, msg); }
  fails.delete(k);
}

/* ---------------- http helpers ---------------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function send(res, status, body, headers = {}) {
  let data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  /* account data (2.56.0): sent compressed, about a tenth of the size, and with a tag for exactly this answer. A device that still
     has it sends the tag back, and gets "nothing changed" (304) in place of all of it: a weak signal is slow at this, not the server. */
  const req = res.req;
  const zip = data !== body && data.length > 1400 && req && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
  if (status === 200 && req && req.method === "GET" && data !== body && data.length > 200) {
    const tag = crypto.createHash("sha1").update(data).digest("base64url").slice(0, 22), had = String(req.headers["if-none-match"] || "");
    headers = { ETag: `W/"${tag}"`, Vary: "Accept-Encoding", ...headers };
    if (had.includes(`"${tag}"`)) { res.writeHead(304, { "Cache-Control": "no-store", ...headers }); return res.end(); }
    if (zip) { data = zlib.gzipSync(data, { level: 5 }); headers["Content-Encoding"] = "gzip"; }
  } else if (status === 200 && zip && (req.method === "PUT" || req.method === "PATCH")) { // a save's answer can have the whole merged document in it (2.56.29)
    data = zlib.gzipSync(data, { level: 5 }); headers = { Vary: "Accept-Encoding", ...headers, "Content-Encoding": "gzip" }; }
  res.writeHead(status, { "Content-Type": typeof body === "object" && !Buffer.isBuffer(body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(data);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [], big = () => new HttpError(413, "That upload is too large.");
    /* too big: let the rest arrive (thrown away, not kept) so the answer gets through. Cutting the line looked like no signal
       to the app, which kept sending the same thing and held up everything behind it (2.55.81). Far too big is still cut off. */
    req.on("data", (c) => { size += c.length; if (size <= limit) chunks.push(c); else { chunks.length = 0; if (size > limit * 4) { reject(big()); req.destroy(); } } });
    req.on("end", () => (size > limit ? reject(big()) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}
async function readJson(req, limit = 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  let v = null; try { v = JSON.parse(buf.toString("utf8")); } catch {}
  if (v === null || typeof v !== "object") throw new HttpError(400, "The request wasn't valid JSON.");
  return v;
}
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/* A new photo's id. The app makes one up for each photo it sends (pid), so a photo sent again because the first answer never
   arrived is the same photo, not a second one: have() is the one already here, as the app expects it back (2.55.81). */
const PID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function photoId(user, want) {
  if (typeof want !== "string" || !PID_RE.test(want)) return { pid: crypto.randomUUID(), have: null };
  for (const t of ["photos", "trip_photos", "gun_photos", "box_photos"]) {
    const r = q(`SELECT * FROM ${t} WHERE id=?`).get(want);
    if (!r) continue;
    if (r.owner_id !== user.id) return { pid: crypto.randomUUID(), have: null };
    return { pid: r.id, have: { photo: { id: r.id, caption: r.caption || "", w: r.w, h: r.h, measure: parseMeasure(r.measure), ladderId: r.ladder_id || null, rifle: r.rifle_id, item: r.cat_item, ammo: r.ammo_id,
      at: r.created_at, created: r.created_at, by: pubName(user), mine: true, url: `/api/photos/${r.id}` } } };
  }
  return { pid: want, have: null };
}
// the name other people see: the nickname if there is one, else the display name, else the username
const pubName = (r) => (r && ((r.nickname || "").trim() || r.display_name || r.username)) || "";
const cleanNick = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 30);
const publicUser = (u) => ({ id: u.id, username: u.username, name: u.display_name || u.username, nickname: (u.nickname || "").trim(), isAdmin: !!u.is_admin, isSuper: !!u.is_admin && isSuper(u), trashDays: TRASH.days(), mustChange: !!u.must_change, acceptedTerms: !!u.accepted_terms,
  email: u.email || "", backupAt: u.backup_at || null, ...(HOSTED ? { hosted: true, emailVerified: !!u.email_verified || !!u.is_admin || !!u.free_account, account: HOSTED_KIT.accountState(u, HCFG) } : {}) });

const SECURITY_HEADERS = {
  // the hosted server is only ever reached over https, so browsers can go straight there for a year (2.56.32). Not on people's
  // own servers: those are often plain http at home
  ...(HOSTED && /^https:/i.test(HCFG.publicUrl) ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    // the iPhone/iPad app plays an outside camera's video through Media Source; a blob: address for it needs this (2.47.55)
    "media-src 'self' blob:",
    // the offline helper (sw.js) runs under this policy too, and it fetches the spreadsheet reader and fonts to keep copies
    "connect-src 'self' https://api.open-meteo.com https://archive-api.open-meteo.com https://geocoding-api.open-meteo.com https://nominatim.openstreetmap.org https://cdnjs.cloudflare.com https://fonts.googleapis.com https://fonts.gstatic.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};

/* ---------------- data access ---------------- */
function canRead(user, loadId) {
  const L = q("SELECT owner_id FROM loads WHERE id=?").get(loadId);
  if (!L) return null;
  if (L.owner_id === user.id) return "owner";
  const s = q("SELECT 1 AS ok FROM load_shares WHERE load_id=? AND user_id=?").get(loadId, user.id);
  return s ? "shared" : null;
}
function deletePhotoFiles(rows) {
  for (const r of rows) { try { SIZE_CACHE.delete(path.basename(r.file)); fs.unlinkSync(path.join(PHOTO_DIR, path.basename(r.file))); } catch {} }
}
function getDocRow(uid, key) {
  const r = q("SELECT data, updated_at FROM user_docs WHERE user_id=? AND key=?").get(uid, key);
  return r ? { data: JSON.parse(r.data), at: r.updated_at } : null;
}
function getDoc(uid, key) {
  const r = q("SELECT data FROM user_docs WHERE user_id=? AND key=?").get(uid, key);
  return r ? JSON.parse(r.data) : null;
}
/* ---- Shooting profiles and range trips shared with other people (2.52, see shares.js) ---- */
const SHARE_KINDS = ["profile", "trip"];
const shareRow = (r) => { let users = [], opts = {}; try { users = JSON.parse(r.users) || []; } catch { /* none */ } try { opts = JSON.parse(r.opts) || {}; } catch { /* none */ }
  return { kind: r.kind, id: r.item_id, owner: r.owner_id, everyone: !!r.everyone, users: users.filter((x) => Number.isInteger(x)), opts }; };
const shareSees = (sh, uid) => sh.owner !== uid && (sh.everyone || sh.users.includes(uid));
// everything shared with this person, from accounts that are still turned on
function sharesFor(uid) {
  return q("SELECT s.* FROM item_shares s JOIN users u ON u.id=s.owner_id WHERE u.disabled=0 AND s.owner_id<>?").all(uid).map(shareRow).filter((sh) => shareSees(sh, uid));
}
function shareViews(uid) {
  const out = [], docsOf = new Map();
  const docs = (oid) => { if (!docsOf.has(oid)) docsOf.set(oid, { calc: getDoc(oid, "calc"), trips: getDoc(oid, "trips"), rifles: getDoc(oid, "rifles"), ammo: getDoc(oid, "ammo") }); return docsOf.get(oid); };
  const ownerOf = new Map();
  const who = (oid) => { if (!ownerOf.has(oid)) ownerOf.set(oid, pubName(q("SELECT username, display_name, nickname FROM users WHERE id=?").get(oid)) || "Someone"); return ownerOf.get(oid); };
  const list = sharesFor(uid), seen = new Set(list.map((sh) => sh.owner + ":" + sh.kind + ":" + sh.id));
  for (const sh of list.slice()) {
    if (sh.kind !== "trip" || !(sh.opts && sh.opts.profile)) continue;
    const d = docs(sh.owner), t = (d.trips && Array.isArray(d.trips.trips) ? d.trips.trips : []).find((x) => x.id === sh.id);
    const k = t && t.trajId ? sh.owner + ":profile:" + t.trajId : null;
    if (k && !seen.has(k)) { seen.add(k); list.push({ kind: "profile", id: t.trajId, owner: sh.owner, everyone: sh.everyone, users: sh.users, opts: {} }); }
  }
  for (const sh of list) {
    const d = docs(sh.owner);
    let view = null;
    if (sh.kind === "profile") {
      const L = (d.calc && Array.isArray(d.calc.loads) ? d.calc.loads : []).find((c) => c.id === sh.id);
      view = L ? shareKit.profileView(L, d) : null;
    } else if (sh.kind === "trip") {
      const t = (d.trips && Array.isArray(d.trips.trips) ? d.trips.trips : []).find((x) => x.id === sh.id);
      if (t) {
        const photos = q("SELECT id, caption, w, h, measure FROM trip_photos WHERE owner_id=? AND trip_id=? ORDER BY created_at").all(sh.owner, t.id)
          .filter((r) => { const m = parseMeasure(r.measure); return !(m && m.of); })
          .map((r) => ({ id: r.id, caption: r.caption || "", w: r.w, h: r.h, measure: parseMeasure(r.measure), url: `/api/photos/${r.id}` }));
        view = shareKit.tripView(t, d, sh.opts || {}, photos);
      }
    }
    if (view) out.push({ kind: sh.kind, id: sh.id, key: sh.owner + ":" + sh.kind + ":" + sh.id, by: who(sh.owner), view });
  }
  return out;
}
/* Saves from several devices are merged, keeping the newest edit to each piece (see merge.js).
   edit_times remembers when each piece of a document was last changed. */
db.exec(`CREATE TABLE IF NOT EXISTS edit_times(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  times TEXT NOT NULL,
  PRIMARY KEY(user_id, key)
)`);
const KEEP_TIMES = 90 * 24 * 3600 * 1000;
function getTimes(uid, key) {
  const r = q("SELECT times FROM edit_times WHERE user_id=? AND key=?").get(uid, key);
  try { return r ? JSON.parse(r.times) || {} : {}; } catch { return {}; }
}
function putTimes(uid, key, times) {
  const old = now() - KEEP_TIMES;
  for (const k of Object.keys(times)) if (!(Number(times[k]) > old)) delete times[k];
  q("INSERT INTO edit_times(user_id,key,times) VALUES(?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET times=excluded.times").run(uid, key, JSON.stringify(times));
}
/* a PATCH brings only what changed (2.56.29): the same as a PUT with the rest filled in from what the server has. null when that
   can't be done here; the answer is then 409 with whole: true, and the page sends all of it. */
const wholeBody = (body, theirs) => { const { parts, ...rest } = body, w = MERGE.fromParts(theirs, parts); return w && { ...rest, seen: undefined, data: w.mine, base: w.base, hm: String(parts.hm) }; };
const sendWhole = (res) => send(res, 409, { whole: true, error: "Range Book needs all of that to save it." });
// what to save for a PUT: this device's version merged with what the server has now
function mergeSave(uid, timesKey, body, theirs, theirsAt) {
  let mine = body.data ?? null; const at = now();
  if (MERGE.badIds(mine)) throw new HttpError(400, "That has an ID Range Book didn't make, so it wasn't saved.");
  // a page from before 2.56.1 doesn't know about the rounds kept from deleted records, and would leave them out: they stay
  const sent = mine;
  if (timesKey === "doc:rifles" && plainObj(mine) && plainObj(theirs) && Array.isArray(theirs.kept) && !("kept" in mine)) mine = { ...mine, kept: theirs.kept };
  const t0 = Number(body.t) > 0 ? Math.min(Number(body.t), at) : at; // when the change was made (a queued offline change sends its own time)
  const ct = body.times && typeof body.times === "object" ? body.times : null;
  if (ct && Object.keys(ct).length > 5000) throw new HttpError(400, "That save has too much edit history.");
  const ctAt = MERGE.timeIndex(ct), tMine = (p) => Math.min(ctAt(p, t0), at);
  const st = getTimes(uid, timesKey);
  let data = mine;
  if (body.base !== undefined && theirs != null && mine != null)
    { const stAt = MERGE.timeIndex(st); data = MERGE.merge3({ base: body.base, seen: body.seen, hasSeen: body.seen !== undefined, mine, theirs, tMine, tTheirs: (p) => stAt(p, theirsAt || 0) });
      if (timesKey === "doc:components") data = MERGE.fixStock(body.base, mine, theirs, data);
      if (timesKey === "doc:ammo") data = MERGE.fixMade(body.base, mine, theirs, data); }
  /* never let one save drop most of a list (2.43.26, widened 2.55.80): a device whose lists didn't load (or a stale copy)
     would otherwise delete everything the server compares against. The app says what somebody really deleted (gone: {list:
     [ids]}), or that a list is meant to lose a lot (clear: [list], like deleting a profile with all its range trips). When
     three or more entries, and over half the list, go missing without that, the server puts them back, says so (kept), and
     the app reloads. */
  const kept = [], clear = new Set(Array.isArray(body.clear) ? body.clear.map(String) : []), gone = plainObj(body.gone) ? body.gone : {};
  if (timesKey.startsWith("doc:") && plainObj(data) && plainObj(theirs)) for (const k of Object.keys(theirs)) {
    const tv = theirs[k], dv = data[k];
    if (clear.has(k) || !Array.isArray(tv) || tv.length < 3 || !MERGE.idList(tv) || !Array.isArray(dv) || !MERGE.idList(dv)) continue;
    const have = new Map(dv.map((x) => [String(x.id), x])), said = new Set(Array.isArray(gone[k]) ? gone[k].map(String) : []);
    const lost = new Set(tv.map((x) => String(x.id)).filter((id) => !have.has(id) && !said.has(id)));
    if (lost.size < 3 || lost.size * 2 <= tv.length) continue;
    const had = new Set(tv.map((x) => String(x.id)));
    data = { ...data, [k]: tv.filter((x) => have.has(String(x.id)) || lost.has(String(x.id))).map((x) => have.get(String(x.id)) || x).concat(dv.filter((x) => !had.has(String(x.id)))) };
    kept.push(k);
  }
  if (kept.length) console.warn(` Kept ${kept.join(", ")} in ${timesKey} for user ${uid}: a save would have dropped most of ${kept.length === 1 ? "it" : "them"}.`);
  const changed = MERGE.diffPaths(theirs, data);
  if (changed.length) { for (const p of changed) st[p] = tMine(p); putTimes(uid, timesKey, st); }
  return { data, merged: body.hm !== undefined ? MERGE.fingerprint(data) !== body.hm : !MERGE.eq(data, sent), kept };
}
const plainObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
function putDoc(uid, key, data) {
  q("INSERT INTO user_docs(user_id,key,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at")
    .run(uid, key, JSON.stringify(data), now());
}

/* ---------------- undelete (2.55.89, see trash.js) ---------------- */
const TRASH = trashKit({ db, q, MERGE, HttpError, getDoc, putDoc, getTimes, putTimes, getSetting, PHOTO_DIR, SIZE_CACHE });
const trashExpire = () => { try { TRASH.expire(); } catch (e) { console.error("Undelete:", e); } };
trashExpire(); setInterval(trashExpire, 3600000).unref();
// a spare copy being cleaned up (a note locked in the vault, a target moved or saved again), not something somebody deleted
const isSpare = async (req, url) => url.searchParams.get("purge") === "1" || (await readJson(req, 65536)).purge === true;

/* ---------------- export ---------------- */
function collectUser(uid) {
  const user = q("SELECT id, username, display_name FROM users WHERE id=?").get(uid);
  const loads = q("SELECT id, data FROM loads WHERE owner_id=?").all(uid).map((r) => ({
    id: r.id, data: JSON.parse(r.data),
    sharedWith: q("SELECT u.display_name, u.username FROM load_shares s JOIN users u ON u.id=s.user_id WHERE s.load_id=?").all(r.id).map((u) => u.display_name || u.username),
  }));
  const photos = q("SELECT id, load_id, ladder_id, caption, file, w, h, measure, created_at FROM photos WHERE owner_id=? ORDER BY created_at").all(uid).map((r) => ({ ...r, measure: parseMeasure(r.measure) }));
  const tripPhotos = q("SELECT id, trip_id, caption, file, w, h, measure, created_at FROM trip_photos WHERE owner_id=? ORDER BY created_at").all(uid).map((r) => ({ ...r, measure: parseMeasure(r.measure) }));
  return { user, loads, photos, tripPhotos, brass: getDoc(uid, "brass"), calc: getDoc(uid, "calc"), rifles: getDoc(uid, "rifles"), components: getDoc(uid, "components"), trips: getDoc(uid, "trips"), ammo: getDoc(uid, "ammo"), notes: getDoc(uid, "notes"), prefs: getDoc(uid, "prefs"), training: getDoc(uid, "training"), testing: getDoc(uid, "testing") };
}
/* serial numbers locked in the vault (2.43.20): the server only has them scrambled. An export asked for with the person's
   own unlocked serials (POST {serials: {id: serial}}) fills them in for that one file, and nothing is kept; otherwise they
   read "Locked in the vault". */
function applySerials(d, map) {
  const R = d.rifles || {}, m = map && typeof map === "object" ? map : {};
  for (const k of ["rows", "scopes", "parts", "cans", "inventory"]) for (const x of Array.isArray(R[k]) ? R[k] : [])
    if (x && x.serialEnc && !x.serial) x.serial = typeof m[x.id] === "string" && m[x.id] ? m[x.id].slice(0, 80) : "Locked in the vault";
}
function sendGunExport(res, uid, kind, serials) {
  const d = collectUser(uid);
  applySerials(d, serials);
  if (!d.user) throw new HttpError(404, "User not found.");
  d.gunPhotos = q("SELECT id, rifle_id, file, created_at FROM gun_photos WHERE owner_id=? ORDER BY created_at").all(uid);
  const safe = (d.user.username || "user").replace(/[^A-Za-z0-9._-]/g, "_");
  const n = new Date(), day = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
  const buf = kind === "xlsx" ? gunsXlsx(d) : gunsPdf(d, (file) => { try { return fs.readFileSync(path.join(PHOTO_DIR, path.basename(file))); } catch { return null; } });
  res.writeHead(200, {
    "Content-Type": kind === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf",
    "Content-Disposition": `attachment; filename="RangeBook-gear-${safe}-${day}.${kind}"`,
    "Content-Length": buf.length, "Cache-Control": "no-store", ...SECURITY_HEADERS,
  });
  res.end(buf);
}
let BK = null; // backups and imports (backup.js), set up once the database helpers exist
function backups() { return BK || (BK = backupKit({ q, db, PHOTO_DIR, getDoc, putDoc, now, APP_VERSION, crcOf, tarEntries, hosted: HOSTED })); }
async function sendExport(res, uid, kind, serials, own) {
  if (kind === "zip") {
    const u = q("SELECT username FROM users WHERE id=?").get(uid);
    if (!u) throw new HttpError(404, "User not found.");
    const files = await backups().backupFiles(uid), size = zipSize(files);
    if (size >= 4294967295 || files.length > 65000) throw new HttpError(413, "Your backup is over 4 GB, too big for one file. Ask the admin for a copy of the site backup.");
    const safe = (u.username || "user").replace(/[^A-Za-z0-9._-]/g, "_");
    const n = new Date(), day = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
    res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="RangeBook-backup-${safe}-${day}.zip"`, "Content-Length": size, "Cache-Control": "no-store", ...SECURITY_HEADERS });
    // sent as it's read, no faster than the other end takes it. If something goes wrong halfway the line is cut, so the download fails
    // instead of looking whole
    try { await pipeline(Readable.from(zipStream(files), { objectMode: true, highWaterMark: 2 }), res); if (own) q("UPDATE users SET backup_at=? WHERE id=?").run(now(), uid); }
    catch (e) { if (e && e.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error(`Backup of account ${uid}: ${e.message}`); res.destroy(); }
    return;
  }
  const d = collectUser(uid);
  if (!d.user) throw new HttpError(404, "User not found.");
  applySerials(d, serials);
  if (kind === "xlsx") d.dataRows = backups().dataSheetRows(uid);
  const safe = (d.user.username || "user").replace(/[^A-Za-z0-9._-]/g, "_");
  const n = new Date(), day = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
  const buf = kind === "xlsx" ? exportXlsx(d) : exportPdf(d, (file) => { try { return fs.readFileSync(path.join(PHOTO_DIR, path.basename(file))); } catch { return null; } });
  res.writeHead(200, {
    "Content-Type": kind === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf",
    "Content-Disposition": `attachment; filename="RangeBook-${safe}-${day}.${kind}"`,
    "Content-Length": buf.length, "Cache-Control": "no-store", ...SECURITY_HEADERS,
  });
  res.end(buf);
}

/* ---------------- routes ---------------- */
async function api(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  // Stripe's webhook (hosted only): signed by Stripe instead of coming from our page, so it comes before the CSRF check
  if (HOSTED && p === "/api/stripe/webhook" && method === "POST") return stripeWebhook(req, res);

  // CSRF: every state-changing call must come from our own page's fetch().
  if (method !== "GET" && method !== "HEAD" && req.headers["x-requested-with"] !== "rangebook")
    throw new HttpError(403, "Request blocked.");

  /* ---- public settings (for the sign-in page) ---- */
  if (p === "/api/public/config" && method === "GET") {
    const setup = needsSetup();
    return send(res, 200, { version: APP_VERSION, sourceUrl: SOURCE_URL, guestEnabled: !!getSetting("guestEnabled", false), setup, ...(setup ? { suggestedUser: process.env.ADMIN_USERNAME ? ADMIN_USERNAME : "" } : {}),
      ...(HOSTED ? { hosted: true, signup: true, reset: true, trialDays: HCFG.trialDays, prices: { month: HCFG.priceMonthLabel, year: HCFG.priceYearLabel } } : {}) });
  }
  /* ---- first-run setup: only while there are no accounts at all ---- */
  if (p === "/api/setup" && method === "POST") {
    const b = await readJson(req);
    if (!needsSetup()) throw new HttpError(409, "Range Book is already set up. Sign in instead.");
    const username = String(b.username || "").trim();
    if (!/^[A-Za-z0-9._@-]{2,40}$/.test(username)) throw new HttpError(400, "Usernames are 2–40 characters: letters, numbers, dot, dash, underscore or @.");
    const pw = String(b.password || "");
    const prob = passwordProblem(pw); if (prob) throw new HttpError(400, prob);
    const name = String(b.name || username).trim().slice(0, 80) || username;
    let uid;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!needsSetup()) throw new HttpError(409, "Range Book is already set up. Sign in instead.");
      uid = Number(q("INSERT INTO users(username,display_name,pass,is_admin,must_change,created_at) VALUES(?,?,?,1,0,?)").run(username, name, hashPassword(pw), now()).lastInsertRowid);
      setSetting("superAdmin", uid);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    console.log(` Range Book: admin account "${username}" created from the setup page.`);
    maybeImportSeed(uid, username);
    createSession(req, res, uid);
    return send(res, 200, { user: publicUser(q("SELECT * FROM users WHERE id=?").get(uid)) });
  }

  /* ---- auth ---- */
  if (p === "/api/login" && method === "POST") {
    const { username, password } = await readJson(req);
    const uname = String(username || "").trim().slice(0, 120); // usernames are at most 40 and emails 120; keeps the throttle key small
    const ip = ipBlock(clientIp(req)), key = ip + "|" + uname.toLowerCase(), ipKey = "li:" + ip;
    // some connections get 65,536 of those IPv6 blocks (a /48): 20 for one account from all of them together
    const wideKey = "lw:" + ipBlock(clientIp(req), 48) + "|" + uname.toLowerCase();
    // 10 wrong passwords for one account from one address, or 30 for any accounts from one address, and it waits 15 minutes
    if (throttled(key) || throttled(ipKey, 30) || throttled(wideKey, 20)) throw new HttpError(429, "Too many failed sign-ins. Wait 15 minutes and try again.");
    noteFail(key); noteFail(ipKey); noteFail(wideKey); // counted before the slow password check, so a burst of guesses can't all start before the first is counted (2.56.1)
    // a username, or (2.54) the account's email address
    const u = q("SELECT * FROM users WHERE username=?").get(uname) || (uname.includes("@") ? q("SELECT * FROM users WHERE email=? COLLATE NOCASE").get(uname) : null);
    const ok = await verifyPasswordAsync(String(password || ""), u ? u.pass : DUMMY_HASH);
    if (!u || !ok || u.disabled) { throw new HttpError(401, u && ok && u.disabled ? "This account is turned off. Ask the admin to turn it back on." : "Wrong username or password."); }
    fails.delete(key); fails.delete(wideKey); { const f = fails.get(ipKey); if (f && --f.n <= 0) fails.delete(ipKey); } // the right password: this one doesn't count
    q("UPDATE users SET last_login=? WHERE id=?").run(now(), u.id);
    createSession(req, res, u.id);
    return send(res, 200, { user: publicUser(u) });
  }
  if (p === "/api/logout" && method === "POST") {
    const token = parseCookies(req)[COOKIE];
    if (token && otherPerson(req, getUser(req, res))) return send(res, 200, { ok: true }); // signing out on a page left open doesn't sign the next person out
    if (token) q("DELETE FROM sessions WHERE token_hash=?").run(sha(token));
    return send(res, 200, { ok: true }, { "Set-Cookie": cookieHeader(req, "", 0) });
  }

  /* ---- hosted (2.54): sign up, confirm your email, forgot password. Not there on a self-hosted Range Book. ---- */
  if (HOSTED && p === "/api/signup" && method === "POST") {
    const ip = ipBlock(clientIp(req)), fk = "su:" + ip;
    if (throttled(fk)) throw new HttpError(429, "Too many new accounts from here. Try again in 15 minutes.");
    const b = await readJson(req);
    const email = cleanEmail(b.email);
    if (!email) throw new HttpError(400, "Enter your email address.");
    const pw = String(b.password || "");
    const prob = passwordProblem(pw); if (prob) throw new HttpError(400, prob);
    if (!b.agree) throw new HttpError(400, "Tick the box to agree to the Terms and Privacy policy.");
    const name = String(b.name || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80) || email.split("@")[0];
    noteFail(fk); // counts sign-ups from this address: 10 in 15 minutes and it waits
    if (q("SELECT 1 AS x FROM users WHERE email=? COLLATE NOCASE OR username=?").get(email, email)) throw new HttpError(409, "There's already an account with that email. Sign in, or use Forgot password.");
    const username = /^[A-Za-z0-9._@-]{2,40}$/.test(email) ? email : "user-" + crypto.randomBytes(5).toString("hex");
    const uid = Number(q(`INSERT INTO users(username,display_name,pass,is_admin,must_change,created_at,email,email_verified,tos_at,trial_ends,unconfirmed_signup)
      VALUES(?,?,?,0,0,?,?,0,?,?,1)`).run(username, name, hashPassword(pw), now(), email, now(), now() + HCFG.trialDays * HOSTED_KIT.DAY).lastInsertRowid);
    console.log(`Hosted sign-up: account ${uid} (${email}).`);
    maybeImportSeed(uid, username);
    // the account is made either way: if the email can't go out now, the next page says so and has Send it again
    const mailed = mailRoom(uid, email) && await sendVerifyEmail(req, { id: uid, email }).catch((e) => { console.error("Confirm email:", e.message); return false; });
    createSession(req, res, uid);
    return send(res, 200, { user: publicUser(q("SELECT * FROM users WHERE id=?").get(uid)), mailed: !!mailed });
  }
  if (HOSTED && p === "/api/verify" && method === "POST") {
    const u = useToken((await readJson(req)).token, "verify");
    if (!u) throw new HttpError(400, "That link has expired or was already used. Sign in and tap Send it again.");
    q("UPDATE users SET email_verified=1, unconfirmed_signup=NULL WHERE id=?").run(u.id);
    nameIsEmail(u);
    return send(res, 200, { ok: true });
  }
  if (HOSTED && p === "/api/forgot" && method === "POST") {
    const ip = ipBlock(clientIp(req)), fk = "fp:" + ip;
    if (throttled(fk)) throw new HttpError(429, "Too many tries. Wait 15 minutes and try again.");
    noteFail(fk);
    const email = cleanEmail((await readJson(req)).email);
    if (!email) throw new HttpError(400, "Enter your email address.");
    const u = q("SELECT * FROM users WHERE email=? COLLATE NOCASE AND disabled=0").get(email);
    // the same answer whether or not there's an account, so this can't be used to find out who has one
    if (u && mailRoom(u.id, u.email)) {
      const tok = makeToken(u.id, "reset", 3600000, u.email);
      // not waited for, so the answer takes as long whether or not there's an account
      sendEmail(u.email, "Reset your Range Book password", `${hello(u)}\n\nSomeone (hopefully you) asked to reset the password for your Range Book account. To choose a new one, open this link within an hour:\n\n${siteUrl(req)}/?reset=${tok}\n\nIf you didn't ask, you can ignore this email; your password stays the same.\n\nRange Book`).catch((e) => console.error("Reset email:", e.message));
    }
    return send(res, 200, { ok: true });
  }
  if (HOSTED && p === "/api/reset" && method === "POST") {
    const b = await readJson(req);
    const prob = passwordProblem(b.password); if (prob) throw new HttpError(400, prob);
    const u = useToken(b.token, "reset");
    if (!u) throw new HttpError(400, "That link has expired or was already used. Ask for a new one with Forgot password.");
    q("UPDATE users SET pass=?, must_change=0, email_verified=1, unconfirmed_signup=NULL WHERE id=?").run(hashPassword(String(b.password)), u.id);
    signOutDevices(u.id);
    dropTokens(u.id); nameIsEmail(u);
    createSession(req, res, u.id);
    return send(res, 200, { user: publicUser(q("SELECT * FROM users WHERE id=?").get(u.id)) });
  }

  // a printable target (no personal data in it): signed-in people, and guests when guest mode is on (2.41.3)
  {
    const mt = /^\/api\/targets\/([a-z0-9]+)\.pdf$/.exec(p);
    if (mt && method === "GET") {
      const who = getUser(req, res);
      if (!who && !getSetting("guestEnabled", false)) throw new HttpError(401, "Please sign in.");
      const T = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, "targets.json"), "utf8"));
      const qp = (k, n) => String(url.searchParams.get(k) || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
      const fill = { name: qp("name", 40), load: qp("load", 60), date: qp("date", 24), dist: qp("dist", 8), gun: qp("gun", 40) };
      // yards or meters: the page says which (a guest has no saved settings), otherwise your setting
      const pr = who ? getDoc(who.id, "prefs") : null, uq = qp("u", 2);
      const distM = pr && pr.unitsBy && "dist" in pr.unitsBy ? !!pr.unitsBy.dist : !!(pr && pr.units === "metric"), units = uq === "m" ? "m" : uq === "yd" ? "yd" : distM ? "m" : "yd";
      const buf = targetPdf(T, mt[1], fill.name || fill.load || fill.date || fill.dist || fill.gun ? fill : null, units, qp("look", 4) === "bw" ? "bw" : "color");
      if (!buf) throw new HttpError(404, "No such target.");
      // never kept by the browser or a proxy like Cloudflare (which keeps anything ending in .pdf unless told not to): it's your data, and it changes (2.47.46)
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="RangeBook-target-${mt[1]}.pdf"`, "Content-Length": buf.length, "Cache-Control": "private, no-store", ...SECURITY_HEADERS });
      return res.end(buf);
    }
  }

  /* ---- the whole site for a scheduled download (2.42.10): another computer (a home server) fetches the site backup with
     the backup key in an "Authorization: Bearer" header instead of signing in. Only a hash of the key is kept. ---- */
  if (p === "/api/backup/site.tar.gz" && (method === "GET" || method === "HEAD")) {
    const ip = clientIp(req), fk = "bk:" + ipBlock(ip);
    if (throttled(fk)) throw new HttpError(429, "Too many wrong keys. Try again in 15 minutes.");
    const k = getSetting("backupKey", null), auth = String(req.headers.authorization || "");
    const tok = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : "";
    const ok = !!(k && k.hash && tok) && crypto.timingSafeEqual(Buffer.from(sha256hex(tok)), Buffer.from(k.hash));
    if (!ok) { noteFail(fk); throw new HttpError(401, k ? "That backup key isn't right." : "Scheduled backups are turned off on this Range Book."); }
    setSetting("backupKeyUsed", { at: now(), ip });
    console.log(`Site backup downloaded with the backup key (from ${ip}).`);
    if (method === "HEAD") return send(res, 200, "");
    return sendSiteBackup(res);
  }

  const user = getUser(req, res);
  if (!user && wasSignedOut(req)) return send(res, 401, { error: "This device was signed out from another device. Sign in again to carry on.", signedOut: true });
  if (!user) throw new HttpError(401, "Please sign in.");
  // the page is still someone else's: another person has signed in on this device since it opened (2.55.92)
  if (otherPerson(req, user)) throw new HttpError(401, "Someone else has signed in on this device. Sign in again to carry on.");
  let m0;
  /* a delete that may be sent twice (2.56.12: once as the page closes, and again when it's next opened, if no answer came back)
     carries its own number and is done once: what's been brought back since isn't deleted again */
  if (method === "DELETE" && /^[0-9a-f-]{36}$/.test(req.headers["x-rb-once"] || "")) {
    const once = user.id + ":" + req.headers["x-rb-once"];
    if (q("SELECT 1 AS x FROM deletes_done WHERE id=?").get(once)) return send(res, 200, { ok: true, already: true });
    res.on("finish", () => { if (res.statusCode < 300 || res.statusCode === 404) try { q("INSERT OR IGNORE INTO deletes_done(id,at) VALUES(?,?)").run(once, now()); } catch {} });
  }

  if (p === "/api/me" && method === "GET") return send(res, 200, { user: { ...publicUser(user), ...(proxyHint(req, user) ? { proxyHint: "cloudflare" } : {}) } });
  if (p === "/api/me/storage" && method === "GET") return send(res, 200, { used: userUsage(user.id), limit: userLimit(user.id), trash: TRASH.bytes(user.id), trashDays: TRASH.days() });
  if (p === "/api/me/accept-terms" && method === "POST") { q("UPDATE users SET accepted_terms=? WHERE id=?").run(now(), user.id); user.accepted_terms = now(); return send(res, 200, { user: publicUser(user) }); }
  if (p === "/api/me/nickname" && method === "PUT") {
    if (user.username === "guest") throw new HttpError(400, "Guests can't set a nickname.");
    const nick = cleanNick((await readJson(req)).nickname);
    if (nick) {
      // nobody can take a name someone else here goes by
      // (on a hosted Range Book usernames are email addresses, so they aren't compared: that would tell you who has an account)
      const clash = HOSTED ? q("SELECT 1 AS x FROM users WHERE id<>? AND (lower(trim(coalesce(nickname,'')))=lower(?) OR lower(trim(display_name))=lower(?))").get(user.id, nick, nick)
        : q("SELECT 1 AS x FROM users WHERE id<>? AND (lower(trim(coalesce(nickname,'')))=lower(?) OR lower(username)=lower(?) OR lower(trim(display_name))=lower(?))").get(user.id, nick, nick, nick);
      if (clash) throw new HttpError(400, "Someone here already goes by that. Try another.");
    }
    q("UPDATE users SET nickname=? WHERE id=?").run(nick || null, user.id);
    user.nickname = nick || null;
    return send(res, 200, { user: publicUser(user) });
  }
  if (p === "/api/me/password" && method === "POST") {
    const { current, next } = await readJson(req);
    checkPassword(user, current, "Your current password isn't right.");
    const prob = passwordProblem(next); if (prob) throw new HttpError(400, prob);
    if (next === current) throw new HttpError(400, "Choose a password different from the current one.");
    q("UPDATE users SET pass=?, must_change=0 WHERE id=?").run(hashPassword(next), user.id);
    dropTokens(user.id);
    signOutDevices(user.id, user.token_hash);
    return send(res, 200, { ok: true });
  }
  /* ---- the devices signed in to this account (2.56.11): see them, sign one out, or all but this one ---- */
  if (p === "/api/me/devices" && method === "GET") { res.setHeader("Cache-Control", "no-store"); return send(res, 200, { devices: deviceList(user) }); }
  if (p === "/api/me/devices" && method === "DELETE") { const n = signOutDevices(user.id, user.token_hash); return send(res, 200, { out: n, devices: deviceList(user) }); }
  m0 = /^\/api\/me\/devices\/([0-9a-f]{24})$/.exec(p);
  if (m0 && method === "DELETE") {
    if (m0[1] === sessionId(user.token_hash)) throw new HttpError(400, "That's this device. Use Sign out instead.");
    const n = signOutDevices(user.id, user.token_hash, m0[1]); return send(res, 200, { out: n, devices: deviceList(user) });
  }
  /* ---- hosted (2.54): your subscription, and deleting your own account ---- */
  if (HOSTED && p === "/api/me/verify/resend" && method === "POST") {
    if (user.email_verified) return send(res, 200, { ok: true, already: true });
    if (!user.email) throw new HttpError(400, "This account has no email address.");
    if (!mailRoom(user.id, user.email)) throw new HttpError(429, MAIL_LATER);
    if (!await sendVerifyEmail(req, user).catch((e) => { console.error("Confirm email:", e.message); return false; })) throw new HttpError(502, "The email couldn't be sent just now. Try again in a few minutes.");
    return send(res, 200, { ok: true });
  }
  if (HOSTED && p === "/api/me/email" && method === "PUT") {
    const b = await readJson(req);
    checkPassword(user, b.password, "Your password isn't right.");
    const email = cleanEmail(b.email), was = String(user.email || "").toLowerCase();
    if (!email) throw new HttpError(400, "That doesn't look like an email address.");
    if (email === was && (user.email_verified || user.is_admin)) return send(res, 200, { user: publicUser(user) });
    // every try counts, also one that's refused: it would show who has an account here
    if (!mailRoom(user.id, email)) throw new HttpError(429, MAIL_LATER);
    if (q("SELECT 1 AS x FROM users WHERE id<>? AND (email=? COLLATE NOCASE OR username=?)").get(user.id, email, email)) throw new HttpError(409, "Another account already uses that email.");
    q("UPDATE users SET email=?, email_verified=? WHERE id=?").run(email, user.is_admin ? 1 : 0, user.id);
    dropTokens(user.id);
    if (!user.is_admin && !await sendVerifyEmail(req, { ...user, email }).catch((e) => { console.error("Confirm email:", e.message); return false; })) {
      q("UPDATE users SET email=?, email_verified=? WHERE id=?").run(user.email, user.email_verified, user.id); dropTokens(user.id);
      throw new HttpError(502, "The email couldn't be sent, so your address wasn't changed. Check it and try again in a few minutes.");
    }
    // tell the old address, in case it wasn't its owner who did this
    if (was && user.email_verified) sendEmail(user.email, "Your Range Book email address was changed", `${hello(user)}\n\nThe email address of your Range Book account was just changed to a different one.\n\nIf that was you, there's nothing to do. If it wasn't, somebody else may have your password: write to ${HCFG.support} from this address.\n\nRange Book`).catch((e) => console.error("Address changed email:", e.message));
    return send(res, 200, { user: publicUser(q("SELECT * FROM users WHERE id=?").get(user.id)) });
  }
  if (HOSTED && p === "/api/billing" && method === "GET") {
    return send(res, 200, { account: HOSTED_KIT.accountState(user, HCFG), canPay: STRIPE.configured(), hasPortal: !!user.stripe_customer, prices: { month: HCFG.priceMonthLabel, year: HCFG.priceYearLabel }, used: userUsage(user.id), limit: userLimit(user.id), trash: TRASH.bytes(user.id), trashDays: TRASH.days() });
  }
  if (HOSTED && p === "/api/billing/checkout" && method === "POST") {
    const bb = await readJson(req), plan = bb.plan === "month" ? "month" : "year";
    // already paid, but Stripe's message hasn't arrived: look first, so nobody pays twice
    const nowU = user.stripe_customer ? await refreshBilling(user.id).catch(() => user) : user;
    const st = HOSTED_KIT.accountState(nowU, HCFG);
    if (st.state === "free") throw new HttpError(409, "Yours is a free account: there's nothing to pay.");
    if (st.state === "active" || st.state === "grace") throw new HttpError(409, "You're already subscribed. Use Change card or plan instead.");
    const r = await STRIPE.checkout(user, plan, siteUrl(req), !!bb.app);
    return send(res, 200, { url: r.url });
  }
  if (HOSTED && p === "/api/billing/portal" && method === "POST") {
    if (!user.stripe_customer) throw new HttpError(400, "You haven't subscribed yet.");
    const r = await STRIPE.portal(user, siteUrl(req), !!(await readJson(req)).app);
    return send(res, 200, { url: r.url });
  }
  if (p === "/api/me" && method === "DELETE") {
    if (!HOSTED) throw new HttpError(404, "Not found.");
    const b = await readJson(req);
    checkPassword(user, b.password, "That password isn't right.");
    if (isSuper(user)) throw new HttpError(400, "You're the super admin, so this account can't be deleted.");
    if (user.is_admin && !q("SELECT COUNT(*) AS n FROM users WHERE is_admin=1 AND disabled=0 AND id<>?").get(user.id).n) throw new HttpError(400, "There has to be at least one admin.");
    await stopSubscription(user);
    deleteAccount(user.id);
    console.log(`Account ${user.id} deleted by its owner.`);
    return send(res, 200, { ok: true }, { "Set-Cookie": cookieHeader(req, "", 0) });
  }
  if (user.must_change) throw new HttpError(403, "Change your password to continue.");
  if (HOSTED && !user.is_admin) {
    if (!user.email_verified && !user.free_account) throw new HttpError(403, "Confirm your email address first: open the link we emailed you.");
    // a lapsed trial or subscription: everything can be looked at and downloaded, but nothing changed
    if (method !== "GET" && method !== "HEAD" && !HOSTED_KIT.LAPSED_OK.test(p) && HOSTED_KIT.readOnly(HOSTED_KIT.accountState(user, HCFG)))
      throw new HttpError(402, "Your Range Book trial or subscription has ended, so changes can't be saved. You can still look at and download everything. Subscribe in More › Account.");
  }

  /* ---- export your own data ---- */
  const gx = /^\/api\/export\/guns\.(xlsx|pdf)$/.exec(p);
  if (gx && method === "GET") return sendGunExport(res, user.id, gx[1]);
  if (gx && method === "POST") { const b = await readJson(req, 1024 * 1024); return sendGunExport(res, user.id, gx[1], b && b.serials); }
  let ex = /^\/api\/export\.(xlsx|pdf)$/.exec(p);
  if (ex && method === "GET") return sendExport(res, user.id, ex[1]);
  if (ex && method === "POST") { const b = await readJson(req, 1024 * 1024); return sendExport(res, user.id, ex[1], b && b.serials); }
  if (p === "/api/backup.zip" && method === "GET") return sendExport(res, user.id, "zip", null, true);
  /* ---- import a backup or an Excel export into your own account (adds; skips what's already here) ---- */
  if (p === "/api/import" && method === "POST") {
    const buf = await bigUpload(req, user, 200 * MB);
    if (!buf.length) throw new HttpError(400, "Pick a file to import.");
    // only what's saved for this person counts: a nightly backup's folder has everyone's photos in it (2.55.90)
    const lim = userLimit(user.id), had = userUsage(user.id);
    let r;
    try { r = backups().importInto(user.id, buf, (n) => { diskRoom(n); if (lim != null) needRoom(user, n, had); }); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, e && e.message ? e.message : "That file couldn't be imported."); }
    console.log(` Import into ${user.username}: ${r.kind}, ${r.loads.added} loads added, ${r.photos.added} photos added`);
    return send(res, 200, { ok: true, result: r });
  }

  /* ---- Import from a spreadsheet: read any .xlsx into rows (the app matches and adds them itself) ---- */
  if (p === "/api/sheet/read" && method === "POST") {
    const buf = await bigUpload(req, user, 25 * MB);
    if (!buf.length) throw new HttpError(400, "Pick a file to import.");
    let sheets;
    try { sheets = backupKit.readSheets(buf); } catch (e) { throw new HttpError(400, e && e.message ? e.message : "That file couldn't be read."); }
    return send(res, 200, { sheets });
  }
  /* ---- a spreadsheet the app lays out (the import template): tabs, columns, rows and drop-down lists ---- */
  if (p === "/api/sheet/build" && method === "POST") {
    const b = await readJson(req, 8 * 1024 * 1024);
    const str = (v, n) => String(v == null ? "" : v).slice(0, n);
    const cell = (c) => (c == null ? null : typeof c === "number" ? (isFinite(c) ? c : null) : typeof c === "object" ? ("date" in c ? { date: str(c.date, 10) } : { v: typeof c.v === "number" ? c.v : str(c.v, 32000), s: [0, 3, 4, 5, 6, 7].includes(c.s) ? c.s : 0 }) : str(c, 32000));
    if (!Array.isArray(b.sheets) || !b.sheets.length || b.sheets.length > 30) throw new HttpError(400, "Nothing to build.");
    const sheets = b.sheets.map((sh, i) => ({
      name: str(sh.name, 31).replace(/[\\/?*\[\]:]/g, " ") || "Sheet" + (i + 1), hidden: !!sh.hidden, noFilter: !!sh.noFilter, selected: i === 0,
      cols: (Array.isArray(sh.cols) ? sh.cols : []).slice(0, 60).map((c) => ({ h: str(c.h, 200), w: Math.min(120, Math.max(4, +c.w || 14)), s: [0, 3, 4, 5, 7].includes(c.s) ? c.s : 0 })),
      rows: (Array.isArray(sh.rows) ? sh.rows : []).slice(0, 5000).map((r) => (Array.isArray(r) ? r.slice(0, 60).map(cell) : [])),
      validations: (Array.isArray(sh.validations) ? sh.validations : []).slice(0, 60).map((v) => ({ col: Math.max(0, v.col | 0), src: Array.isArray(v.src) ? v.src.slice(0, 40).map((x) => str(x, 60)) : str(v.src, 120), to: Math.min(5000, Math.max(2, v.to | 0 || 1000)), prompt: Array.isArray(v.prompt) ? [str(v.prompt[0], 32), str(v.prompt[1], 255)] : null })),
    })).filter((sh) => sh.cols.length);
    if (!sheets.length) throw new HttpError(400, "Nothing to build.");
    const buf = buildXlsx(sheets), fname = str(b.filename, 80).replace(/[^A-Za-z0-9 ._-]/g, "_") || "RangeBook.xlsx";
    res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${fname}"`, "Content-Length": buf.length, "Cache-Control": "no-store", ...SECURITY_HEADERS });
    return res.end(buf);
  }

  /* ---- people directory (for sharing) ---- */
  if (p === "/api/users" && method === "GET") {
    const rows = q("SELECT id, username, display_name, nickname FROM users WHERE disabled=0 AND id<>?").all(user.id);
    // on a hosted Range Book usernames are email addresses, so other people only ever see the name (2.54)
    // a hosted Range Book has no list of who else is on it (2.54): sharing between accounts is off there for now
    const list = HOSTED ? [] : rows.map((r) => ({ id: r.id, username: r.username, name: pubName(r) }));
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    return send(res, 200, { users: list });
  }

  /* ---- per-user documents: calculator state, brass notes ---- */
  let m = /^\/api\/doc\/(calc|brass|rifles|components|prefs|trips|ammo|notes|training|testing)$/.exec(p);
  if (m) {
    if (method === "GET") return send(res, 200, { data: getDoc(user.id, m[1]) });
    if (method === "PUT" || method === "PATCH") {
      let body = await readJson(req, 8 * 1024 * 1024); const row = getDocRow(user.id, m[1]);
      textRoom(req, user);
      delete body.hm; if (method === "PATCH" && !(body = wholeBody(body, row ? row.data : null))) return sendWhole(res);
      const r = mergeSave(user.id, "doc:" + m[1], body, row ? row.data : null, row ? row.at : 0);
      TRASH.saveDoc(user.id, m[1], row ? row.data : null, r.data);
      // merged with another device's changes: the result goes back, for this device's offline copy (2.55.82)
      return send(res, 200, { ok: true, merged: r.merged, ...(r.merged ? { data: r.data } : {}), ...(r.kept.length ? { kept: r.kept } : {}) });
    }
  }

  /* ---- loads ---- */
  if (p === "/api/loads" && method === "GET") {
    const own = q("SELECT id, data, updated_at FROM loads WHERE owner_id=?").all(user.id);
    const shares = q("SELECT ls.load_id, ls.user_id FROM load_shares ls JOIN loads l ON l.id=ls.load_id WHERE l.owner_id=?").all(user.id);
    const shareMap = {};
    for (const s of shares) (shareMap[s.load_id] ||= []).push(s.user_id);
    const shared = q(`SELECT l.id, l.data, l.updated_at, u.display_name, u.username, u.nickname, u.id AS owner_id
                      FROM load_shares s JOIN loads l ON l.id=s.load_id JOIN users u ON u.id=l.owner_id
                      WHERE s.user_id=? AND u.disabled=0`).all(user.id);
    const ph = {};
    const addPh = (r) => { const o = (ph[r.load_id] ||= { photoId: r.id, photoCount: 0 }); o.photoCount++; };
    q("SELECT load_id, id FROM photos WHERE owner_id=? ORDER BY created_at").all(user.id).forEach(addPh);
    q("SELECT p.load_id, p.id FROM photos p JOIN load_shares s ON s.load_id=p.load_id WHERE s.user_id=? ORDER BY p.created_at").all(user.id).forEach(addPh);
    const pinfo = (id) => ph[id] || { photoId: null, photoCount: 0 };
    return send(res, 200, {
      loads: [
        ...own.map((r) => ({ id: r.id, mine: true, data: JSON.parse(r.data), sharedWith: shareMap[r.id] || [], updatedAt: r.updated_at, ...pinfo(r.id) })),
        ...shared.map((r) => ({ id: r.id, mine: false, owner: { id: r.owner_id, name: pubName(r) }, data: JSON.parse(r.data), updatedAt: r.updated_at, ...pinfo(r.id) })),
      ],
    });
  }
  m = /^\/api\/loads\/([^/]+)$/.exec(p);
  if (m) {
    const id = m[1];
    if (!ID_RE.test(id)) throw new HttpError(400, "Bad load id.");
    const row = q("SELECT owner_id, data, updated_at FROM loads WHERE id=?").get(id);
    if (method === "PUT" || method === "PATCH") {
      let body = await readJson(req, 8 * 1024 * 1024);
      if (method === "PUT" && (!body.data || typeof body.data !== "object")) throw new HttpError(400, "Missing load data.");
      if (row && row.owner_id !== user.id) throw new HttpError(403, "Only the owner can change this load.");
      textRoom(req, user);
      let theirs = null;if (row) { try { theirs = JSON.parse(row.data); } catch {} }
      delete body.hm; if (method === "PATCH" && !(body = wholeBody(body, theirs))) return sendWhole(res);
      const r = mergeSave(user.id, "load:" + id, body, theirs, row ? row.updated_at : 0);
      const t = now();
      TRASH.saveLoad(user.id, id, row ? theirs || {} : null, r.data, () => {
        if (row) q("UPDATE loads SET data=?, updated_at=? WHERE id=?").run(JSON.stringify(r.data), t, id);
        else q("INSERT INTO loads(id,owner_id,data,created_at,updated_at) VALUES(?,?,?,?,?)").run(id, user.id, JSON.stringify(r.data), t, t);
      });
      return send(res, 200, { ok: true, updatedAt: t, merged: r.merged, ...(r.merged ? { data: r.data } : {}) });
    }
    if (method === "DELETE") {
      if (!row) return send(res, 200, { ok: true });
      if (row.owner_id !== user.id) throw new HttpError(403, "Only the owner can delete this load.");
      TRASH.dropLoad(user.id, q("SELECT * FROM loads WHERE id=?").get(id));
      return send(res, 200, { ok: true });
    }
  }
  m = /^\/api\/loads\/([^/]+)\/shares$/.exec(p);
  if (m && method !== "GET" && HOSTED && !user.is_admin) throw new HttpError(403, NO_HOSTED_SHARING);
  if (m && method === "PUT") {
    const id = m[1];
    const row = q("SELECT owner_id FROM loads WHERE id=?").get(id);
    if (!row || row.owner_id !== user.id) throw new HttpError(403, "Only the owner can share this load.");
    const { userIds } = await readJson(req);
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(Number).filter((n) => Number.isInteger(n) && n !== user.id))];
    db.exec("BEGIN");
    try {
      q("DELETE FROM load_shares WHERE load_id=?").run(id);
      for (const uid of ids) if (q("SELECT 1 AS ok FROM users WHERE id=?").get(uid)) q("INSERT INTO load_shares(load_id,user_id) VALUES(?,?)").run(id, uid);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return send(res, 200, { ok: true, sharedWith: q("SELECT user_id FROM load_shares WHERE load_id=?").all(id).map((r) => r.user_id) });
  }

  /* ---- photos ---- */
  m = /^\/api\/loads\/([^/]+)\/photos$/.exec(p);
  if (m) {
    const id = m[1];
    const access = canRead(user, id);
    if (method === "GET") {
      if (!access) return send(res, 200, { photos: [] });
      const rows = q("SELECT id, caption, w, h, measure, ladder_id, created_at FROM photos WHERE load_id=? ORDER BY created_at").all(id);
      return send(res, 200, { photos: rows.map((r) => ({ id: r.id, caption: r.caption, w: r.w, h: r.h, measure: parseMeasure(r.measure), ladderId: r.ladder_id || null, url: `/api/photos/${r.id}` })) });
    }
    if (method === "POST") {
      if (access !== "owner") throw new HttpError(403, "Only the owner can add photos to this load.");
      const body = await readJson(req, 15 * 1024 * 1024);
      const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || "");
      if (!mm) throw new HttpError(400, "That isn't a JPEG, PNG or WebP image.");
      const { pid, have } = photoId(user, body.pid); if (have) return send(res, 200, have);
      const buf = Buffer.from(mm[2], "base64");
      needRoom(user, buf.length);
      const file = `${pid}.${mm[1] === "jpeg" ? "jpg" : mm[1]}`;
      fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
      const lad = ladderIdOf(body.ladderId);
      q("INSERT INTO photos(id,load_id,owner_id,caption,file,w,h,created_at,ladder_id) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(pid, id, user.id, String(body.caption || "").slice(0, 500), file, body.w | 0 || null, body.h | 0 || null, now(), lad);
      return send(res, 200, { photo: { id: pid, caption: body.caption || "", w: body.w | 0 || null, h: body.h | 0 || null, measure: null, ladderId: lad, url: `/api/photos/${pid}` } });
    }
  }
  /* ---- Shooting profiles and range trips you share, and the ones shared with you (2.52) ---- */
  if (p === "/api/shares" && method === "GET") {
    if (user.username === "guest") return send(res, 200, { mine: [], withMe: [] });
    const mine = q("SELECT * FROM item_shares WHERE owner_id=?").all(user.id).map(shareRow).map((sh) => ({ kind: sh.kind, id: sh.id, everyone: sh.everyone, users: sh.users, opts: sh.opts }));
    return send(res, 200, { mine, withMe: shareViews(user.id) });
  }
  m = /^\/api\/shares\/(profile|trip)\/([A-Za-z0-9_.-]{1,80})$/.exec(p);
  if (m) {
    const [, kind, iid] = m;
    if (method === "PUT" && HOSTED && !user.is_admin) throw new HttpError(403, NO_HOSTED_SHARING);
    if (method === "PUT") {
      const b = await readJson(req);
      const everyone = !!b.everyone, users = [...new Set((Array.isArray(b.users) ? b.users : []).map(Number).filter((x) => Number.isInteger(x) && x > 0 && x !== user.id))].slice(0, 500);
      const opts = kind === "trip" ? { range: !!(b.opts && b.opts.range), notes: !!(b.opts && b.opts.notes), profile: !!(b.opts && b.opts.profile) } : {};
      if (!everyone && !users.length) { q("DELETE FROM item_shares WHERE owner_id=? AND kind=? AND item_id=?").run(user.id, kind, iid); return send(res, 200, { share: null }); }
      q(`INSERT INTO item_shares(owner_id,kind,item_id,everyone,users,opts,updated_at) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(owner_id,kind,item_id) DO UPDATE SET everyone=excluded.everyone, users=excluded.users, opts=excluded.opts, updated_at=excluded.updated_at`)
        .run(user.id, kind, iid, everyone ? 1 : 0, JSON.stringify(users), JSON.stringify(opts), now());
      return send(res, 200, { share: { kind, id: iid, everyone, users, opts } });
    }
    if (method === "DELETE") { q("DELETE FROM item_shares WHERE owner_id=? AND kind=? AND item_id=?").run(user.id, kind, iid); return send(res, 200, { share: null }); }
  }

  /* ---- factory loads people chose to share with everyone on this server ---- */
  if (p === "/api/sharedammo" && method === "GET") {
    if (!shareBoxPhotos() && !(user.is_admin && url.searchParams.get("all") === "1")) return send(res, 200, { shared: false, ammo: [] });
    const rows = q("SELECT s.id, s.owner_id, s.data, s.updated_at, u.display_name, u.username, u.nickname FROM shared_ammo s LEFT JOIN users u ON u.id=s.owner_id ORDER BY s.updated_at DESC").all();
    return send(res, 200, { shared: shareBoxPhotos(), ammo: rows.map((r) => ({ id: r.id, data: JSON.parse(r.data), by: pubName(r) || "a former member", mine: r.owner_id != null && r.owner_id === user.id, at: r.updated_at })) });
  }
  m = /^\/api\/sharedammo\/([A-Za-z0-9_-]{1,80})$/.exec(p);
  if (m) {
    const row = q("SELECT * FROM shared_ammo WHERE id=?").get(m[1]);
    if (method === "PUT") {
      if (!shareBoxPhotos()) throw new HttpError(403, "Sharing loads with everyone is turned off on this Range Book.");
      if (row && row.owner_id !== user.id) throw new HttpError(403, "Someone else shared this one.");
      const b = await readJson(req);
      const keep = ["mfr", "name", "cartridge", "bullet", "weight", "bc", "bcm", "dia", "boxVel", "testBarrel"], d = {};
      for (const k of keep) if (b.data && b.data[k] != null && b.data[k] !== "") d[k] = typeof b.data[k] === "number" ? b.data[k] : String(b.data[k]).slice(0, 120);
      if (!d.mfr && !d.name && !d.cartridge) throw new HttpError(400, "Fill in at least the maker and cartridge before sharing.");
      if (row) q("UPDATE shared_ammo SET data=?, updated_at=? WHERE id=?").run(JSON.stringify(d), now(), row.id);
      else q("INSERT INTO shared_ammo(id,owner_id,data,created_at,updated_at) VALUES(?,?,?,?,?)").run(m[1], user.id, JSON.stringify(d), now(), now());
      return send(res, 200, { ok: true });
    }
    if (method === "DELETE") {
      if (!row) return send(res, 200, { ok: true });
      if (row.owner_id !== user.id && !user.is_admin) throw new HttpError(403, "Only the person who shared it or an admin can remove it.");
      q("DELETE FROM shared_ammo WHERE id=?").run(row.id);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- ammo box photos: a photo of catalog ammo is shared with everyone; a photo of your own entry is private ----
     The admin can turn sharing off (Admin › Community sharing, 2.42.5; it covers shared loads too): then everyone sees only their own box photos,
     new ones are saved private (even for catalog ammo), and ?all=1 still lists the shared ones for an admin to clean up. */
  if (p === "/api/boxphotos" && method === "GET") {
    const sharing = shareBoxPhotos(), adminAll = user.is_admin && url.searchParams.get("all") === "1";
    const rows = sharing || adminAll
      ? q("SELECT b.id, b.cat_item, b.ammo_id, b.owner_id, b.w, b.h, b.created_at, u.display_name, u.username, u.nickname FROM box_photos b LEFT JOIN users u ON u.id=b.owner_id WHERE b.cat_item IS NOT NULL OR b.owner_id=? OR EXISTS (SELECT 1 FROM shared_ammo s WHERE s.id=b.ammo_id AND s.owner_id IS b.owner_id) ORDER BY b.created_at DESC").all(user.id)
      : q("SELECT b.id, b.cat_item, b.ammo_id, b.owner_id, b.w, b.h, b.created_at, u.display_name, u.username, u.nickname FROM box_photos b LEFT JOIN users u ON u.id=b.owner_id WHERE b.owner_id=? ORDER BY b.created_at DESC").all(user.id);
    return send(res, 200, { shared: sharing, photos: rows.map((r) => ({ id: r.id, item: r.cat_item, ammo: r.cat_item ? null : r.ammo_id, w: r.w, h: r.h, at: r.created_at, by: pubName(r) || "a former member", mine: r.owner_id != null && r.owner_id === user.id, url: `/api/photos/${r.id}` })) });
  }
  if (p === "/api/boxphotos" && method === "POST") {
    const body = await readJson(req, 4 * 1024 * 1024);
    const item = body.item ? String(body.item).slice(0, 40) : null, ammoId = body.ammo ? String(body.ammo).slice(0, 80) : null;
    if (!item && !ammoId) throw new HttpError(400, "Which ammo is this a photo of?");
    const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || "");
    if (!mm) throw new HttpError(400, "That isn't a JPEG, PNG or WebP image.");
    const { pid, have } = photoId(user, body.pid); if (have) return send(res, 200, have);
    const buf = Buffer.from(mm[2], "base64");
    needRoom(user, buf.length);
    const file = `${pid}.${mm[1] === "jpeg" ? "jpg" : mm[1]}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
    // with sharing off, a catalog box photo is kept as a private photo of your own ammo entry
    const catItem = shareBoxPhotos() ? item : null, ownAmmo = catItem ? null : (ammoId || null);
    if (!catItem && !ownAmmo) throw new HttpError(400, "Which ammo is this a photo of?");
    q("INSERT INTO box_photos(id,cat_item,ammo_id,owner_id,file,w,h,created_at) VALUES(?,?,?,?,?,?,?,?)").run(pid, catItem, ownAmmo, user.id, file, body.w | 0 || null, body.h | 0 || null, now());
    return send(res, 200, { photo: { id: pid, item: catItem, ammo: ownAmmo, w: body.w | 0 || null, h: body.h | 0 || null, at: now(), by: pubName(user), mine: true, url: `/api/photos/${pid}` } });
  }
  m = /^\/api\/boxphotos\/([A-Za-z0-9-]{1,80})$/.exec(p);
  if (m && method === "DELETE") {
    const ph = q("SELECT * FROM box_photos WHERE id=?").get(m[1]);
    if (!ph) return send(res, 200, { ok: true });
    if (ph.owner_id !== user.id && !user.is_admin) throw new HttpError(403, "Only the person who added it or an admin can delete this photo.");
    // an admin taking down someone else's photo doesn't leave it in that person's Undelete
    TRASH.dropFiles(ph.owner_id, "box_photos", [ph], ph.owner_id !== user.id);
    return send(res, 200, { ok: true });
  }

  /* ---- gun photos: private to the person who owns the gun ---- */
  if (p === "/api/gunphotos" && method === "GET") {
    const rows = q("SELECT id, rifle_id, w, h, created_at FROM gun_photos WHERE owner_id=? ORDER BY created_at").all(user.id);
    return send(res, 200, { photos: rows.map((r) => ({ id: r.id, rifle: r.rifle_id, w: r.w, h: r.h, at: r.created_at, url: `/api/photos/${r.id}` })) });
  }
  if (p === "/api/gunphotos" && method === "POST") {
    const body = await readJson(req, 8 * 1024 * 1024);
    const rid = body.rifle ? String(body.rifle).slice(0, 80) : "";
    if (!rid) throw new HttpError(400, "Which gun is this a photo of?");
    const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || "");
    if (!mm) throw new HttpError(400, "That isn't a JPEG, PNG or WebP image.");
    const { pid, have } = photoId(user, body.pid); if (have) return send(res, 200, have);
    const buf = Buffer.from(mm[2], "base64");
    needRoom(user, buf.length);
    const file = `${pid}.${mm[1] === "jpeg" ? "jpg" : mm[1]}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
    q("INSERT INTO gun_photos(id,rifle_id,owner_id,file,w,h,created_at) VALUES(?,?,?,?,?,?,?)").run(pid, rid, user.id, file, body.w | 0 || null, body.h | 0 || null, now());
    return send(res, 200, { photo: { id: pid, rifle: rid, w: body.w | 0 || null, h: body.h | 0 || null, at: now(), url: `/api/photos/${pid}` } });
  }
  m = /^\/api\/gunphotos\/([A-Za-z0-9-]{1,80})$/.exec(p);
  if (m && method === "DELETE") {
    TRASH.dropFiles(user.id, "gun_photos", q("SELECT * FROM gun_photos WHERE id=? AND owner_id=?").all(m[1], user.id), await isSpare(req, url));
    return send(res, 200, { ok: true });
  }
  m = /^\/api\/rifles\/([A-Za-z0-9_-]{1,80})\/photos$/.exec(p);
  if (m && method === "DELETE") {
    TRASH.dropFiles(user.id, "gun_photos", q("SELECT * FROM gun_photos WHERE rifle_id=? AND owner_id=?").all(m[1], user.id), await isSpare(req, url));
    return send(res, 200, { ok: true });
  }

  /* ---- document vault (2.20): documents are encrypted in the browser with a key only the owner's vault passphrase can
     unlock. The server stores the wrapped key and the encrypted files as they arrive and can't read either; it only
     checks sizes and ownership. Files sit in the photo folder as <uuid>.rbv so the nightly backup keeps them, but they
     are never served by /api/photos (they aren't in any photo table). ---- */
  if (p === "/api/vault" && method === "GET") {
    const k = q("SELECT data FROM vault_keys WHERE owner_id=?").get(user.id);
    const docs = q("SELECT id, item_id, meta, size, created_at FROM vault_docs WHERE owner_id=? ORDER BY created_at").all(user.id);
    res.setHeader("Cache-Control", "no-store");
    return send(res, 200, { key: k ? JSON.parse(k.data) : null, docs: docs.map((r) => ({ id: r.id, item: r.item_id, meta: JSON.parse(r.meta), size: r.size, at: r.created_at })) });
  }
  if (p === "/api/vault/key" && method === "PUT") {
    const body = await readJson(req, 16 * 1024), k = body && body.key;
    const b64 = (v, max) => typeof v === "string" && v.length <= max && /^[A-Za-z0-9+/=]+$/.test(v);
    if (!k || k.v !== 1 || !b64(k.salt, 64) || !b64(k.iv, 32) || !b64(k.ct, 256) || !(Number.isInteger(k.iter) && k.iter >= 100000 && k.iter <= 10000000))
      throw new HttpError(400, "That vault key isn't valid.");
    const had = q("SELECT 1 AS x FROM vault_keys WHERE owner_id=?").get(user.id);
    // replacing a key is only for a new passphrase on the same vault; the browser sends the key it unlocked with
    if (had && !body.replace) throw new HttpError(409, "There's already a vault on this account.");
    // the server can't tell whether a new key still opens the documents, so it takes more than a phone left signed in (2.56.15)
    if (had) checkPassword(user, body.password, "That isn't your Range Book password.");
    q("INSERT INTO vault_keys(owner_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(owner_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at")
      .run(user.id, JSON.stringify({ v: 1, salt: k.salt, iter: k.iter, iv: k.iv, ct: k.ct }), now());
    return send(res, 200, { ok: true });
  }
  if (p === "/api/vault/docs" && method === "POST") {
    if (!q("SELECT 1 AS x FROM vault_keys WHERE owner_id=?").get(user.id)) throw new HttpError(400, "Set up the vault first.");
    const item = String(url.searchParams.get("item") || "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(item)) throw new HttpError(400, "Which item is this document for?");
    let meta = null;
    try { meta = JSON.parse(Buffer.from(String(req.headers["x-vault-meta"] || ""), "base64").toString("utf8")); } catch { meta = null; }
    if (!meta || typeof meta.iv !== "string" || typeof meta.ct !== "string" || meta.iv.length > 32 || meta.ct.length > 2048) throw new HttpError(400, "That document's details aren't valid.");
    const buf = await readBody(req, 20 * 1024 * 1024);
    if (buf.length < 29) throw new HttpError(400, "That document is empty.");
    needRoom(user, buf.length);
    const id = crypto.randomUUID(), file = id + ".rbv";
    fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
    q("INSERT INTO vault_docs(id,owner_id,item_id,meta,file,size,created_at) VALUES(?,?,?,?,?,?,?)").run(id, user.id, item, JSON.stringify({ iv: meta.iv, ct: meta.ct }), file, buf.length, now());
    return send(res, 200, { doc: { id, item, meta: { iv: meta.iv, ct: meta.ct }, size: buf.length, at: now() } });
  }
  m = /^\/api\/vault\/docs\/([A-Za-z0-9-]{1,80})$/.exec(p);
  if (m && method === "GET") {
    const r = q("SELECT file FROM vault_docs WHERE id=? AND owner_id=?").get(m[1], user.id);
    if (!r) throw new HttpError(404, "Not found.");
    let buf; try { buf = fs.readFileSync(path.join(PHOTO_DIR, path.basename(r.file))); } catch { throw new HttpError(404, "That document's file is missing."); }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length, "Cache-Control": "no-store", ...SECURITY_HEADERS });
    return res.end(buf);
  }
  if (m && method === "DELETE") {
    TRASH.dropFiles(user.id, "vault_docs", q("SELECT * FROM vault_docs WHERE id=? AND owner_id=?").all(m[1], user.id), await isSpare(req, url));
    return send(res, 200, { ok: true });
  }

  /* ---- files on a gear note (2.27): PDFs and other documents, private to their owner and NOT encrypted (a locked note's
     files go in the vault instead). Stored in the photo folder as <uuid>.rbf. Only PDFs and pictures are shown in the
     browser; anything else is always downloaded, so an uploaded web page can't run here. ---- */
  if (p === "/api/files" && method === "GET") {
    const rows = q("SELECT id, item_id, name, type, size, created_at FROM gear_files WHERE owner_id=? ORDER BY created_at").all(user.id);
    res.setHeader("Cache-Control", "no-store");
    return send(res, 200, { files: rows.map((r) => ({ id: r.id, item: r.item_id, name: r.name, type: r.type, size: r.size, at: r.created_at })) });
  }
  if (p === "/api/files" && method === "POST") {
    const item = String(url.searchParams.get("item") || "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(item)) throw new HttpError(400, "Which note is this file for?");
    let name = "file";
    try { name = Buffer.from(String(req.headers["x-file-name"] || ""), "base64").toString("utf8").replace(/[\u0000-\u001f\\/]/g, "_").slice(0, 160) || "file"; } catch { name = "file"; }
    const type = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim().toLowerCase().slice(0, 100);
    const buf = await readBody(req, 20 * 1024 * 1024);
    if (!buf.length) throw new HttpError(400, "That file is empty.");
    needRoom(user, buf.length);
    const id = crypto.randomUUID(), file = id + ".rbf";
    fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
    q("INSERT INTO gear_files(id,owner_id,item_id,name,type,file,size,created_at) VALUES(?,?,?,?,?,?,?,?)").run(id, user.id, item, name, type, file, buf.length, now());
    return send(res, 200, { file: { id, item, name, type, size: buf.length, at: now() } });
  }
  m = /^\/api\/files\/([A-Za-z0-9-]{1,80})$/.exec(p);
  if (m && method === "GET") {
    const r = q("SELECT name, type, file FROM gear_files WHERE id=? AND owner_id=?").get(m[1], user.id);
    if (!r) throw new HttpError(404, "Not found.");
    let buf; try { buf = fs.readFileSync(path.join(PHOTO_DIR, path.basename(r.file))); } catch { throw new HttpError(404, "That file is missing."); }
    const safe = /^(application\/pdf|image\/(jpeg|png|gif|webp|heic|heif)|text\/plain)$/.test(r.type);
    const dl = url.searchParams.get("dl") === "1" || !safe;
    res.writeHead(200, { "Content-Type": safe ? r.type : "application/octet-stream", "Content-Length": buf.length, "Cache-Control": "private, max-age=3600",
      "Content-Disposition": (dl ? "attachment" : "inline") + "; filename*=UTF-8''" + encodeURIComponent(r.name), ...SECURITY_HEADERS, "X-Content-Type-Options": "nosniff" });
    return res.end(buf);
  }
  if (m && method === "DELETE") {
    TRASH.dropFiles(user.id, "gear_files", q("SELECT * FROM gear_files WHERE id=? AND owner_id=?").all(m[1], user.id), await isSpare(req, url));
    return send(res, 200, { ok: true });
  }

  /* ---- range trip photos (private to their owner; trips themselves live in the "trips" doc) ---- */
  m = /^\/api\/trips\/([A-Za-z0-9_-]{1,80})\/report\.pdf$/.exec(p);
  if (m && method === "GET") {
    const doc = getDoc(user.id, "trips"), t = doc && Array.isArray(doc.trips) ? doc.trips.find((x) => x.id === m[1]) : null;
    if (!t) throw new HttpError(404, "That range trip isn't on the server yet. If you made it without a signal, open Range Book with a signal so it syncs, then try again.");
    const photos = q("SELECT id, caption, file, w, h, measure FROM trip_photos WHERE owner_id=? AND trip_id=? ORDER BY created_at").all(user.id, t.id).map((r) => ({ ...r, measure: parseMeasure(r.measure) }));
    const buf = tripReportPdf({ calc: getDoc(user.id, "calc"), rifles: getDoc(user.id, "rifles"), components: getDoc(user.id, "components"), prefs: getDoc(user.id, "prefs") }, t, photos, (file) => { try { return fs.readFileSync(path.join(PHOTO_DIR, path.basename(file))); } catch { return null; } });
    // not kept by the browser or Cloudflare (see the target PDF above) (2.47.46)
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="RangeBook-trip-${String(t.date || "undated").replace(/[^0-9-]/g, "")}.pdf"`, "Content-Length": buf.length, "Cache-Control": "private, no-store", ...SECURITY_HEADERS });
    return res.end(buf);
  }
  m = /^\/api\/trips\/([A-Za-z0-9_-]{1,80})\/photos$/.exec(p);
  if (m) {
    const tid = m[1];
    if (method === "GET") {
      const rows = q("SELECT id, caption, w, h, measure, created_at FROM trip_photos WHERE owner_id=? AND trip_id=? ORDER BY created_at").all(user.id, tid);
      return send(res, 200, { photos: rows.map((r) => ({ id: r.id, caption: r.caption, w: r.w, h: r.h, measure: parseMeasure(r.measure), url: `/api/photos/${r.id}` })) });
    }
    if (method === "POST") {
      const body = await readJson(req, 15 * 1024 * 1024);
      const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || "");
      if (!mm) throw new HttpError(400, "That isn't a JPEG, PNG or WebP image.");
      const { pid, have } = photoId(user, body.pid); if (have) return send(res, 200, have);
      const buf = Buffer.from(mm[2], "base64");
      needRoom(user, buf.length);
      const file = `${pid}.${mm[1] === "jpeg" ? "jpg" : mm[1]}`;
      fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
      q("INSERT INTO trip_photos(id,trip_id,owner_id,caption,file,w,h,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(pid, tid, user.id, String(body.caption || "").slice(0, 500), file, body.w | 0 || null, body.h | 0 || null, now());
      return send(res, 200, { photo: { id: pid, caption: body.caption || "", w: body.w | 0 || null, h: body.h | 0 || null, measure: null, url: `/api/photos/${pid}` } });
    }
    if (method === "DELETE") {
      TRASH.dropFiles(user.id, "trip_photos", q("SELECT * FROM trip_photos WHERE owner_id=? AND trip_id=?").all(user.id, tid), await isSpare(req, url));
      return send(res, 200, { ok: true });
    }
  }
  /* ---- Live target remote: the phone on the scope sends its screen and state here, another device signed in to the
     same account watches and sends taps back. Kept in memory only; nothing is saved. ---- */
  // a camera phone's location, so an iPad without GPS can get the weather (2.47.7): only numbers pass through
  const geoOf = (st) => { const g = st && st.geo; if (!g || !isFinite(g.lat) || !isFinite(g.lon) || Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180) return null;
    return { lat: +(+g.lat).toFixed(5), lon: +(+g.lon).toFixed(5), acc: isFinite(g.acc) ? Math.round(g.acc) : null, at: isFinite(g.at) ? +g.at : 0 }; };
  if (p === "/api/remote" && method === "GET") {
    const t = now();
    return send(res, 200, { sessions: [...REMOTE.values()].filter((r) => r.uid === user.id && t - r.last < 20000).map((r) => ({ id: r.id, device: r.device, role: r.role, started: r.created, watching: t - r.watchSeen < 15000, alive: t - r.last < 6000, standby: !!(r.state && r.state.standby), geo: geoOf(r.state) })) });
  }
  if (p === "/api/remote" && method === "POST") {
    const b = await readJson(req);
    const mine = [...REMOTE.values()].filter((r) => r.uid === user.id).sort((a, c) => a.last - c.last);
    while (mine.length >= 3) remoteEnd(mine.shift().id);
    const id = crypto.randomUUID(), t = now();
    // role "camera" (2.37): a phone waiting to be the camera for a Live target started on another device (an iPad)
    REMOTE.set(id, { id, uid: user.id, device: String(b.device || "Phone").slice(0, 40), role: b.role === "camera" ? "camera" : "", created: t, last: t, seq: 0, frame: null, state: null, cmds: [], waiters: new Set(), watchSeen: 0, result: null });
    return send(res, 200, { id });
  }
  m = /^\/api\/remote\/([0-9a-f-]{36})(\/push|\/wait|\/frame|\/cmd|\/result)?$/.exec(p);
  if (m) {
    const r = REMOTE.get(m[1]);
    if (!r || r.uid !== user.id) {
      if (m[2] === "/wait") return send(res, 200, { ended: true });
      throw new HttpError(404, "That Live target isn't running any more.");
    }
    const t = now();
    if (m[2] === "/push" && method === "POST") {
      const b = await readJson(req, 3 * 1024 * 1024);
      const mm = /^data:image\/jpeg;base64,(.+)$/.exec(b.frame || "");
      if (mm) r.frame = Buffer.from(mm[1], "base64");
      if (b.state && typeof b.state === "object") r.state = b.state;
      r.last = t; r.seq++;
      for (const w of r.waiters) w(); r.waiters.clear();
      const cmds = r.cmds; r.cmds = [];
      return send(res, 200, { cmds, watching: t - r.watchSeen < 15000 });
    }
    if (m[2] === "/wait" && method === "GET") {
      r.watchSeen = t;
      const since = Number(url.searchParams.get("since")) || 0;
      const reply = () => { const x = REMOTE.get(r.id); if (!x) return send(res, 200, { ended: true }); send(res, 200, { seq: x.seq, state: x.state, alive: now() - x.last < 6000, hasFrame: !!x.frame }); };
      if (r.seq > since) return reply();
      let done = false;
      const fin = () => { if (done) return; done = true; clearTimeout(timer); r.waiters.delete(fin); reply(); };
      const timer = setTimeout(fin, 12000);
      r.waiters.add(fin); req.on("close", () => { if (!done) { done = true; clearTimeout(timer); r.waiters.delete(fin); } });
      return;
    }
    // the camera phone hands the finished target (picture and marks) to the device that started it, which saves it
    if (m[2] === "/result" && method === "POST") { const b = await readJson(req, 16 * 1024 * 1024); r.result = { data: String(b.data || ""), w: Number(b.w) || 0, h: Number(b.h) || 0, M: b.M || null, tok: String(b.tok || "") }; return send(res, 200, { ok: true }); }
    if (m[2] === "/result" && method === "GET") { r.watchSeen = t; if (!r.result) throw new HttpError(404, "Nothing to save yet."); return send(res, 200, r.result); }
    if (m[2] === "/frame" && method === "GET") {
      r.watchSeen = t;
      if (!r.frame) throw new HttpError(404, "No picture yet.");
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": r.frame.length, "Cache-Control": "no-store", ...SECURITY_HEADERS });
      return res.end(r.frame);
    }
    if (m[2] === "/cmd" && method === "POST") {
      const b = await readJson(req);
      if (typeof b.cmd !== "string" || b.cmd.length > 40) throw new HttpError(400, "Bad command.");
      r.watchSeen = t;
      if (r.cmds.length < 30) r.cmds.push({ cmd: b.cmd, id: typeof b.id === "string" ? b.id.slice(0, 40) : undefined, k: typeof b.k === "string" ? b.k.slice(0, 20) : undefined, v: typeof b.v === "boolean" ? b.v : typeof b.v === "string" || typeof b.v === "number" ? String(b.v).slice(0, 80) : undefined, u: Number(b.u), w: Number(b.w),
        // starting a session from another device (2.37): who started it, its setup, and the answer to a save
        ...(b.cmd === "start" ? { host: String(b.host || "").slice(0, 40), cfg: b.cfg && typeof b.cfg === "object" ? b.cfg : {} } : {}), ...(b.cmd === "saved" ? { ok: !!b.ok, tok: String(b.tok || "").slice(0, 40) } : {}) });
      return send(res, 200, { ok: true });
    }
    if (!m[2] && method === "DELETE") { remoteEnd(r.id); return send(res, 200, { ok: true }); }
  }

  /* ---- Live target pictures saved without a load or trip: kept as trip photos with no trip yet, so they're in
     backups and can be moved into a range trip (or a load's ladder) later ---- */
  if (p === "/api/live" && method === "GET") {
    const rows = q("SELECT id, caption, w, h, measure, created_at FROM trip_photos WHERE owner_id=? AND trip_id='' ORDER BY created_at DESC").all(user.id);
    return send(res, 200, { photos: rows.map((r) => ({ id: r.id, caption: r.caption, w: r.w, h: r.h, measure: parseMeasure(r.measure), created: r.created_at, url: `/api/photos/${r.id}` })) });
  }
  if (p === "/api/live" && method === "POST") {
    const body = await readJson(req, 15 * 1024 * 1024);
    const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || "");
    if (!mm) throw new HttpError(400, "That isn't a JPEG, PNG or WebP image.");
    let mtext = null;
    if (body.measure != null) {
      if (typeof body.measure !== "object" || Array.isArray(body.measure)) throw new HttpError(400, "Bad measurement.");
      mtext = JSON.stringify(body.measure);
      if (mtext.length > 50000) throw new HttpError(400, "That measurement has too many marks.");
    }
    const { pid, have } = photoId(user, body.pid); if (have) return send(res, 200, have);
    needRoom(user, Math.floor(mm[2].length * 3 / 4));
    const file = `${pid}.${mm[1] === "jpeg" ? "jpg" : mm[1]}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), Buffer.from(mm[2], "base64"));
    const at = Number(body.created) > 0 && Number(body.created) <= now() ? Math.round(Number(body.created)) : now();
    q("INSERT INTO trip_photos(id,trip_id,owner_id,caption,file,w,h,measure,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(pid, "", user.id, String(body.caption || "").slice(0, 500), file, body.w | 0 || null, body.h | 0 || null, mtext, at);
    return send(res, 200, { photo: { id: pid, caption: String(body.caption || "").slice(0, 500), w: body.w | 0 || null, h: body.h | 0 || null, measure: body.measure || null, created: at, url: `/api/photos/${pid}` } });
  }
  m = /^\/api\/live\/([^/]+)\/move$/.exec(p);
  if (m && method === "POST") {
    const ph = q("SELECT * FROM trip_photos WHERE id=? AND owner_id=? AND trip_id=''").get(m[1], user.id);
    const b = await readJson(req);
    // asked again because the first answer never arrived: it's already there (2.55.81)
    if (!ph) { const dn = b.tripId ? q("SELECT * FROM trip_photos WHERE id=? AND owner_id=? AND trip_id=?").get(m[1], user.id, String(b.tripId)) : b.loadId ? q("SELECT * FROM photos WHERE id=? AND owner_id=? AND load_id=?").get(m[1], user.id, String(b.loadId)) : null;
      if (dn) return send(res, 200, { photo: { id: dn.id, caption: dn.caption, w: dn.w, h: dn.h, measure: parseMeasure(dn.measure), ladderId: dn.ladder_id || null, url: `/api/photos/${dn.id}` } }); }
    if (!ph) throw new HttpError(404, "That saved Live target wasn't found. It may have been moved already.");
    if (b.tripId && ID_RE.test(String(b.tripId))) {
      q("UPDATE trip_photos SET trip_id=? WHERE id=?").run(String(b.tripId), ph.id);
      return send(res, 200, { photo: { id: ph.id, caption: ph.caption, w: ph.w, h: ph.h, measure: parseMeasure(ph.measure), url: `/api/photos/${ph.id}` } });
    }
    if (b.loadId) {
      const L = q("SELECT id FROM loads WHERE id=? AND owner_id=?").get(String(b.loadId), user.id);
      if (!L) throw new HttpError(404, "That load wasn't found.");
      const lad = ladderIdOf(b.ladderId);
      q("INSERT INTO photos(id,load_id,owner_id,caption,file,w,h,measure,ladder_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(ph.id, L.id, user.id, ph.caption, ph.file, ph.w, ph.h, ph.measure, lad, ph.created_at);
      q("DELETE FROM trip_photos WHERE id=?").run(ph.id);
      return send(res, 200, { photo: { id: ph.id, caption: ph.caption, w: ph.w, h: ph.h, measure: parseMeasure(ph.measure), ladderId: lad, url: `/api/photos/${ph.id}` } });
    }
    throw new HttpError(400, "Pick a range trip or a load.");
  }
  m = /^\/api\/photos\/([^/]+)$/.exec(p);
  if (m) {
    let ph = q("SELECT * FROM photos WHERE id=?").get(m[1]), table = "photos", access = null;
    if (ph) access = canRead(user, ph.load_id);
    else { ph = q("SELECT * FROM trip_photos WHERE id=? AND owner_id=?").get(m[1], user.id); table = "trip_photos"; if (ph) access = "owner"; }
    if (!ph) { const tp = q("SELECT * FROM trip_photos WHERE id=?").get(m[1]);
      if (tp && tp.trip_id) { const sr = q("SELECT s.* FROM item_shares s JOIN users u ON u.id=s.owner_id WHERE u.disabled=0 AND s.owner_id=? AND s.kind='trip' AND s.item_id=?").get(tp.owner_id, tp.trip_id);
        if (sr && shareSees(shareRow(sr), user.id)) { if (method !== "GET") throw new HttpError(403, "Only the owner can change this photo."); ph = tp; table = "trip_photos"; access = "shared"; } } }
    if (!ph) { const g = q("SELECT * FROM gun_photos WHERE id=? AND owner_id=?").get(m[1], user.id); if (g) { if (method !== "GET") throw new HttpError(400, "Use the gun photo controls for this one."); ph = g; table = "gun_photos"; access = "shared"; } }
    if (!ph) { const b = q("SELECT * FROM box_photos WHERE id=?").get(m[1]); if (b && (b.owner_id === user.id || ((shareBoxPhotos() || user.is_admin) && (b.cat_item || (b.ammo_id && q("SELECT 1 AS ok FROM shared_ammo WHERE id=? AND owner_id IS ?").get(b.ammo_id, b.owner_id)))))) { if (method !== "GET") throw new HttpError(400, "Use the box photo controls for this one."); ph = b; table = "box_photos"; access = "shared"; } }
    if (!ph || !access) throw new HttpError(404, "Photo not found.");
    if (method === "GET") {
      const fp = path.join(PHOTO_DIR, path.basename(ph.file));
      if (!fs.existsSync(fp)) throw new HttpError(404, "Photo file is missing.");
      const ext = path.extname(fp).slice(1);
      res.writeHead(200, { "Content-Type": ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg", "Cache-Control": "private, max-age=86400", ...SECURITY_HEADERS });
      return sendFile(fp, res);
    }
    if (access !== "owner") throw new HttpError(403, "Only the owner can change this photo.");
    if (method === "PATCH") {
      const b = await readJson(req);
      if ("caption" in b) q(`UPDATE ${table} SET caption=? WHERE id=?`).run(String(b.caption || "").slice(0, 500), ph.id);
      if ("ladderId" in b && table === "photos") q("UPDATE photos SET ladder_id=? WHERE id=?").run(ladderIdOf(b.ladderId), ph.id);
      if ("measure" in b) {
        let mtext = null;
        if (b.measure != null) {
          if (typeof b.measure !== "object" || Array.isArray(b.measure)) throw new HttpError(400, "Bad measurement.");
          mtext = JSON.stringify(b.measure);
          if (mtext.length > 50000) throw new HttpError(400, "That measurement has too many marks.");
        }
        q(`UPDATE ${table} SET measure=? WHERE id=?`).run(mtext, ph.id);
      }
      return send(res, 200, { ok: true });
    }
    if (method === "DELETE") { TRASH.dropFiles(user.id, table, [ph], await isSpare(req, url)); return send(res, 200, { ok: true }); }
  }

  /* ---- undelete (2.55.89): what you've deleted, to bring back or remove for good ---- */
  if (p === "/api/trash" && method === "GET") { res.setHeader("Cache-Control", "no-store"); return send(res, 200, TRASH.list(user.id)); }
  if (p === "/api/trash" && method === "DELETE") { TRASH.empty(user.id); return send(res, 200, TRASH.list(user.id)); }
  m = /^\/api\/trash\/([0-9a-f-]{36})(?:\/(restore|photo))?$/.exec(p);
  if (m) {
    if (m[2] === "photo" && method === "GET") {
      const fp = TRASH.photo(user.id, m[1]); if (!fp) throw new HttpError(404, "Photo not found.");
      const ext = path.extname(fp).slice(1);
      res.writeHead(200, { "Content-Type": ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      return sendFile(fp, res);
    }
    if (m[2] === "restore" && method === "POST") { TRASH.restore(user.id, m[1]); return send(res, 200, TRASH.list(user.id)); }
    if (!m[2] && method === "DELETE") { TRASH.remove(user.id, m[1]); return send(res, 200, TRASH.list(user.id)); }
  }

  /* ---- admin ---- */
  if (p.startsWith("/api/admin/")) {
    if (!user.is_admin) throw new HttpError(403, "Admins only.");
    if (p === "/api/admin/backups") {
      if (method === "POST") { const r = makeBackup(); if (!r.ok) throw new HttpError(500, "Backup failed: " + r.error); }
      return send(res, 200, { backups: listBackups(), keep: BACKUP_KEEP, hour: BACKUP_HOUR, lastError: lastBackupError });
    }
    /* ---- the whole site in one file (2.35): download it, or bring it back on a fresh install ---- */
    // the whole site holds everyone's data and passwords: the super admin's job (2.42.7)
    if ((p.startsWith("/api/admin/site-backup") || p.startsWith("/api/admin/site-restore") || p.startsWith("/api/admin/backup-")) && !isSuper(user)) throw new HttpError(403, "Only the super admin can download or restore the whole site.");
    if (p === "/api/admin/site-backup" && method === "GET") return send(res, 200, siteInfo());
    // the optional backup passphrase: only the key made from it is kept
    if (p === "/api/admin/backup-crypt") {
      if (method === "PUT") {
        const b = await readJson(req), pass = String(b.passphrase || "");
        if (pass.length < 12) throw new HttpError(400, "Use at least 12 characters. A few words with spaces works well.");
        const salt = crypto.randomBytes(16);
        setSetting("backupCrypt", { salt: salt.toString("base64"), key: encKey(pass, salt).toString("base64"), set: now() });
        console.log(`Site backups now encrypted (passphrase set by "${user.username}").`);
      }
      if (method === "DELETE") { setSetting("backupCrypt", null); console.log(`Site backup encryption turned off by "${user.username}".`); }
      const c = backupCrypt();
      return send(res, 200, { on: !!c, set: c ? c.set : null });
    }
    // the backup key for scheduled downloads: shown once when it's made, then only its hash is kept
    if (p === "/api/admin/backup-key") {
      if (method === "GET") { const k = getSetting("backupKey", null); return send(res, 200, { on: !!(k && k.hash), created: k ? k.created : null, lastUsed: k ? getSetting("backupKeyUsed", null) : null }); }
      if (method === "POST") {
        const key = "rbk_" + crypto.randomBytes(30).toString("base64url");
        setSetting("backupKey", { hash: sha256hex(key), created: now() }); setSetting("backupKeyUsed", null);
        console.log(`New backup key made by "${user.username}".`);
        return send(res, 200, { key });
      }
      if (method === "DELETE") { setSetting("backupKey", null); setSetting("backupKeyUsed", null); console.log(`Backup key turned off by "${user.username}".`); return send(res, 200, { on: false }); }
    }
    if (p === "/api/admin/site-backup.tar.gz" && method === "GET") return sendSiteBackup(res);
    if (p === "/api/admin/site-restore/start" && method === "POST") {
      const inf = siteInfo(); if (!inf.fresh) throw new HttpError(409, inf.why);
      const id = crypto.randomBytes(8).toString("hex"), dir = path.join(DATA_DIR, ".restore-" + id);
      for (const n of fs.readdirSync(DATA_DIR)) if (/^\.restore-/.test(n)) fs.rmSync(path.join(DATA_DIR, n), { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "upload"), "");
      return send(res, 200, { id, chunk: RESTORE_CHUNK });
    }
    {const mr = /^\/api\/admin\/site-restore\/([0-9a-f]{16})\/(chunk|finish|cancel)$/.exec(p);
    if (mr && method === "POST") {
      const dir = path.join(DATA_DIR, ".restore-" + mr[1]), up = path.join(dir, "upload");
      if (!fs.existsSync(up)) throw new HttpError(404, "That upload isn't here any more. Start again.");
      if (mr[2] === "cancel") { fs.rmSync(dir, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
      if (mr[2] === "chunk") {
        const off = Number(url.searchParams.get("off")), have = fs.statSync(up).size;
        if (off !== have) return send(res, 409, { error: "Out of order.", have });
        const buf = await readBody(req, RESTORE_CHUNK + 1024);
        fs.appendFileSync(up, buf); return send(res, 200, { have: have + buf.length });
      }
      const b = await readJson(req).catch(() => ({}));
      // a missing or wrong passphrase keeps the upload, so it can be tried again without sending the file again
      let keep = false;
      try { const r = siteRestore(dir, user, b && b.passphrase ? String(b.passphrase) : ""); return send(res, 200, r); }
      catch (e) { keep = e instanceof HttpError && e.status === 422; throw e; }
      finally { if (!keep) fs.rmSync(dir, { recursive: true, force: true }); }
    }}
    if (p === "/api/admin/settings") {
      if (method === "PUT") { const b = await readJson(req); if ("guestEnabled" in b) setSetting("guestEnabled", !!b.guestEnabled); if ("shareAmmo" in b) setSetting("shareAmmo", !!b.shareAmmo);
        if ("quotaMB" in b) { const v = b.quotaMB === "" || b.quotaMB == null ? 0 : Number(b.quotaMB); if (!(v >= 0 && v <= 10000000)) throw new HttpError(400, "Enter a number of MB, or leave it blank for no limit."); setSetting("quotaMB", Math.round(v)); }
        if ("trashDays" in b) { const v = Number(b.trashDays); if (!Number.isInteger(v) || v < TRASH.MIN_DAYS || v > TRASH.MAX_DAYS) throw new HttpError(400, `Enter a whole number of days, from ${TRASH.MIN_DAYS} to ${TRASH.MAX_DAYS}.`); setSetting("trashDays", v); TRASH.expire(); } }
      return send(res, 200, { guestEnabled: !!getSetting("guestEnabled", false), shareAmmo: shareBoxPhotos(), quotaMB: serverQuotaMB(), trashDays: TRASH.days() });
    }
    if (p === "/api/admin/super" && method === "POST") {
      if (!isSuper(user)) throw new HttpError(403, "Only the super admin can hand that role on.");
      const b = await readJson(req), to = q("SELECT * FROM users WHERE id=?").get(Number(b.id));
      if (!to || !to.is_admin || to.disabled) throw new HttpError(400, "Pick another admin whose account is turned on.");
      if (to.id === user.id) return send(res, 200, { superId: user.id });
      setSetting("superAdmin", to.id);
      console.log(`Super admin handed from "${user.username}" to "${to.username}".`);
      return send(res, 200, { superId: to.id });
    }
    if (p === "/api/admin/users" && method === "GET") {
      const sid = superId();
      const rows = q(`SELECT u.*,
                        (SELECT COUNT(*) FROM loads l WHERE l.owner_id=u.id) AS loads
                      FROM users u ORDER BY u.username COLLATE NOCASE`).all();
      const usage = allUsage();
      return send(res, 200, { quotaMB: serverQuotaMB(), users: rows.map((r) => ({ ...(HOSTED ? { email: r.email || "", emailVerified: !!r.email_verified, free: !!r.free_account, account: HOSTED_KIT.accountState(r, HCFG) } : {}), used: usage.get(r.id) || 0, quota: r.quota_mb == null ? null : r.quota_mb, limit: userLimit(r.id), id: r.id, username: r.username, name: r.display_name, nickname: (r.nickname || "").trim(), isAdmin: !!r.is_admin, mustChange: !!r.must_change, disabled: !!r.disabled, createdAt: r.created_at, lastLogin: r.last_login, loads: r.loads, isMe: r.id === user.id, isSuper: r.id === sid })), meSuper: user.id === sid });
    }
    if (p === "/api/admin/users" && method === "POST") {
      const b = await readJson(req);
      const username = String(b.username || "").trim();
      if (!/^[A-Za-z0-9._@-]{2,40}$/.test(username)) throw new HttpError(400, "Usernames are 2–40 characters: letters, numbers, dot, dash, underscore or @.");
      if (q("SELECT 1 AS ok FROM users WHERE username=?").get(username)) throw new HttpError(409, "That username is already taken.");
      const pw = b.password ? String(b.password) : tempPassword();
      const prob = passwordProblem(pw); if (prob) throw new HttpError(400, prob);
      const info = q("INSERT INTO users(username,display_name,pass,is_admin,must_change,created_at,free_account) VALUES(?,?,?,?,1,?,?)")
        .run(username, String(b.name || username).trim().slice(0, 80), hashPassword(pw), b.isAdmin ? 1 : 0, now(), HOSTED && b.free ? 1 : null);
      return send(res, 200, { id: Number(info.lastInsertRowid), username, tempPassword: pw });
    }
    const ax = /^\/api\/admin\/users\/(\d+)\/export\.(xlsx|pdf|zip)$/.exec(p);
    if (ax && method === "GET") {
      if (+ax[1] === superId() && !isSuper(user)) throw new HttpError(403, "Only the super admin can download the super admin's data.");
      return sendExport(res, +ax[1], ax[2]);
    }
    m = /^\/api\/admin\/users\/(\d+)(\/reset-password)?$/.exec(p);
    if (m) {
      const id = +m[1];
      const target = q("SELECT * FROM users WHERE id=?").get(id);
      if (!target) throw new HttpError(404, "User not found.");
      const otherAdmins = q("SELECT COUNT(*) AS n FROM users WHERE is_admin=1 AND disabled=0 AND id<>?").get(id).n;
      const targetSuper = id === superId();
      if (targetSuper && !isSuper(user)) throw new HttpError(403, "That's the super admin's account. Only they can change it.");
      if (m[2] && method === "POST") {
        const b = await readJson(req);
        const pw = b.password ? String(b.password) : tempPassword();
        const prob = passwordProblem(pw); if (prob) throw new HttpError(400, prob);
        q("UPDATE users SET pass=?, must_change=1 WHERE id=?").run(hashPassword(pw), id);
        dropTokens(id);
        q("DELETE FROM sessions WHERE user_id=?").run(id);
        return send(res, 200, { tempPassword: pw });
      }
      if (!m[2] && method === "PATCH") {
        const b = await readJson(req);
        if ("isAdmin" in b) {
          if (!b.isAdmin && targetSuper) throw new HttpError(400, "You're the super admin. Hand that on to another admin first, then remove your admin.");
          if (!b.isAdmin && target.is_admin && !otherAdmins) throw new HttpError(400, "There has to be at least one admin.");
          q("UPDATE users SET is_admin=? WHERE id=?").run(b.isAdmin ? 1 : 0, id);
        }
        if ("disabled" in b) {
          if (id === user.id) throw new HttpError(400, "You can't turn off your own account.");
          q("UPDATE users SET disabled=? WHERE id=?").run(b.disabled ? 1 : 0, id);
          if (b.disabled) q("DELETE FROM sessions WHERE user_id=?").run(id);
        }
        if ("free" in b && HOSTED) q("UPDATE users SET free_account=? WHERE id=?").run(b.free ? 1 : null, id);
        if ("name" in b) q("UPDATE users SET display_name=? WHERE id=?").run(String(b.name || "").trim().slice(0, 80), id);
        if ("nickname" in b) q("UPDATE users SET nickname=? WHERE id=?").run(cleanNick(b.nickname) || null, id);
        // storage limit: null = the server's, "none" = no limit, or a number of MB
        if ("quota" in b) { const v = b.quota; let o = null; if (v === "none" || v === -1) o = -1; else if (v != null && v !== "") { o = Math.round(Number(v)); if (!(o >= 1 && o <= 10000000)) throw new HttpError(400, "Enter a number of MB (1 or more)."); }
          q("UPDATE users SET quota_mb=? WHERE id=?").run(o, id); }
        return send(res, 200, { ok: true });
      }
      if (!m[2] && method === "DELETE") {
        if (id === user.id) throw new HttpError(400, "You can't delete your own account.");
        if (target.is_admin && !otherAdmins) throw new HttpError(400, "There has to be at least one admin.");
        try { await stopSubscription(target); }
        catch (e) { throw new HttpError(502, "Stripe didn't answer, so their subscription isn't canceled and the account wasn't deleted. Try again in a minute, or cancel it in Stripe first."); }
        deleteAccount(id);
        return send(res, 200, { ok: true });
      }
    }
  }
  throw new HttpError(404, "Not found.");
}

/* Before an account is deleted (by its owner or an admin): stop its Stripe subscription, so nobody is charged for an
   account that's gone. */
async function stopSubscription(u) {
  if (!HOSTED) return;
  // the one on file, and any other this customer has going (2.56.3: a second one kept charging)
  const ids = new Set(u.stripe_sub && LIVE_SUB.includes(u.sub_status || "") ? [u.stripe_sub] : []);
  if (u.stripe_customer && HCFG.stripe.key) for (const s of await customerSubs(u.stripe_customer)) if (LIVE_SUB.includes(s.status)) ids.add(s.id);
  for (const id of ids) {
    try { await STRIPE.cancelNow(id); }
    catch (e) {
      // Stripe refuses one that's already gone or already canceled on its side: that's fine, there's nothing to stop
      if (!(e.stripeStatus >= 400 && e.stripeStatus < 500)) throw e;
      const gone = await STRIPE.getSub(id).then((s) => s.status === "canceled", (e2) => e2.stripeStatus === 404);
      if (!gone) throw e;
    }
    console.log(`Canceled a Stripe subscription of account ${u.id} before deleting it.`);
  }
}

/* Delete an account with everything in it: its loads, profiles, photos, documents and files. */
function deleteAccount(id) {
  deletePhotoFiles(q("SELECT file FROM photos WHERE owner_id=?").all(id));
  deletePhotoFiles(q("SELECT file FROM trip_photos WHERE owner_id=?").all(id));
  deletePhotoFiles(q("SELECT file FROM gun_photos WHERE owner_id=?").all(id));
  deletePhotoFiles(q("SELECT file FROM vault_docs WHERE owner_id=?").all(id));
  deletePhotoFiles(q("SELECT file FROM gear_files WHERE owner_id=?").all(id));
  // private box photos go with the account; photos of catalog loads and of loads they shared stay for everyone
  const privBox = "owner_id=? AND cat_item IS NULL AND (ammo_id IS NULL OR ammo_id NOT IN (SELECT id FROM shared_ammo))";
  deletePhotoFiles(q("SELECT file FROM box_photos WHERE " + privBox).all(id));
  q("DELETE FROM box_photos WHERE " + privBox).run(id);
  q("UPDATE box_photos SET owner_id=NULL WHERE owner_id=?").run(id);
  q("UPDATE shared_ammo SET owner_id=NULL WHERE owner_id=?").run(id);
  const trashed = TRASH.dropAccount(id);
  q("DELETE FROM users WHERE id=?").run(id);
  deletePhotoFiles(trashed.map((file) => ({ file })));
}

/* ---------------- hosted Range Book (2.54) ---------------- */
const sendEmail = HOSTED_KIT.mailer(HCFG, DATA_DIR);
const STRIPE = HOSTED_KIT.stripe(HCFG);
const cleanEmail = (v) => { const e = String(v || "").trim().toLowerCase(); return e.length <= 120 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(e) ? e : ""; };
// the address emails link to: PUBLIC_URL, or else the address this request came in on
function siteUrl(req) {
  if (HCFG.publicUrl) return HCFG.publicUrl;
  const host = String(req.headers.host || "localhost").replace(/[^A-Za-z0-9.:\[\]-]/g, "");
  return (viaHttps(req) ? "https://" : "http://") + host;
}
// a one-time link for an email (confirm your address, reset your password): only its hash is kept
function makeToken(uid, kind, ms, email) {
  const tok = crypto.randomBytes(24).toString("base64url");
  q("DELETE FROM email_tokens WHERE expires<?").run(now());
  q("INSERT INTO email_tokens(token_hash,user_id,kind,expires,email) VALUES(?,?,?,?,?)").run(sha(tok), uid, kind, now() + ms, String(email || "").toLowerCase());
  return tok;
}
function useToken(tok, kind) {
  if (typeof tok !== "string" || !/^[A-Za-z0-9_-]{20,64}$/.test(tok)) return null;
  const h = sha(tok), r = q("SELECT user_id, expires, email FROM email_tokens WHERE token_hash=? AND kind=?").get(h, kind);
  if (!r) return null;
  q("DELETE FROM email_tokens WHERE token_hash=?").run(h);
  if (r.expires < now()) return null;
  const u = q("SELECT * FROM users WHERE id=? AND disabled=0").get(r.user_id);
  // sent to an address the account no longer has: whoever reads that mailbox may not be its owner any more (2.56.3)
  return u && r.email && r.email === String(u.email || "").toLowerCase() ? u : null;
}
/* Someone who signed up here has their email as their username, and either one signs in. Once a new address is confirmed the
   username follows it (2.56.3): the old address kept signing in, and nobody else could ever sign up with it. */
function nameIsEmail(u) {
  const e = String(u.email || "").toLowerCase();
  if (!e || u.is_admin || !String(u.username).includes("@") || u.username.toLowerCase() === e || !/^[A-Za-z0-9._@-]{2,40}$/.test(e)) return;
  if (!q("SELECT 1 AS x FROM users WHERE id<>? AND (username=? COLLATE NOCASE OR email=? COLLATE NOCASE)").get(u.id, e, e)) q("UPDATE users SET username=? WHERE id=?").run(e, u.id);
}
// links already sent stop working: after the email or the password changes
const dropTokens = (uid) => q("DELETE FROM email_tokens WHERE user_id=?").run(uid);
// how an email starts. A name is whatever somebody typed, so one with a link or a sentence in it is left out
const hello = (u) => { const n = String(u.display_name || "").trim(); return n.length <= 40 && n.split(/\s+/).length <= 4 && /^[\p{L}\p{M}][\p{L}\p{M}' ’-]*\.?$/u.test(n) ? `Hi ${n},` : "Hi,"; };
/* How often emails go out (2.56.3), so Range Book can't be used to pester somebody: at most 3 in 15 minutes and 8 a day to one
   address, and 5 in 15 minutes and 15 a day for one account. False: too many, nothing sent. */
const MAILS = new Map();
setInterval(() => { const t = now(); for (const [k, a] of MAILS) if (t - a[a.length - 1] > HOSTED_KIT.DAY) MAILS.delete(k); }, 3600000).unref();
function mailRoom(uid, to) {
  const t = now(), L = [["a:" + uid, 5, 15], ["t:" + String(to).toLowerCase(), 3, 8]];
  const seen = L.map(([k, few, many]) => { const a = (MAILS.get(k) || []).filter((x) => t - x < HOSTED_KIT.DAY); return [k, a, a.length < many && a.filter((x) => t - x < 15 * 60000).length < few]; });
  if (seen.some((x) => !x[2])) return false;
  for (const [k, a] of seen) { a.push(t); MAILS.set(k, a); }
  return true;
}
const MAIL_LATER = "That's a lot of emails. Wait 15 minutes, and check your spam folder.";
// true when it was handed to the email service (no name in it: the address may be a stranger's)
async function sendVerifyEmail(req, u) {
  const tok = makeToken(u.id, "verify", 7 * HOSTED_KIT.DAY, u.email);
  return sendEmail(u.email, "Confirm your email for Range Book", `Hi,\n\nWelcome to Range Book. To confirm this is your email address, open this link:\n\n${siteUrl(req)}/?verify=${tok}\n\nThe link works for 7 days. If you didn't sign up for Range Book, you can ignore this email.\n\nRange Book`);
}
/* What an account has paid for (2.56.3). Stripe's messages can arrive late, twice or in the wrong order, and one about an old
   subscription can come after a new one starts. So a message only says "look again": what's saved is what Stripe answers when
   asked. One look at a time per account, so an older answer never lands on a newer one. */
const LIVE_SUB = ["active", "trialing", "past_due"];
const billLine = new Map();
function inLine(uid, fn) {
  const p = (billLine.get(uid) || Promise.resolve()).catch(() => {}).then(fn);
  billLine.set(uid, p); const done = () => { if (billLine.get(uid) === p) billLine.delete(uid); }; p.then(done, done);
  return p;
}
// all of a customer's subscriptions, ended ones too; none if Stripe doesn't know the customer (keys changed from test to live, say)
async function customerSubs(cust) {
  try { const r = await STRIPE.listSubs(cust); return Array.isArray(r.data) ? r.data : []; }
  catch (e) { if (e.stripeStatus === 404 || e.stripeStatus === 400) return []; throw e; }
}
// the one that counts: paid up first, then one Stripe is retrying, then the newest that ended. One never paid for doesn't count.
function bestSub(list) {
  const rank = (s) => (s.status === "active" || s.status === "trialing" ? 2 : s.status === "past_due" ? 1 : 0);
  return list.filter((s) => s && s.id && !/^incomplete/.test(s.status || "")).sort((a, b) => rank(b) - rank(a) || (b.created || 0) - (a.created || 0))[0] || null;
}
function saveSub(u, o, status, at) {
  const live = LIVE_SUB.includes(status), end = HOSTED_KIT.periodEnd(o);
  q(`UPDATE users SET sub_status=?, plan=COALESCE(?, plan), paid_until=COALESCE(?, paid_until), cancel_at=?, stripe_customer=COALESCE(?, stripe_customer),
      stripe_sub=?, sub_event_at=?, lapsed_at=?, lapse_warned=? WHERE id=?`)
    .run(status, HOSTED_KIT.planOf(o, HCFG), end, o.cancel_at_period_end ? end : (o.cancel_at ? o.cancel_at * 1000 : null), o.customer ? String(o.customer.id || o.customer) : null,
      o.id ? String(o.id) : u.stripe_sub, at, live ? null : (u.lapsed_at || (o.ended_at ? o.ended_at * 1000 : at)), live ? null : u.lapse_warned, u.id);
  if (status !== u.sub_status) console.log(`Stripe: account ${u.id} subscription is now ${status}.`);
}
// ask Stripe and save the answer; gives back the account. Throws if Stripe can't be reached.
function refreshBilling(uid) {
  return inLine(uid, async () => {
    const u = q("SELECT * FROM users WHERE id=?").get(uid);
    if (!u || !u.stripe_customer || !HCFG.stripe.key) return u;
    const list = await customerSubs(u.stripe_customer), best = bestSub(list), n = list.filter((s) => LIVE_SUB.includes(s.status)).length;
    if (n > 1) console.warn(`Account ${uid} has ${n} subscriptions going at Stripe (${u.stripe_customer}). Cancel the extra one there.`);
    if (best) saveSub(u, best, String(best.status), now());
    return q("SELECT * FROM users WHERE id=?").get(uid);
  });
}
/* Stripe's messages. Each is checked against STRIPE_WEBHOOK_SECRET. The account is found by the Range Book id put on the
   subscription at checkout, or by the Stripe customer. If Stripe can't be asked just then, it's told to send the message again. */
async function stripeWebhook(req, res) {
  const raw = await readBody(req, 1024 * 1024);
  if (!HOSTED_KIT.verifyWebhook(raw, req.headers["stripe-signature"], HCFG.stripe.webhookSecret)) throw new HttpError(400, "Bad signature.");
  let ev; try { ev = JSON.parse(raw.toString("utf8")); } catch { throw new HttpError(400, "Bad JSON."); }
  const o = (ev.data && ev.data.object) || {}, checkout = ev.type === "checkout.session.completed";
  if (!checkout && !/^customer\.subscription\.(created|updated|deleted|paused|resumed)$/.test(ev.type)) return send(res, 200, { ok: true });
  const byId = (v) => (/^\d+$/.test(String(v || "")) ? q("SELECT * FROM users WHERE id=?").get(+v) : null);
  const u = byId(checkout && o.client_reference_id) || byId(o.metadata && o.metadata.rangebook_user) || (o.customer ? q("SELECT * FROM users WHERE stripe_customer=?").get(String(o.customer)) : null);
  if (!u) { console.warn(`Stripe ${ev.type} for a customer Range Book doesn't know (${o.customer}).`); return send(res, 200, { ok: true }); }
  if (o.customer) {
    // a second Stripe customer for the same account: keep the one that's paying
    if (u.stripe_customer && u.stripe_customer !== String(o.customer) && LIVE_SUB.includes(u.sub_status || "") && !LIVE_SUB.includes(String(o.status || "")) && !checkout) return send(res, 200, { ok: true });
    q("UPDATE users SET stripe_customer=? WHERE id=?").run(String(o.customer), u.id);
  }
  let asked = false;
  if (HCFG.stripe.key) {
    try { await refreshBilling(u.id); asked = true; }
    catch (e) { console.error(`Stripe ${ev.type}, account ${u.id}: ${e.message}`); if (e.stripeStatus !== 401 && e.stripeStatus !== 403) throw new HttpError(503, "Couldn't check with Stripe. Please send this again."); }
  }
  // no key that may ask (testing, or a limited key): go by the message itself, newest wins
  if (!asked && !checkout && !/^incomplete/.test(o.status || "")) await inLine(u.id, async () => {
    const w = q("SELECT * FROM users WHERE id=?").get(u.id), at = (ev.created || 0) * 1000, status = ev.type === "customer.subscription.deleted" ? "canceled" : String(o.status || "");
    if (w && !(w.sub_event_at && at && at < w.sub_event_at) && !(w.stripe_sub && o.id && w.stripe_sub !== o.id && !LIVE_SUB.includes(status))) saveSub(w, o, status, at || now());
  });
  return send(res, 200, { ok: true });
}
/* Several times a day on a hosted Range Book: remind people 3 days before their free trial ends, warn a week before a lapsed
   account is deleted, and (only with AUTO_DELETE_LAPSED=true) delete accounts that lapsed more than DELETE_DAYS ago. Nobody
   is deleted without a warning that really went out at least 7 days before (2.56.3), or without asking Stripe first. Once a
   day everyone who has subscribed is checked with Stripe, in case a message from it never arrived.
   Sign-ups whose email was never confirmed are deleted once the 7-day link has run out, so nobody can hold on to someone
   else's email address. They could never be used, so nothing is lost; one that ever reached Stripe is kept. */
let billedAt = 0;
async function hostedDaily() {
  if (!HOSTED) return;
  const t = now(), DAY = HOSTED_KIT.DAY, day = (ms) => new Date(ms).toDateString();
  for (const u of q("SELECT id, email FROM users WHERE unconfirmed_signup=1 AND email_verified=0 AND is_admin=0 AND stripe_customer IS NULL AND created_at<?").all(t - 7 * DAY)) {
    try { deleteAccount(u.id); console.log(`Deleted account ${u.id}: signed up more than 7 days ago and never confirmed its email.`); }
    catch (e) { console.error(`Unconfirmed sign-up cleanup, account ${u.id}: ${e.message}`); }
  }
  const ask = HCFG.stripe.key && t - billedAt > 20 * 3600000; if (ask) billedAt = t;
  for (const u0 of q("SELECT * FROM users WHERE is_admin=0").all()) {
    let u = u0;
    try {
      if (ask && u.stripe_customer) { try { u = await refreshBilling(u.id) || u; } catch (e) { console.error(`Stripe check, account ${u.id}: ${e.message}`); } }
      const st = HOSTED_KIT.accountState(u, HCFG, t);
      if (st.state === "trial" && st.until - t < 3 * DAY && !u.trial_warned && u.email && u.email_verified) {
        if (await sendEmail(u.email, "Your Range Book free trial ends soon", `${hello(u)}\n\nYour free Range Book trial ends on ${day(st.until)}. To keep adding to it, subscribe in More › Account › Subscription (${HCFG.priceYearLabel} or ${HCFG.priceMonthLabel}).\n\nIf you don't, nothing is lost straight away: you can still look at and download everything for ${HCFG.deleteDays} days.\n\nRange Book`))
          q("UPDATE users SET trial_warned=1 WHERE id=?").run(u.id);
      }
      if (st.state !== "lapsed") continue;
      // when the warning went out (older versions only noted that one was tried: that doesn't count)
      const warned = u.lapse_warned > 1 ? u.lapse_warned : 0;
      if (st.deleteAt - t < 7 * DAY && !warned && u.email && u.email_verified) {
        if (await sendEmail(u.email, "Your Range Book account will be deleted soon", `${hello(u)}\n\nYour Range Book subscription ended, and your account and everything in it will be deleted on ${day(Math.max(st.deleteAt, t + 7 * DAY))}.\n\nTo keep it, renew in More › Account › Subscription. To keep a copy instead, sign in and use More › Account › Download backup; it can be imported into any Range Book, including one you run yourself.\n\nRange Book`))
          q("UPDATE users SET lapse_warned=? WHERE id=?").run(now(), u.id);
        else console.error(`The warning for lapsed account ${u.id} couldn't be sent, so it's kept.`);
        continue;
      }
      if (st.deleteAt < t) {
        if (!HCFG.autoDelete) { console.log(`Lapsed account ${u.id} is past its delete date (AUTO_DELETE_LAPSED is off, so it's kept).`); continue; }
        if (!warned) { console.log(`Lapsed account ${u.id} is past its delete date, but has no confirmed email to warn, so it's kept.`); continue; }
        if (t - warned < 7 * DAY) continue;
        // the last look before it's gone for good: with Stripe, and at the account as it is now
        if (u.stripe_customer && HCFG.stripe.key) await refreshBilling(u.id);
        const v = q("SELECT * FROM users WHERE id=?").get(u.id), s2 = v && HOSTED_KIT.accountState(v, HCFG, now());
        if (!v || s2.state !== "lapsed" || s2.deleteAt >= now()) continue;
        deleteAccount(u.id); console.log(`Deleted lapsed account ${u.id} (lapsed ${new Date(st.since).toISOString()}).`);
      }
    } catch (e) { console.error(`Hosted daily check, account ${u.id}: ${e.message}`); }
  }
}
if (HOSTED) {
  // a new hosted Range Book starts with the storage limit and without guest mode or community ammo sharing
  if (getSetting("quotaMB", null) == null) setSetting("quotaMB", HCFG.quotaMB);
  if (getSetting("hostedDefaults", null) == null) { setSetting("guestEnabled", false); setSetting("shareAmmo", false); setSetting("hostedDefaults", true); }
  setTimeout(() => hostedDaily().catch(() => {}), 60000).unref();
  setInterval(() => hostedDaily().catch(() => {}), 6 * 3600000).unref();
  console.log(`Hosted mode: sign-up on, ${HCFG.trialDays}-day trial, ${HCFG.email.provider ? "email via " + HCFG.email.provider : "emails saved in the outbox folder"}, ${STRIPE.configured() ? "Stripe on" : "Stripe not set up"}.`);
}

/* ---------------- static files ---------------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json" };
/* Text files (the app page, scripts, JSON) are sent compressed, about a quarter of the size: the browser unpacks them
   to exactly the same bytes. Each file is packed once and kept in memory until it changes on disk; gzip is ready at
   once, and the smaller brotli copy is made in the background and used from then on. Images are already compressed. */
const PACK = new Set([".html", ".js", ".css", ".json", ".svg", ".webmanifest"]);
const packed = new Map();
function packFile(fp, rel, st, cb) {
  const hit = packed.get(fp);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return cb(null, hit);
  fs.readFile(fp, (err, buf) => {
    if (err) return cb(err);
    // stamp the running version into the page so an open app can tell when the server has a newer one
    if (rel === "/index.html") buf = Buffer.from(buf.toString("utf8").replace("__RB_VERSION__", APP_VERSION));
    const e = { mtime: st.mtimeMs, size: st.size, raw: buf, gz: null, br: null, tag: crypto.createHash("sha1").update(buf).digest("base64url").slice(0, 22) };
    if (PACK.has(path.extname(fp)) && buf.length > 1024) {
      e.gz = zlib.gzipSync(buf, { level: 9 });
      zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }, (e2, br) => { if (!e2) e.br = br; });
    }
    packed.set(fp, e);
    cb(null, e);
  });
}
// a file that goes missing or can't be read partway ends that one answer, not the server
function sendFile(fp, res) { const f = fs.createReadStream(fp); f.on("error", (e) => { console.error(e); res.destroy(); }); f.pipe(res); }
function serveStatic(req, res, url) {
  let rel; try { rel = decodeURIComponent(url.pathname); } catch { rel = "\0"; }
  if (rel.includes("\0")) throw new HttpError(400, "That web address can't be read.");
  if (rel === "/" || !path.extname(rel)) rel = "/index.html";
  const fp = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!fp.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, "Not found");
  fs.stat(fp, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found");
    // the page, its worker and the data files it reads (targets, what's new, the app manifest) are checked on every load,
    // so an update shows up right away; icons and libraries can be kept for an hour
    const fresh = rel === "/index.html" || rel === "/sw.js" || /\.(json|webmanifest)$/.test(rel);
    const head = { "Content-Type": TYPES[path.extname(fp)] || "application/octet-stream", "Cache-Control": fresh ? "no-cache" : "public, max-age=3600", "Last-Modified": st.mtime.toUTCString(), ...SECURITY_HEADERS };
    // nothing changed since the browser's copy: say so instead of sending it again
    const ims = Date.parse(req.headers["if-modified-since"] || "");
    if (rel !== "/index.html" && !isNaN(ims) && Math.floor(st.mtimeMs / 1000) * 1000 <= ims) { res.writeHead(304, head); return res.end(); }
    if (!PACK.has(path.extname(fp)) && rel !== "/index.html") { res.writeHead(200, head); return sendFile(fp, res); }
    packFile(fp, rel, st, (e2, e) => {
      if (e2) return send(res, 500, "Couldn't read the file");
      // the same page as the browser has: say so (2.56.0). Its file time isn't enough, since the version is stamped into it
      head.ETag = `W/"${e.tag}"`;
      if (String(req.headers["if-none-match"] || "").includes(`"${e.tag}"`)) { if (e.gz) head.Vary = "Accept-Encoding"; res.writeHead(304, head); return res.end(); }
      const ae = String(req.headers["accept-encoding"] || "");
      let body = e.raw;
      if (e.br && /\bbr\b/.test(ae)) { body = e.br; head["Content-Encoding"] = "br"; }
      else if (e.gz && /\bgzip\b/.test(ae)) { body = e.gz; head["Content-Encoding"] = "gzip"; }
      if (e.gz) head["Vary"] = "Accept-Encoding";
      head["Content-Length"] = body.length;
      res.writeHead(200, head);
      res.end(req.method === "HEAD" ? undefined : body);
    });
  });
}

/* ---------------- server ---------------- */
firstRun();
// Locked out? Start the container once with RESET_ADMIN_PASSWORD set, sign in, then remove the variable.
if (process.env.RESET_ADMIN_PASSWORD) {
  const prob = passwordProblem(process.env.RESET_ADMIN_PASSWORD);
  const u = q("SELECT id FROM users WHERE username=?").get(ADMIN_USERNAME);
  if (prob) console.log("RESET_ADMIN_PASSWORD ignored: " + prob);
  else if (!u) console.log(`RESET_ADMIN_PASSWORD ignored: no user named "${ADMIN_USERNAME}".`);
  else {
    q("UPDATE users SET pass=?, must_change=1, disabled=0, is_admin=1 WHERE id=?").run(hashPassword(process.env.RESET_ADMIN_PASSWORD), u.id);
    setSetting("superAdmin", u.id); // whoever can restart the server with this setting owns it
    q("DELETE FROM sessions WHERE user_id=?").run(u.id);
    console.log(`Password for "${ADMIN_USERNAME}" was reset from RESET_ADMIN_PASSWORD. Remove that setting now.`);
  }
}
const server = http.createServer(async (req, res) => {
  try {
    // an address that can't be read (just "//", say) gets an answer; outside the try it stopped the whole server (2.55.82)
    let url; try { url = new URL(req.url, "http://localhost"); } catch { throw new HttpError(400, "That web address can't be read."); }
    if (url.pathname === "/healthz") return send(res, 200, "ok");
    if (url.pathname.startsWith("/api/")) {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      res.setHeader("X-RB-Time", String(now())); // so a device whose clock is wrong can put right when its offline changes were made (2.56.12)
      return await api(req, res, url);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
    return serveStatic(req, res, url);
  } catch (e) {
    // the answer had already started, so another can't be sent: cut it off, and the browser sees it isn't complete
    if (res.headersSent) { console.error(e); return res.destroy(); }
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    // the payment service's own errors (hosted.js) carry a status and a message meant for people (2.54)
    if (e && e.public && e.status) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: "Something went wrong on the server." });
  }
});
// last resort: something that failed in the background is written to the log, and doesn't stop the server for everyone
process.on("unhandledRejection", (e) => console.error("Something failed in the background:", e));
/* ---------------- the whole site in one file (2.35) ----------------
   Download: a .tar.gz with site-backup.json, a consistent copy of the database (VACUUM INTO) and every file in the photos
   folder (photos, videos, vault and gear files), streamed so any size works. Restore (only on a fresh install: one account
   and no pictures or files): the file is uploaded in pieces (so it gets through Cloudflare's upload limit), unpacked into a
   folder, checked, and then every table is copied into the open database (columns both have), so the server keeps running.
   It also takes a .zip or a plain .tar of a nightly backup folder (rangebook.db + photos/). What was there before is kept in
   pre-restore-<time>/ in the data folder. */
const RESTORE_CHUNK = Math.max(65536, parseInt(process.env.RESTORE_CHUNK || "", 10) || 32 * 1024 * 1024); // RESTORE_CHUNK: only for testing
const TABLES = () => q("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
function siteInfo() {
  const users = q("SELECT COUNT(*) AS n FROM users").get().n;
  let files = 0, bytes = 0;
  try { for (const f of fs.readdirSync(PHOTO_DIR)) { files++; try { bytes += fs.statSync(path.join(PHOTO_DIR, f)).size; } catch {} } } catch {}
  try { bytes += fs.statSync(path.join(DATA_DIR, "rangebook.db")).size; } catch {}
  const why = users > 1 ? "This Range Book already has " + users + " accounts. Restoring only works on a fresh install (just the account you set it up with, and no pictures or files)." :
    files > 0 ? "This Range Book already has pictures or files. Restoring only works on a fresh install (just the account you set it up with, and no pictures or files)." : "";
  return { fresh: !why, why, users, files, bytes, version: APP_VERSION };
}
function tarHeader(name, size, mtime) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 99), 0, "utf8");
  h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124); h.write(Math.floor(mtime / 1000).toString(8).padStart(11, "0") + "\0", 136);
  h.write("        ", 148); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
  let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
const sha256hex = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
/* Encrypted site backups (2.42.11, optional): with a backup passphrase set, every whole-site download is
   "RBENC" 0x01 + salt(16) + iv(12) + AES-256-GCM(gzipped tar) + tag(16). Only the key derived from the passphrase is
   kept (setting "backupCrypt"), never the passphrase, and Restore the whole site asks for it. */
const ENC_MAGIC = Buffer.from([0x52, 0x42, 0x45, 0x4e, 0x43, 0x01]);
const ENC_KDF = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const encKey = (pass, salt) => crypto.scryptSync(String(pass).normalize("NFC"), salt, 32, ENC_KDF);
function backupCrypt() {
  const c = getSetting("backupCrypt", null);
  return c && c.key && c.salt ? { key: Buffer.from(c.key, "base64"), salt: Buffer.from(c.salt, "base64"), set: c.set } : null;
}
function decryptSiteBackup(buf, pass) {
  if (!pass) throw new HttpError(422, "This backup is encrypted. Enter its backup passphrase, then tap Restore again.");
  if (buf.length < ENC_MAGIC.length + 28 + 16) throw new HttpError(400, "That encrypted backup is cut short.");
  const salt = buf.subarray(6, 22), iv = buf.subarray(22, 34), tag = buf.subarray(buf.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", encKey(pass, salt), iv); d.setAuthTag(tag);
  try { return Buffer.concat([d.update(buf.subarray(34, buf.length - 16)), d.final()]); }
  catch { throw new HttpError(422, "That passphrase doesn't open this backup (or the file is damaged). Check it and tap Restore again."); }
}
// sign-ins and emailed links stay out of backup copies (2.56.11), so putting one back can't bring an old sign-in back to life
const NO_BACKUP = ["sessions", "signed_out", "email_tokens"];
function dropSignIns(file) {
  try { const d = new DatabaseSync(file); try { for (const t of NO_BACKUP) d.exec(`DELETE FROM "${t}"`); } finally { d.close(); } }
  catch (e) { console.error("Leaving sign-ins out of a backup: " + (e.message || e)); } // the backup itself is fine, and restoring it here skips them anyway
}
function sendSiteBackup(res) {
  const tmp = path.join(DATA_DIR, ".site-" + process.pid + "-" + Date.now() + ".db");
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); dropSignIns(tmp);
  const day = localDate(), names = fs.readdirSync(PHOTO_DIR).filter((n) => !n.startsWith("."));
  const info = Buffer.from(JSON.stringify({ app: "Range Book", kind: "site-backup", format: 1, version: APP_VERSION, created: new Date().toISOString(),
    users: q("SELECT COUNT(*) AS n FROM users").get().n, files: names.length }, null, 2));
  const ck = backupCrypt();
  res.writeHead(200, { "Content-Type": ck ? "application/octet-stream" : "application/gzip", "Content-Disposition": `attachment; filename="RangeBook-site-backup-${day}.tar.gz${ck ? ".enc" : ""}"`, "Cache-Control": "no-store", ...SECURITY_HEADERS });
  const gz = zlib.createGzip({ level: 1 });
  if (ck) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", ck.key, iv);
    res.write(Buffer.concat([ENC_MAGIC, ck.salt, iv]));
    gz.pipe(c); c.pipe(res, { end: false }); c.on("end", () => res.end(c.getAuthTag()));
  } else gz.pipe(res);
  const pad = (n) => (n % 512 ? Buffer.alloc(512 - (n % 512)) : null);
  const entries = [["site-backup.json", null], ["rangebook.db", tmp], ...names.map((n) => ["photos/" + n, path.join(PHOTO_DIR, n)])];
  let i = 0, done = false;
  const finish = () => { if (done) return; done = true; try { fs.rmSync(tmp, { force: true }); } catch {} };
  res.on("close", finish);
  const pump = () => {
    while (i < entries.length) {
      const [name, file] = entries[i++];
      let data;
      if (file === null) data = info;
      else { try { data = fs.readFileSync(file); } catch { continue; } }
      gz.write(tarHeader(name, data.length, Date.now())); const ok = gz.write(data); const pd = pad(data.length); if (pd) gz.write(pd);
      if (!ok) { gz.once("drain", pump); return; }
    }
    gz.end(Buffer.alloc(1024)); finish();
  };
  pump();
}
// the files in a .tar(.gz) or .zip, as [name, Buffer] one at a time
function* tarEntries(buf) {
  let o = 0, longName = null;
  while (o + 512 <= buf.length) {
    const h = buf.subarray(o, o + 512); if (h.every((b) => b === 0)) break;
    let name = h.toString("utf8", 0, 100).replace(/\0.*$/s, ""); const prefix = h.toString("utf8", 345, 500).replace(/\0.*$/s, "");
    if (prefix && h.toString("utf8", 257, 262) === "ustar") name = prefix + "/" + name;
    const size = parseInt(h.toString("utf8", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8), type = String.fromCharCode(h[156] || 48);
    const data = buf.subarray(o + 512, o + 512 + size); o += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = data.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (longName) { name = longName; longName = null; }
    if (type === "0" || type === "\0") yield [name, data];
  }
}
function siteRestore(dir, user, pass) {
  SIZE_CACHE.clear();
  const inf = siteInfo(); if (!inf.fresh) throw new HttpError(409, inf.why);
  let buf = fs.readFileSync(path.join(dir, "upload"));
  if (buf.length < 100) throw new HttpError(400, "That file is empty.");
  if (buf.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) buf = decryptSiteBackup(buf, pass);
  let list;
  if (buf[0] === 0x1f && buf[1] === 0x8b) { try { buf = zlib.gunzipSync(buf, { maxOutputLength: 2 ** 31 }); } catch { throw new HttpError(400, "That file couldn't be unpacked."); } }
  if (buf.length >= 512 && buf.toString("utf8", 257, 262) === "ustar") list = [...tarEntries(buf)];
  else if (buf.readUInt32LE(0) === 0x04034b50) { try { const z = backupKit.unzip(buf); list = [...z.keys()].map((n) => [n, z.get(n)]); } catch { throw new HttpError(400, "That .zip couldn't be read."); } }
  else throw new HttpError(400, "That isn't a Range Book site backup. Use the .tar.gz from Download site backup, or a .zip of a nightly backup folder.");
  // the folder the database is in counts as the top (a zipped nightly folder has its date in front)
  const dbe = list.find(([n]) => /(^|\/)rangebook\.db$/.test(n));
  if (!dbe) throw new HttpError(400, "There's no rangebook.db in that file, so it isn't a whole-site backup. (A backup from Account › Download backup is one person's data: import that from Account › Import instead.)");
  const root = dbe[0].slice(0, -"rangebook.db".length);
  const x = path.join(dir, "x"), xp = path.join(x, "photos"); fs.mkdirSync(xp, { recursive: true });
  let nfiles = 0;
  for (const [n, d] of list) {
    if (!n.startsWith(root)) continue; const rel = n.slice(root.length);
    const data = typeof d === "function" ? d() : d;
    if (rel === "rangebook.db") fs.writeFileSync(path.join(x, "rangebook.db"), data);
    else if (/^photos\/[^/]+$/.test(rel)) { const b = path.basename(rel); if (b && !b.startsWith(".") && b !== ".." ) { fs.writeFileSync(path.join(xp, b), data); nfiles++; } }
  }
  buf = null; list = null;
  // check it before touching anything
  let admins = [], nusers = 0;
  try { const bk = new DatabaseSync(path.join(x, "rangebook.db"), { readOnly: true });
    try { nusers = bk.prepare("SELECT COUNT(*) AS n FROM users").get().n; admins = bk.prepare("SELECT username FROM users WHERE is_admin=1 ORDER BY username").all().map((r) => r.username); } finally { bk.close(); } }
  catch { throw new HttpError(400, "The database in that file couldn't be opened, so nothing was changed."); }
  if (!nusers) throw new HttpError(400, "That backup has no accounts in it, so nothing was changed.");
  // keep what's here now
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19), keep = path.join(DATA_DIR, "pre-restore-" + stamp);
  fs.mkdirSync(path.join(keep, "photos"), { recursive: true });
  db.exec(`VACUUM INTO '${path.join(keep, "rangebook.db").replace(/'/g, "''")}'`);
  // copy every table across, in one transaction
  const bkPath = path.join(x, "rangebook.db").replace(/'/g, "''");
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`ATTACH DATABASE '${bkPath}' AS bk`);
  try {
    const theirs = new Set(db.prepare("SELECT name FROM bk.sqlite_master WHERE type='table'").all().map((r) => r.name));
    db.exec("BEGIN");
    try {
      for (const t of TABLES()) {
        db.exec(`DELETE FROM main."${t}"`);
        if (!theirs.has(t) || NO_BACKUP.includes(t)) continue; // everyone signs in again (2.56.11)
        const mine = db.prepare(`PRAGMA main.table_info("${t}")`).all().map((c) => c.name), have = new Set(db.prepare(`PRAGMA bk.table_info("${t}")`).all().map((c) => c.name));
        const cols = mine.filter((c) => have.has(c)).map((c) => `"${c}"`).join(",");
        if (cols) db.exec(`INSERT INTO main."${t}"(${cols}) SELECT ${cols} FROM bk."${t}"`);
      }
      if (theirs.has("sqlite_sequence")) { db.exec("DELETE FROM main.sqlite_sequence"); db.exec("INSERT INTO main.sqlite_sequence SELECT * FROM bk.sqlite_sequence"); }
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw new HttpError(500, "Restoring failed, and nothing was changed: " + (e.message || e)); }
  } finally { try { db.exec("DETACH DATABASE bk"); } catch {} db.exec("PRAGMA foreign_keys = ON"); }
  // the files: what was here goes with the old copy, the backup's go in
  for (const f of fs.readdirSync(PHOTO_DIR)) { try { fs.renameSync(path.join(PHOTO_DIR, f), path.join(keep, "photos", f)); } catch {} }
  for (const f of fs.readdirSync(xp)) { try { fs.renameSync(path.join(xp, f), path.join(PHOTO_DIR, f)); } catch { try { fs.copyFileSync(path.join(xp, f), path.join(PHOTO_DIR, f)); } catch {} } }
  for (const r of [...REMOTE.keys()]) remoteEnd(r);
  console.log(`Site restored by ${user.username}: ${nusers} accounts, ${nfiles} files. The data that was here is in ${path.basename(keep)}/.`);
  return { ok: true, users: nusers, admins, files: nfiles, kept: path.basename(keep) };
}
/* ---------------- nightly backups ----------------
   One folder per day in DATA_DIR/backups: a consistent copy of the database
   (VACUUM INTO) plus the photos (hard links when possible, so they take no extra space). */
let lastBackupError = null;
function localDate(d = new Date()) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function listBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)); } catch {}
  return names.sort().reverse().map((n) => {
    const dir = path.join(BACKUP_DIR, n); let size = 0, photos = 0, at = null;
    try { const st = fs.statSync(path.join(dir, "rangebook.db")); size = st.size; at = st.mtime.toISOString(); } catch {}
    try { photos = fs.readdirSync(path.join(dir, "photos")).length; } catch {}
    return { name: n, at, dbBytes: size, photos };
  }).filter((b) => b.at);
}
function makeBackup() {
  const name = localDate(), dir = path.join(BACKUP_DIR, name), tmp = path.join(BACKUP_DIR, "." + name + "-" + process.pid);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, "photos"), { recursive: true });
    db.exec(`VACUUM INTO '${path.join(tmp, "rangebook.db").replace(/'/g, "''")}'`); dropSignIns(path.join(tmp, "rangebook.db"));
    for (const f of fs.readdirSync(PHOTO_DIR)) {
      const src = path.join(PHOTO_DIR, f), dst = path.join(tmp, "photos", f);
      try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    const all = listBackups();
    for (const b of all.slice(BACKUP_KEEP)) fs.rmSync(path.join(BACKUP_DIR, b.name), { recursive: true, force: true });
    lastBackupError = null;
    console.log(`Backup saved: backups/${name}`);
    return { ok: true, name };
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    lastBackupError = { at: new Date().toISOString(), message: String(e.message || e) };
    console.error("Backup failed:", e);
    return { ok: false, error: lastBackupError.message };
  }
}
function scheduleBackups() {
  if (/^(0|false|no|off)$/i.test(process.env.BACKUPS || "")) { console.log("Nightly backups are turned off."); return; }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (!fs.existsSync(path.join(BACKUP_DIR, localDate(), "rangebook.db"))) makeBackup();
  const next = () => {
    const n = new Date(), t = new Date(n.getFullYear(), n.getMonth(), n.getDate(), BACKUP_HOUR, 0, 0);
    if (t <= n) t.setDate(t.getDate() + 1);
    setTimeout(() => { makeBackup(); next(); }, Math.min(t - n, 2 ** 31 - 1));
  };
  next();
}
scheduleBackups();

server.requestTimeout = 60 * 60 * 1000; // big uploads and the site backup download can take a while
server.listen(PORT, () => {
  console.log(`Range Book ${APP_VERSION} listening on port ${PORT} (data in ${DATA_DIR})`);
  // pack the app page now, so the first visitor already gets the small copy
  const ip = path.join(PUBLIC_DIR, "index.html");
  fs.stat(ip, (err, st) => { if (!err) packFile(ip, "/index.html", st, () => {}); });
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { server.close(); try { db.close(); } catch {} process.exit(0); });
