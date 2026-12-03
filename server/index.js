// Horanimals 25 server: stores the lists, votes and photos in Postgres and
// handles family logins. The website (on Vercel) talks to this over /api.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const COLLECTIONS = ["categories", "entries", "votes", "photos"];
const TOKEN_DAYS = 60;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. On Railway, add it as a variable that points at your Postgres database.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : undefined
});

let JWT_SECRET = null;

function slug(s) {
  return String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/* ---------------------------- database setup ---------------------------- */

async function setup() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      token_version INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS docs (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (collection, id)
    );
    CREATE TABLE IF NOT EXISTS revs (
      collection TEXT PRIMARY KEY,
      rev BIGINT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // The secret that signs login tokens lives in the database, so nobody has to set it by hand.
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv) {
    JWT_SECRET = fromEnv;
  } else {
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ('jwt_secret', $1) ON CONFLICT (key) DO NOTHING",
      [crypto.randomBytes(48).toString("hex")]
    );
    const r = await pool.query("SELECT value FROM settings WHERE key = 'jwt_secret'");
    JWT_SECRET = r.rows[0].value;
  }

  // First boot: copy in the lists that were on the claude.ai version of the site.
  const seeded = await pool.query("SELECT value FROM settings WHERE key = 'seeded'");
  if (!seeded.rows.length) {
    const file = path.join(__dirname, "seed", "seed.json");
    if (fs.existsSync(file)) {
      const seed = JSON.parse(fs.readFileSync(file, "utf8"));
      let n = 0;
      for (const c of COLLECTIONS) {
        for (const [id, data] of Object.entries(seed[c] || {})) {
          await pool.query(
            "INSERT INTO docs (collection, id, data) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            [c, id, data]
          );
          n++;
        }
        await bump(c);
      }
      console.log("Copied in " + n + " saved items from the original site.");
    }
    await pool.query("INSERT INTO settings (key, value) VALUES ('seeded', 'yes') ON CONFLICT DO NOTHING");
  }
}

async function bump(collection) {
  const r = await pool.query(
    "INSERT INTO revs (collection, rev) VALUES ($1, 1) ON CONFLICT (collection) DO UPDATE SET rev = revs.rev + 1 RETURNING rev",
    [collection]
  );
  return Number(r.rows[0].rev);
}

async function revOf(collection) {
  const r = await pool.query("SELECT rev FROM revs WHERE collection = $1", [collection]);
  return r.rows.length ? Number(r.rows[0].rev) : 0;
}

/* --------------------------------- app ---------------------------------- */

const app = express();
app.set("trust proxy", 1);

const allowed = (process.env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: allowed.includes("*") ? true : allowed,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
// Restoring a backup can be big (photos), so that one route reads its own body.
const json15 = express.json({ limit: "15mb" });
app.use((req, res, next) => (req.path === "/api/admin/restore" ? next() : json15(req, res, next)));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function publicUser(u) {
  return { id: u.id, username: u.username, displayName: u.display_name, isAdmin: u.is_admin };
}

function signToken(u) {
  return jwt.sign({ sub: u.id, v: u.token_version }, JWT_SECRET, { expiresIn: TOKEN_DAYS + "d" });
}

const auth = wrap(async (req, res, next) => {
  const h = req.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Please sign in." });
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); } catch (e) {
    return res.status(401).json({ error: "Your sign-in has expired. Please sign in again." });
  }
  const r = await pool.query("SELECT * FROM users WHERE id = $1", [payload.sub]);
  const u = r.rows[0];
  if (!u || u.token_version !== payload.v) return res.status(401).json({ error: "Please sign in again." });
  req.user = u;
  next();
});

function adminOnly(req, res, next) {
  if (!req.user.is_admin) return res.status(403).json({ error: "Only the site admin can do that." });
  next();
}

