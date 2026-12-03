// Backups: a full copy of the family's accounts, lists, picks, points and photos.
//
// - Admins can download a backup file at any time, and restore from one.
// - The server also keeps copies inside the database: one each time it starts
//   (so every update to the site has a copy from just before it), one a day,
//   and one right before any restore (so a restore can itself be undone).
"use strict";

const express = require("express");

const FORMAT = "horanimals-25-backup";
const KEEP = { daily: 14, startup: 10, "before-restore": 10, manual: 20 };
const DAY = 24 * 60 * 60 * 1000;

module.exports = function backups({ pool, auth, adminOnly, wrap, bump, collections }) {
  const router = express.Router();

  async function ensureTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS backups (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        summary JSONB NOT NULL,
        data JSONB NOT NULL
      );
    `);
  }

  // Everything, as one object. Passwords are only stored scrambled (hashed),
  // and the copy keeps them that way so everyone's sign-in still works after a restore.
  async function snapshot(db) {
    const users = (await db.query("SELECT * FROM users ORDER BY id")).rows.map((u) => ({
      id: u.id, username: u.username, displayName: u.display_name, passwordHash: u.password_hash,
      isAdmin: u.is_admin, tokenVersion: u.token_version, createdAt: u.created_at
    }));
    const docs = {};
    for (const c of collections) docs[c] = {};
    const rows = (await db.query("SELECT collection, id, data FROM docs")).rows;
    for (const r of rows) (docs[r.collection] = docs[r.collection] || {})[r.id] = r.data;
    return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), users, docs };
  }

  function summarize(s) {
    const out = { users: s.users.length };
    for (const [c, items] of Object.entries(s.docs)) out[c] = Object.keys(items).length;
    return out;
  }

  async function save(kind, db = pool) {
    const s = await snapshot(db);
    if (!s.users.length && !Object.values(s.docs).some((d) => Object.keys(d).length)) return null;
    const r = await db.query(
      "INSERT INTO backups (kind, summary, data) VALUES ($1, $2, $3) RETURNING id, kind, created_at, summary",
      [kind, summarize(s), s]
    );
    if (KEEP[kind]) {
      await db.query(
        `DELETE FROM backups WHERE kind = $1 AND id NOT IN
           (SELECT id FROM backups WHERE kind = $1 ORDER BY created_at DESC, id DESC LIMIT $2)`,
        [kind, KEEP[kind]]
      );
    }
    return r.rows[0];
  }

  function checkBackup(s) {
    if (!s || typeof s !== "object" || s.format !== FORMAT) return "That isn't a Horanimals 25 backup file.";
    if (!Array.isArray(s.users) || !s.docs || typeof s.docs !== "object") return "That backup file looks damaged.";
    if (!s.users.some((u) => u && u.isAdmin)) return "That backup has no admin account, so nobody could manage the site after restoring it.";
    for (const u of s.users) {
      if (!u || !Number.isInteger(u.id) || typeof u.username !== "string" || typeof u.displayName !== "string" || typeof u.passwordHash !== "string") {
        return "That backup file looks damaged (an account is missing details).";
      }
    }
    for (const c of Object.keys(s.docs)) {
      if (!collections.includes(c)) return "That backup file has something this site doesn't know about (" + c + ").";
    }
    return null;
  }

  // Replaces everything with the backup, after saving a copy of how things are now.
  async function restore(s) {
    const client = await pool.connect();
    let safety;
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE users, docs IN EXCLUSIVE MODE");
      safety = await save("before-restore", client);
      await client.query("DELETE FROM docs");
      await client.query("DELETE FROM users");
      for (const u of s.users) {
        await client.query(
          `INSERT INTO users (id, username, display_name, password_hash, is_admin, token_version, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))`,
          [u.id, u.username, u.displayName, u.passwordHash, !!u.isAdmin, Number(u.tokenVersion) || 0, u.createdAt || null]
        );
      }
      await client.query("SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT MAX(id) FROM users), 1))");
      for (const [c, items] of Object.entries(s.docs)) {
        for (const [id, data] of Object.entries(items || {})) {
          await client.query("INSERT INTO docs (collection, id, data) VALUES ($1, $2, $3)", [c, id, data]);
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    for (const c of collections) await bump(c);
    return safety;
  }

  function stamp(d) { return new Date(d).toISOString().slice(0, 10); }
  function sendFile(res, s, when) {
    res.set("Content-Disposition", 'attachment; filename="horanimals-25-backup-' + stamp(when) + '.json"');
    res.json(s);
  }
  function listRow(r) { return { id: r.id, kind: r.kind, createdAt: r.created_at, summary: r.summary }; }

  // Download everything as it is right now.
  router.get("/backup", auth, adminOnly, wrap(async (req, res) => {
    const s = await snapshot(pool);
    sendFile(res, s, s.createdAt);
  }));

  // The copies kept on the server.
  router.get("/backups", auth, adminOnly, wrap(async (req, res) => {
    const r = await pool.query("SELECT id, kind, created_at, summary FROM backups ORDER BY created_at DESC, id DESC");
    res.json({ backups: r.rows.map(listRow) });
  }));

  router.post("/backups", auth, adminOnly, wrap(async (req, res) => {
    const b = await save("manual");
    res.json({ backup: b ? listRow(b) : null });
  }));

  router.get("/backups/:bid(\\d+)", auth, adminOnly, wrap(async (req, res) => {
    const r = await pool.query("SELECT data, created_at FROM backups WHERE id = $1", [req.params.bid]);
    if (!r.rows.length) return res.status(404).json({ error: "That backup isn't there any more." });
    sendFile(res, r.rows[0].data, r.rows[0].created_at);
  }));

  router.post("/backups/:bid(\\d+)/restore", auth, adminOnly, wrap(async (req, res) => {
    const r = await pool.query("SELECT data FROM backups WHERE id = $1", [req.params.bid]);
    if (!r.rows.length) return res.status(404).json({ error: "That backup isn't there any more." });
    const err = checkBackup(r.rows[0].data);
    if (err) return res.status(400).json({ error: err });
    const safety = await restore(r.rows[0].data);
    res.json({ ok: true, safetyCopy: safety ? listRow(safety) : null });
  }));

  // Restore from a downloaded backup file (sent as the request body).
  router.post("/restore", express.json({ limit: "200mb" }), auth, adminOnly, wrap(async (req, res) => {
    const err = checkBackup(req.body);
    if (err) return res.status(400).json({ error: err });
    const safety = await restore(req.body);
    res.json({ ok: true, safetyCopy: safety ? listRow(safety) : null });
  }));

  // Called once the database is ready: a copy now, then one a day.
  async function start() {
    await ensureTable();
    try { await save("startup"); } catch (e) { console.error("Startup backup failed:", e.message); }
    const daily = async () => {
      try {
        const r = await pool.query("SELECT MAX(created_at) AS t FROM backups WHERE kind = 'daily'");
        const last = r.rows[0].t;
        if (!last || Date.now() - new Date(last).getTime() > DAY - 60 * 60 * 1000) await save("daily");
      } catch (e) { console.error("Daily backup failed:", e.message); }
    };
    await daily();
    setInterval(daily, 60 * 60 * 1000).unref();
  }

  return { router, start };
};
