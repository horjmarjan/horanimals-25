// WhatsApp messages to each family member when someone adds or changes something.
//
// How it works:
//  - Every time someone saves a pick, a list or their points, a short note is queued
//    ("Tracy added Tiramisu to Desserts & Cocktails").
//  - Once things have been quiet for 10 minutes (or 30 minutes after the first note,
//    whichever comes first), each person who turned messages on gets ONE WhatsApp
//    message listing what the others did, with a link that opens the pick or list.
//    Nobody gets a message about their own changes.
//  - Messages go out through WhatsApp's official Business Platform (Meta's Cloud API),
//    using an approved message template. Without the WHATSAPP_* settings on Railway,
//    nothing is sent and the site works exactly as before.
//
// Railway variables:
//   WHATSAPP_TOKEN      the permanent access token from Meta
//   WHATSAPP_PHONE_ID   the "Phone number ID" of the sending number (not the phone number itself)
//   WHATSAPP_TEMPLATE   template name (default horanimals_update)
//   WHATSAPP_LANG       template language code (default en_US)
//   SITE_URL            the website's address (optional; learned from the browser otherwise)
//
// Nothing here changes picks or votes. It only reads them and keeps its own two tables.
"use strict";

const express = require("express");

const QUIET_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 30 * 60 * 1000;
const API_VERSION = process.env.WHATSAPP_API_VERSION || "v23.0";