function checkPassword(pw) {
  if (typeof pw !== "string" || pw.length < 8) return "Passwords need at least 8 characters.";
  if (pw.length > 200) return "That password is too long.";
  return null;
}
function cleanUsername(s) { return String(s || "").toLowerCase().trim(); }
function checkUsername(s) {
  if (!/^[a-z0-9._-]{2,32}$/.test(s)) return "Usernames can use letters, numbers, dots and dashes (2 to 32 characters).";
  return null;
}
function cleanName(s) { return String(s || "").trim().slice(0, 40); }

// Slow down password guessing: 10 wrong tries per address every 15 minutes.
const fails = new Map();
function tooManyFails(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60 * 1000) { fails.delete(ip); return false; }
  return f.count >= 10;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60 * 1000) fails.set(ip, { first: Date.now(), count: 1 });
  else f.count++;
}

app.get("/", (req, res) => res.type("text").send("Horanimals 25 server is running."));
app.get("/api/health", (req, res) => res.json({ ok: true }));

/* ------------------------------ sign in ------------------------------- */

app.get("/api/auth/status", wrap(async (req, res) => {
  const r = await pool.query("SELECT COUNT(*)::int AS n FROM users");
  res.json({ needsSetup: r.rows[0].n === 0 });
}));

// Only works while there are no accounts at all: makes the first (admin) account.
app.post("/api/auth/setup", wrap(async (req, res) => {
  const username = cleanUsername(req.body.username);
  const displayName = cleanName(req.body.displayName);
  const password = req.body.password;
  const err = checkUsername(username) || (!displayName && "Please add your name.") || checkPassword(password);
  if (err) return res.status(400).json({ error: err });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE users IN EXCLUSIVE MODE");
    const c = await client.query("SELECT COUNT(*)::int AS n FROM users");
    if (c.rows[0].n > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "The site is already set up. Please sign in." });
    }
    const hash = await bcrypt.hash(password, 10);
    const r = await client.query(
      "INSERT INTO users (username, display_name, password_hash, is_admin) VALUES ($1, $2, $3, TRUE) RETURNING *",
      [username, displayName, hash]
    );
    await client.query("COMMIT");
    res.json({ token: signToken(r.rows[0]), user: publicUser(r.rows[0]) });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

app.post("/api/auth/login", wrap(async (req, res) => {
  const ip = req.ip;
  if (tooManyFails(ip)) return res.status(429).json({ error: "Too many wrong tries. Please wait 15 minutes." });
  const username = cleanUsername(req.body.username);
  const r = await pool.query("SELECT * FROM users WHERE username = $1", [username]);
  const u = r.rows[0];
  const ok = u && typeof req.body.password === "string" && await bcrypt.compare(req.body.password, u.password_hash);
  if (!ok) {
    noteFail(ip);
    return res.status(401).json({ error: "That username and password don't match." });
  }
  fails.delete(ip);
  res.json({ token: signToken(u), user: publicUser(u) });
}));

app.get("/api/auth/me", auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.post("/api/auth/password", auth, wrap(async (req, res) => {
  const ok = await bcrypt.compare(String(req.body.current || ""), req.user.password_hash);
  if (!ok) return res.status(400).json({ error: "Your current password isn't right." });
  const err = checkPassword(req.body.next);
  if (err) return res.status(400).json({ error: err });
  const hash = await bcrypt.hash(req.body.next, 10);
  const r = await pool.query(
    "UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2 RETURNING *",
    [hash, req.user.id]
  );
  res.json({ token: signToken(r.rows[0]), user: publicUser(r.rows[0]) });
}));

/* --------------------------- family accounts --------------------------- */

app.get("/api/family", auth, wrap(async (req, res) => {
  const r = await pool.query("SELECT * FROM users ORDER BY created_at, id");
  res.json({ users: r.rows.map(publicUser) });
}));

app.post("/api/users", auth, adminOnly, wrap(async (req, res) => {
  const username = cleanUsername(req.body.username);
  const displayName = cleanName(req.body.displayName);
  const err = checkUsername(username) || (!displayName && "Please add their name.") || checkPassword(req.body.password);
  if (err) return res.status(400).json({ error: err });
  if (await nameTaken(pool, displayName, null)) return res.status(409).json({ error: "Someone already goes by that name. Pick a different one so their points stay separate." });
  const hash = await bcrypt.hash(req.body.password, 10);
  try {
    const r = await pool.query(
      "INSERT INTO users (username, display_name, password_hash, is_admin) VALUES ($1, $2, $3, $4) RETURNING *",
      [username, displayName, hash, !!req.body.isAdmin]
    );
    res.json({ user: publicUser(r.rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Someone already has that username." });
    throw e;
  }
}));

/* ------------------------- admin: manage accounts ------------------------ */

// Picks, visits and ballots remember people by their display name (ballots by a
// "slug" of it, like "jim"). These helpers keep that data with the right person
// when someone is renamed or two accounts are combined.

function sameName(a, b) { return !!a && !!b && slug(a) === slug(b); }

async function nameTaken(client, displayName, exceptId) {
  const r = await client.query("SELECT id, display_name FROM users");
  return r.rows.some((u) => String(u.id) !== String(exceptId) && sameName(u.display_name, displayName));
}

async function adminCount(client) {
  const r = await client.query("SELECT COUNT(*)::int AS n FROM users WHERE is_admin");
  return r.rows[0].n;
}

// Moves everything credited to fromName over to toName.
// Ballots: where both people spent points on the same list, toName's points win
// (so nobody ends up over 25 on a list); lists only fromName voted on come across.
async function moveData(client, fromName, toName, preferFrom) {
  const fromId = slug(fromName), toId = slug(toName);
  const changed = new Set();
  const swap = (v) => (sameName(v, fromName) ? toName : v);

  const ents = await client.query("SELECT id, data FROM docs WHERE collection = 'entries'");
  const catOf = {};
  for (const row of ents.rows) {
    const d = row.data;
    catOf[row.id] = d.categoryId;
    let dirty = false;
    if (sameName(d.addedBy, fromName) && d.addedBy !== toName) { d.addedBy = toName; dirty = true; }
    for (const key of ["history", "visits"]) {
      if (!Array.isArray(d[key])) continue;
      for (const h of d[key]) {
        if (h && sameName(h.by, fromName) && h.by !== toName) { h.by = swap(h.by); dirty = true; }
      }
    }
    if (d.debate && typeof d.debate === "object") {
      if (sameName(d.debate.openedBy, fromName) && d.debate.openedBy !== toName) { d.debate.openedBy = toName; dirty = true; }
      if (Array.isArray(d.debate.acked) && d.debate.acked.includes(fromId) && fromId !== toId) {
        d.debate.acked = Array.from(new Set(d.debate.acked.map((v) => (v === fromId ? toId : v))));
        dirty = true;
      }
    }
    if (dirty) {
      await client.query("UPDATE docs SET data = $3, updated_at = now() WHERE collection = $1 AND id = $2", ["entries", row.id, d]);
      changed.add("entries");
    }
  }

  const from = (await client.query("SELECT data FROM docs WHERE collection = 'votes' AND id = $1", [fromId])).rows[0];
  if (fromId === toId) {
    if (from && from.data.name !== toName) {
      await client.query("UPDATE docs SET data = $2, updated_at = now() WHERE collection = 'votes' AND id = $1",
        [toId, Object.assign({}, from.data, { name: toName })]);
      changed.add("votes");
    }
    return changed;
  }
  if (from) {
    const to = (await client.query("SELECT data FROM docs WHERE collection = 'votes' AND id = $1", [toId])).rows[0];
    // "winner" keeps their points on any list both people voted on; the other fills in the rest.
    const toPts = (to && to.data.points) || {}, fromPts = from.data.points || {};
    const [winPts, losePts] = preferFrom ? [fromPts, toPts] : [toPts, fromPts];
    const keep = Object.assign({}, winPts);
    const keptCats = new Set(Object.keys(keep).filter((e) => keep[e] > 0).map((e) => catOf[e] || "?" + e));
    for (const [eid, n] of Object.entries(losePts)) {
      const cat = catOf[eid] || "?" + eid;
      if (!keptCats.has(cat) && !(eid in keep)) keep[eid] = n;
    }
    await client.query(
      `INSERT INTO docs (collection, id, data, updated_at) VALUES ('votes', $1, $2, now())
       ON CONFLICT (collection, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [toId, { name: toName, points: keep, updatedAt: new Date().toISOString() }]
    );
    await client.query("DELETE FROM docs WHERE collection = 'votes' AND id = $1", [fromId]);
    changed.add("votes");
  }
  return changed;
}

// Runs fn inside one database transaction, then tells open pages which lists changed.
async function inTransaction(fn) {
  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE users IN EXCLUSIVE MODE");
    result = await fn(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  for (const c of (result && result.changed) || []) await bump(c);
  return result;
}

class Refusal extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const refuse = (status, msg) => { throw new Refusal(status, msg); };

// Account ids are whole numbers; anything else can't be an account.
app.param("id", (req, res, next, id) => {
  if (req.path.startsWith("/api/users/") && !/^\d{1,9}$/.test(id)) return res.status(404).json({ error: "No such account." });
  next();
});

// Change someone's name, username or admin status.
app.patch("/api/users/:id", auth, adminOnly, wrap(async (req, res) => {
  const out = await inTransaction(async (client) => {
    const u = (await client.query("SELECT * FROM users WHERE id = $1", [req.params.id])).rows[0];
    if (!u) refuse(404, "No such account.");
    const next = { username: u.username, display_name: u.display_name, is_admin: u.is_admin };

    if (req.body.displayName !== undefined) {
      const name = cleanName(req.body.displayName);
      if (!name || !slug(name)) refuse(400, "Please give them a name with at least one letter or number.");
      if (await nameTaken(client, name, u.id)) refuse(409, "Someone else already goes by that name.");
      next.display_name = name;
    }
    if (req.body.username !== undefined) {
      const username = cleanUsername(req.body.username);
      const err = checkUsername(username);
      if (err) refuse(400, err);
      const clash = await client.query("SELECT 1 FROM users WHERE username = $1 AND id <> $2", [username, u.id]);
      if (clash.rows.length) refuse(409, "Someone already has that username.");
      next.username = username;
    }
    if (req.body.isAdmin !== undefined) {
      next.is_admin = !!req.body.isAdmin;
      if (u.is_admin && !next.is_admin && await adminCount(client) <= 1) {
        refuse(400, "Someone has to stay admin. Make another person admin first.");
      }
    }

    const r = await client.query(
      "UPDATE users SET username = $1, display_name = $2, is_admin = $3 WHERE id = $4 RETURNING *",
      [next.username, next.display_name, next.is_admin, u.id]
    );
    const changed = next.display_name !== u.display_name ? await moveData(client, u.display_name, next.display_name) : new Set();
    return { user: r.rows[0], changed };
  });
  res.json({ user: publicUser(out.user) });
}));

// Names that show up on the lists (ballots or "Jim's pick") but have no account,
// for example points carried over from the original version of the site.
async function leftoverNames(db) {
  const users = (await db.query("SELECT display_name FROM users")).rows.map((u) => slug(u.display_name));
  const found = new Map();
  const note = (name, key) => {
    const id = slug(name);
    if (!id || users.includes(id)) return;
    const f = found.get(id) || { name: String(name), ballot: false, points: 0, picks: 0 };
    if (key === "ballot") f.ballot = true; else f[key]++;
    found.set(id, f);
  };
  for (const r of (await db.query("SELECT id, data FROM docs WHERE collection = 'votes'")).rows) {
    note(r.data.name || r.id, "ballot");
    const f = found.get(slug(r.data.name || r.id));
    if (f) f.points = Object.values(r.data.points || {}).reduce((a, n) => a + (Number(n) || 0), 0);
  }
  for (const r of (await db.query("SELECT data FROM docs WHERE collection = 'entries'")).rows) {
    if (r.data.addedBy) note(r.data.addedBy, "picks");
  }
  return Array.from(found.values());
}

app.get("/api/admin/leftover-names", auth, adminOnly, wrap(async (req, res) => {
  res.json({ names: await leftoverNames(pool) });
}));

// Hand a leftover name's picks and points to an account (or erase its points).
app.post("/api/admin/leftover-names/combine", auth, adminOnly, wrap(async (req, res) => {
  const name = String(req.body.name || "");
  const out = await inTransaction(async (client) => {
    const left = (await leftoverNames(client)).find((n) => sameName(n.name, name));
    if (!left) refuse(404, "That name isn't on the lists any more.");
    if (req.body.erase) {
      await client.query("DELETE FROM docs WHERE collection = 'votes' AND id = $1", [slug(left.name)]);
      return { changed: new Set(["votes"]), to: null };
    }
    if (!/^\d{1,9}$/.test(String(req.body.toUserId))) refuse(400, "Pick whose account it should go to.");
    const t = (await client.query("SELECT * FROM users WHERE id = $1", [req.body.toUserId])).rows[0];
    if (!t) refuse(400, "Pick whose account it should go to.");
    const changed = await moveData(client, left.name, t.display_name, !!req.body.preferLeftover);
    return { changed, to: t };
  });
  res.json({ ok: true, to: out.to ? publicUser(out.to) : null });
}));

app.post("/api/users/:id/password", auth, adminOnly, wrap(async (req, res) => {
  const err = checkPassword(req.body.password);
  if (err) return res.status(400).json({ error: err });
  const hash = await bcrypt.hash(req.body.password, 10);
  const r = await pool.query(
    "UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2 RETURNING *",
    [hash, req.params.id]
  );
  if (!r.rows.length) return res.status(404).json({ error: "No such account." });
  res.json({ user: publicUser(r.rows[0]) });
}));

// Remove an account. Body (all optional):
//   moveTo: another account's id — their picks, visits and points go to that person
//   eraseVotes: true — throw away their points instead of leaving them on the lists
app.delete("/api/users/:id", auth, adminOnly, wrap(async (req, res) => {
  if (String(req.user.id) === String(req.params.id)) return res.status(400).json({ error: "You can't remove your own account." });
  const body = req.body || {};
  const out = await inTransaction(async (client) => {
    const u = (await client.query("SELECT * FROM users WHERE id = $1", [req.params.id])).rows[0];
    if (!u) refuse(404, "No such account.");
    if (u.is_admin && await adminCount(client) <= 1) refuse(400, "That's the only admin. Make someone else admin first.");
    let changed = new Set();
    let movedTo = null;
    if (body.moveTo !== undefined && body.moveTo !== null && body.moveTo !== "") {
      const t = (await client.query("SELECT * FROM users WHERE id = $1", [body.moveTo])).rows[0];
      if (!t || String(t.id) === String(u.id)) refuse(400, "Pick someone else to hand their picks and points to.");
      changed = await moveData(client, u.display_name, t.display_name, !!body.preferRemoved);
      movedTo = t;
    } else if (body.eraseVotes) {
      const r = await client.query("DELETE FROM docs WHERE collection = 'votes' AND id = $1", [slug(u.display_name)]);
      if (r.rowCount) changed.add("votes");
    }
    await client.query("DELETE FROM users WHERE id = $1", [u.id]);
    return { changed, movedTo };
  });
  res.json({ ok: true, movedTo: out.movedTo ? publicUser(out.movedTo) : null });
}));

/* ------------------- places: addresses, photos, maps -------------------- */

app.use("/api/places", require("./places")(auth, wrap));

/* ------------------------------- backups -------------------------------- */

const backups = require("./backups")({ pool, auth, adminOnly, wrap, bump, collections: COLLECTIONS });
app.use("/api/admin", backups.router);

/* -------------------------------- data --------------------------------- */

function collectionParam(req, res) {
  const c = req.params.collection;
  if (!COLLECTIONS.includes(c)) { res.status(404).json({ error: "Unknown collection." }); return null; }
  return c;
}
function docIdParam(req, res) {
  const id = req.params.id;
  if (!/^[A-Za-z0-9_.~:@+-]{1,200}$/.test(id)) { res.status(400).json({ error: "Bad id." }); return null; }
  return id;
}
function isPlainObject(x) { return x && typeof x === "object" && !Array.isArray(x); }

// Each person can only change their own ballot (the admin can change any).
function canWrite(req, collection, id) {
  if (collection !== "votes") return true;
  return req.user.is_admin || id === slug(req.user.display_name);
}

// Whole collection. Pass ?rev=N and it answers {unchanged:true} if nothing changed since.
app.get("/api/data/:collection", auth, wrap(async (req, res) => {
  const c = collectionParam(req, res); if (!c) return;
  if (c === "photos") return res.status(400).json({ error: "Load photos one at a time." });
  const rev = await revOf(c);
  if (req.query.rev !== undefined && Number(req.query.rev) === rev) return res.json({ unchanged: true, rev });
  const r = await pool.query("SELECT id, data FROM docs WHERE collection = $1", [c]);
  res.json({ rev, docs: r.rows });
}));

app.get("/api/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = collectionParam(req, res); if (!c) return;
  const id = docIdParam(req, res); if (!id) return;
  const r = await pool.query("SELECT id, data FROM docs WHERE collection = $1 AND id = $2", [c, id]);
  if (!r.rows.length) return res.status(404).json({ error: "Not found." });
  res.json(r.rows[0]);
}));

app.put("/api/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = collectionParam(req, res); if (!c) return;
  const id = docIdParam(req, res); if (!id) return;
  if (!isPlainObject(req.body)) return res.status(400).json({ error: "Expected an object." });
  if (!canWrite(req, c, id)) return res.status(403).json({ error: "You can only change your own points." });
  await pool.query(
    `INSERT INTO docs (collection, id, data, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (collection, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [c, id, req.body]
  );
  res.json({ ok: true, rev: await bump(c) });
}));

app.patch("/api/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = collectionParam(req, res); if (!c) return;
  const id = docIdParam(req, res); if (!id) return;
  if (!isPlainObject(req.body)) return res.status(400).json({ error: "Expected an object." });
  if (!canWrite(req, c, id)) return res.status(403).json({ error: "You can only change your own points." });
  const r = await pool.query(
    "UPDATE docs SET data = data || $3::jsonb, updated_at = now() WHERE collection = $1 AND id = $2",
    [c, id, JSON.stringify(req.body)]
  );
  if (!r.rowCount) return res.status(404).json({ error: "Not found." });
  res.json({ ok: true, rev: await bump(c) });
}));

app.delete("/api/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = collectionParam(req, res); if (!c) return;
  const id = docIdParam(req, res); if (!id) return;
  if (!canWrite(req, c, id)) return res.status(403).json({ error: "You can only change your own points." });
  await pool.query("DELETE FROM docs WHERE collection = $1 AND id = $2", [c, id]);
  res.json({ ok: true, rev: await bump(c) });
}));

app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "That's too big to save." });
  if (err instanceof Refusal) return res.status(err.status).json({ error: err.message });
  if (err && err.code === "23505") return res.status(409).json({ error: "Someone already has that username." });
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

setup()
  .then(() => backups.start())
  .then(() => app.listen(PORT, () => console.log("Horanimals 25 server listening on port " + PORT)))
  .catch((e) => { console.error("Could not start:", e); process.exit(1); });