function slug(s) {
  return String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// Template values can't hold line breaks, tabs or long runs of spaces.
function clean(s, max) {
  const t = String(s || "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// Digits only, with country code. A 10-digit number is taken as a US number.
function normalPhone(s) {
  let d = String(s || "").replace(/[^0-9]/g, "");
  if (d.length === 10) d = "1" + d;
  return d;
}

function configured() {
  return !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID);
}

module.exports = function (pool, auth, wrap) {
  const router = express.Router();
  let siteUrl = (process.env.SITE_URL || "").replace(/\/+$/, "");
  let flushing = false;

  async function setup() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notify_prefs (
        user_id INTEGER PRIMARY KEY,
        phone TEXT NOT NULL DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS notify_events (
        id SERIAL PRIMARY KEY,
        actor TEXT NOT NULL,
        key TEXT NOT NULL,
        pick_id TEXT,
        list_id TEXT,
        text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    if (!siteUrl) {
      const r = await pool.query("SELECT value FROM settings WHERE key = 'site_url'");
      if (r.rows.length) siteUrl = r.rows[0].value;
    }
  }

  // Remember the website's address from the browser, so links in messages point at it.
  async function learnSite(req) {
    if (process.env.SITE_URL) return;
    const o = String(req.get("origin") || "").replace(/\/+$/, "");
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(o) || o === siteUrl) return;
    siteUrl = o;
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ('site_url', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [o]
    );
  }

  function linkFor(pickId, listId) {
    const base = siteUrl || "";
    if (!base) return "";
    if (pickId) return base + "/?pick=" + encodeURIComponent(pickId);
    if (listId) return base + "/?list=" + encodeURIComponent(listId);
    return base + "/";
  }

  /* --------------------------- noting changes --------------------------- */

  async function getDoc(collection, id) {
    const r = await pool.query("SELECT data FROM docs WHERE collection = $1 AND id = $2", [collection, id]);
    return r.rows.length ? r.rows[0].data : null;
  }

  async function catName(cid) {
    const c = cid ? await getDoc("categories", cid) : null;
    return (c && c.name) || "a list";
  }

  async function queue(actor, key, pickId, listId, text) {
    // One note per person per pick or list until the next message goes out.
    const dup = await pool.query("SELECT 1 FROM notify_events WHERE key = $1", [key]);
    if (dup.rows.length) return;
    await pool.query(
      "INSERT INTO notify_events (actor, key, pick_id, list_id, text) VALUES ($1, $2, $3, $4, $5)",
      [actor, key, pickId || null, listId || null, clean(text, 200)]
    );
  }

  // Called by the data routes. `before` is the item as it was before the save (or null).
  async function describe(user, collection, id, before) {
    const who = user.display_name;
    if (collection === "photos") return;
    const after = await getDoc(collection, id);

    if (collection === "categories") {
      if (!before && after) await queue(who, who + "|list:" + id, null, id, who + " started a new list: " + (after.name || "untitled"));
      return;
    }

    if (collection === "entries") {
      const e = after || before;
      if (!e) return;
      const list = await catName(e.categoryId);
      const title = e.title || "a pick";
      if (!after) return queue(who, who + "|pick:" + id + "|gone", null, e.categoryId, who + " removed " + title + " from " + list);
      if (!before) {
        const extra = after.status === "nominated" ? " (it needs one more backer to make the list)" : "";
        return queue(who, who + "|pick:" + id, id, after.categoryId, who + " added " + title + " to " + list + extra);
      }
      const hb = (before.history || []).length, ha = (after.history || []).length;
      if (ha > hb) return queue(who, who + "|pick:" + id + "|again", id, after.categoryId, who + " went back to " + title + " and opened a re-vote");
      if (before.status === "nominated" && after.status !== "nominated") {
        return queue(who, "made-list|pick:" + id, id, after.categoryId, title + " made it onto " + list);
      }
      if (after.debate && after.debate.openedAt && !(before.debate && before.debate.openedAt)) {
        return queue(who, who + "|pick:" + id + "|again", id, after.categoryId, who + " opened a re-vote on " + title);
      }
      const changed = ["title", "blurb", "notes", "link", "photoIds", "address", "artist", "album", "ingredients", "steps"]
        .some((k) => JSON.stringify(before[k] || null) !== JSON.stringify(after[k] || null));
      if (changed) return queue(who, who + "|pick:" + id, id, after.categoryId, who + " updated " + title + " on " + list);
      return;
    }

    if (collection === "votes") {
      const pb = (before && before.points) || {}, pa = (after && after.points) || {};
      const moved = Object.keys(Object.assign({}, pb, pa)).filter((k) => (pb[k] || 0) !== (pa[k] || 0));
      if (!moved.length) return;
      const r = await pool.query("SELECT id, data FROM docs WHERE collection = 'entries' AND id = ANY($1)", [moved]);
      const cats = {};
      for (const row of r.rows) {
        const cid = row.data.categoryId;
        (cats[cid] = cats[cid] || []).push(row.id);
      }
      for (const [cid, eids] of Object.entries(cats)) {
        const pickId = eids.length === 1 ? eids[0] : null;
        let text = who + " moved their points on " + await catName(cid);
        if (pickId) {
          const e = r.rows.find((x) => x.id === pickId).data;
          const up = (pa[pickId] || 0) > (pb[pickId] || 0);
          text = who + (up ? " put more points on " : " took points off ") + (e.title || "a pick") + " (" + await catName(cid) + ")";
        }
        await queue(who, who + "|votes:" + cid, pickId, cid, text);
      }
    }
  }

  function track(user, collection, id, before) {
    describe(user, collection, id, before).catch((e) => console.error("WhatsApp messages: couldn't note a change:", e.message));
  }

  /* ---------------------------- sending ---------------------------- */

  async function sendTemplate(phone, name, summary, link) {
    const lang = process.env.WHATSAPP_LANG || "en_US";
    const r = await fetch((process.env.WHATSAPP_API_BASE || "https://graph.facebook.com") + "/" + API_VERSION + "/" + encodeURIComponent(process.env.WHATSAPP_PHONE_ID) + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.WHATSAPP_TOKEN },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "template",
        template: {
          name: process.env.WHATSAPP_TEMPLATE || "horanimals_update",
          language: { code: lang },
          components: [{
            type: "body",
            parameters: [
              { type: "text", text: clean(name, 60) || "there" },
              { type: "text", text: clean(summary, 700) },
              { type: "text", text: link || "the family site" }
            ]
          }]
        }
      })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (j.error && (j.error.error_user_msg || j.error.message)) || ("WhatsApp said no (" + r.status + ")");
      throw new Error(msg);
    }
    return j;
  }

  async function noteProblem(text) {
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ('notify_last_problem', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify({ at: new Date().toISOString(), text })]
    );
  }

  async function flush(force) {
    if (flushing || !configured()) return { sent: 0 };
    flushing = true;
    try {
      const ev = (await pool.query("SELECT * FROM notify_events ORDER BY id")).rows;
      if (!ev.length) return { sent: 0 };
      const now = Date.now();
      const newest = Date.parse(ev[ev.length - 1].created_at), oldest = Date.parse(ev[0].created_at);
      if (!force && now - newest < QUIET_MS && now - oldest < MAX_WAIT_MS) return { sent: 0, waiting: ev.length };

      const people = (await pool.query(
        "SELECT u.display_name, p.phone FROM notify_prefs p JOIN users u ON u.id = p.user_id WHERE p.enabled AND p.phone <> ''"
      )).rows;
      let sent = 0;
      for (const p of people) {
        const mine = ev.filter((e) => slug(e.actor) !== slug(p.display_name));
        if (!mine.length) continue;
        const shown = mine.slice(0, 3).map((e) => e.text);
        let summary = shown.join("; ");
        if (mine.length > 3) summary += " (and " + (mine.length - 3) + " more)";
        const picks = new Set(mine.map((e) => e.pick_id).filter(Boolean));
        const lists = new Set(mine.map((e) => e.list_id).filter(Boolean));
        const onePick = picks.size === 1 && mine.every((e) => e.pick_id) ? [...picks][0] : null;
        const oneList = lists.size === 1 ? [...lists][0] : null;
        try {
          await sendTemplate(p.phone, p.display_name, summary, linkFor(onePick, oneList));
          sent++;
        } catch (e) {
          console.error("WhatsApp messages: couldn't message " + p.display_name + ":", e.message);
          await noteProblem("Couldn't message " + p.display_name + ": " + e.message);
        }
      }
      // These notes are done either way, so a WhatsApp hiccup never causes a pile of repeats.
      await pool.query("DELETE FROM notify_events WHERE id <= $1", [ev[ev.length - 1].id]);
      return { sent };
    } finally {
      flushing = false;
    }
  }

  function start() {
    return setup().then(() => {
      setInterval(() => { flush(false).catch((e) => console.error("WhatsApp messages:", e.message)); }, 60 * 1000);
    });
  }

  /* ----------------------------- settings ----------------------------- */

  function canEdit(req, uid) { return req.user.is_admin || String(req.user.id) === String(uid); }

  router.get("/", auth, wrap(async (req, res) => {
    await learnSite(req);
    const r = await pool.query(
      `SELECT u.id, u.display_name, COALESCE(p.phone, '') AS phone, COALESCE(p.enabled, FALSE) AS enabled
         FROM users u LEFT JOIN notify_prefs p ON p.user_id = u.id ORDER BY u.created_at, u.id`
    );
    const rows = r.rows.filter((u) => canEdit(req, u.id))
      .map((u) => ({ id: u.id, displayName: u.display_name, phone: u.phone, on: u.enabled }));
    const pending = (await pool.query("SELECT COUNT(*)::int AS n FROM notify_events")).rows[0].n;
    let problem = null;
    if (req.user.is_admin) {
      const pr = await pool.query("SELECT value FROM settings WHERE key = 'notify_last_problem'");
      try { problem = pr.rows.length ? JSON.parse(pr.rows[0].value) : null; } catch (e) { problem = null; }
    }
    res.json({ ready: configured(), people: rows, pending, problem, siteUrl });
  }));

  router.put("/:uid", auth, wrap(async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.uid)) return res.status(404).json({ error: "No such account." });
    if (!canEdit(req, req.params.uid)) return res.status(403).json({ error: "You can only change your own WhatsApp settings." });
    const phone = normalPhone(req.body.phone);
    const on = !!req.body.on;
    if (phone && (phone.length < 8 || phone.length > 15)) return res.status(400).json({ error: "That phone number doesn't look right. Include the country code, like 1 310 555 1234." });
    if (on && !phone) return res.status(400).json({ error: "Add a phone number first." });
    const u = await pool.query("SELECT id FROM users WHERE id = $1", [req.params.uid]);
    if (!u.rows.length) return res.status(404).json({ error: "No such account." });
    await pool.query(
      `INSERT INTO notify_prefs (user_id, phone, enabled, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (user_id) DO UPDATE SET phone = EXCLUDED.phone, enabled = EXCLUDED.enabled, updated_at = now()`,
      [req.params.uid, phone, on]
    );
    res.json({ ok: true, phone, on });
  }));

  router.post("/:uid/test", auth, wrap(async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.uid)) return res.status(404).json({ error: "No such account." });
    if (!canEdit(req, req.params.uid)) return res.status(403).json({ error: "You can only test your own number." });
    if (!configured()) return res.status(400).json({ error: "WhatsApp isn't connected to the site yet. The WhatsApp settings still need to go into Railway." });
    await learnSite(req);
    const r = await pool.query(
      "SELECT u.display_name, p.phone FROM users u LEFT JOIN notify_prefs p ON p.user_id = u.id WHERE u.id = $1", [req.params.uid]
    );
    const p = r.rows[0];
    if (!p || !p.phone) return res.status(400).json({ error: "Save a phone number first." });
    try {
      await sendTemplate(p.phone, p.display_name, "this is a test message. You're all set to hear when the family adds or changes picks", linkFor(null, null));
    } catch (e) {
      return res.status(502).json({ error: "WhatsApp didn't send it: " + e.message });
    }
    res.json({ ok: true });
  }));

  // Admin: send what's waiting right now instead of after the quiet spell.
  router.post("/send-now", auth, wrap(async (req, res) => {
    if (!req.user.is_admin) return res.status(403).json({ error: "Only the site admin can do that." });
    if (!configured()) return res.status(400).json({ error: "WhatsApp isn't connected to the site yet." });
    res.json(await flush(true));
  }));

  return { router, track, start, flush };
};
