// WhatsApp update: works out what changed on the lists since the family last
// shared an update, then writes a fun message for the family WhatsApp group.
// Claude writes it when ANTHROPIC_API_KEY is set; otherwise a plain version is used.
// Nothing here changes picks or votes. The only thing it saves is the time and
// standings of the last shared update (in the settings table).
"use strict";

const express = require("express");

const BUDGET = 25;
const MODEL = "claude-opus-5-5";
const AI_PER_DAY = 40; // safety cap on paid AI calls per day
const BASELINE_KEY = "digest_baseline";

function slug(s) {
  return String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

let client = null;
function ai() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) {
    const Anthropic = require("@anthropic-ai/sdk");
    const C = Anthropic.default || Anthropic;
    client = new C();
  }
  return client;
}

module.exports = function (pool, auth, wrap) {
  const router = express.Router();
  let aiDay = "", aiUsed = 0;
  let cache = null; // { key, text, ai }

  async function load() {
    const r = await pool.query("SELECT collection, id, data FROM docs WHERE collection IN ('categories','entries','votes')");
    const cats = [], entries = [], votes = [];
    for (const row of r.rows) {
      const d = Object.assign({ id: row.id }, row.data);
      if (row.collection === "categories") cats.push(d);
      else if (row.collection === "entries") entries.push(d);
      else votes.push(d);
    }
    const users = (await pool.query("SELECT display_name FROM users ORDER BY created_at, id")).rows.map((u) => u.display_name);
    const b = await pool.query("SELECT value FROM settings WHERE key = $1", [BASELINE_KEY]);
    let baseline = null;
    try { baseline = b.rows.length ? JSON.parse(b.rows[0].value) : null; } catch (e) { baseline = null; }
    return { cats, entries, votes, users, baseline };
  }

  // Same ranking as the website: total points, then number of backers, then hand order.
  function standings(cats, entries, votes) {
    const tally = {};
    for (const v of votes) {
      for (const [eid, n] of Object.entries(v.points || {})) {
        if (!(n > 0)) continue;
        const t = tally[eid] || (tally[eid] = { total: 0, backers: 0 });
        t.total += n; t.backers++;
      }
    }
    const ranks = {};
    for (const c of cats) {
      const voted = c.voted !== false;
      const list = entries.filter((e) => e.categoryId === c.id && e.status !== "nominated");
      list.sort((a, b) => {
        if (voted) {
          const sa = tally[a.id] || { total: 0, backers: 0 }, sb = tally[b.id] || { total: 0, backers: 0 };
          if (sb.total !== sa.total) return sb.total - sa.total;
          if (sb.backers !== sa.backers) return sb.backers - sa.backers;
        }
        return (a.rank || 0) - (b.rank || 0) || String(a.id).localeCompare(String(b.id));
      });
      list.forEach((e, i) => { ranks[e.id] = i + 1; });
    }
    return { tally, ranks };
  }

  function daysBetween(a, b) { return Math.floor((b - a) / 86400000); }

  async function facts() {
    const { cats, entries, votes, users, baseline } = await load();
    const now = Date.now();
    const since = baseline && baseline.at ? Date.parse(baseline.at) : now - 7 * 86400000;
    const { tally, ranks } = standings(cats, entries, votes);
    const catName = {};
    cats.forEach((c) => { catName[c.id] = c.name; });
    const after = (t) => t && Date.parse(t) > since;

    const newPicks = entries.filter((e) => after(e.createdAt)).map((e) => ({
      title: e.title, list: catName[e.categoryId] || "", by: e.addedBy || "someone",
      nominated: e.status === "nominated"
    }));

    const moves = [];
    const newNumberOnes = [];
    if (baseline && baseline.ranks) {
      for (const e of entries) {
        const was = baseline.ranks[e.id], now_ = ranks[e.id];
        if (now_ === 1 && was !== 1) newNumberOnes.push({ title: e.title, list: catName[e.categoryId] || "" });
        if (!was || !now_ || was === now_) continue;
        moves.push({ title: e.title, list: catName[e.categoryId] || "", from: was, to: now_ });
      }
      moves.sort((a, b) => Math.abs(b.from - b.to) - Math.abs(a.from - a.to));
    }

    const revisits = [];
    for (const e of entries) {
      for (const h of e.history || []) {
        if (h && after(h.on)) revisits.push({ title: e.title, list: catName[e.categoryId] || "", by: h.by || "", note: h.note || "" });
      }
    }
    const debates = entries.filter((e) => e.debate && after(e.debate.openedAt))
      .map((e) => ({ title: e.title, list: catName[e.categoryId] || "", by: e.debate.openedBy || "" }));

    const votedCats = cats.filter((c) => c.voted !== false && entries.some((e) => e.categoryId === c.id && e.status !== "nominated"));
    const people = users.map((name) => {
      const ballot = votes.find((v) => v.id === slug(name));
      const pts = (ballot && ballot.points) || {};
      const left = [];
      for (const c of votedCats) {
        let spent = 0;
        for (const e of entries) if (e.categoryId === c.id) spent += pts[e.id] || 0;
        if (spent < BUDGET) left.push({ list: c.name, pointsLeft: BUDGET - spent });
      }
      const last = ballot && ballot.updatedAt ? Date.parse(ballot.updatedAt) : null;
      return {
        name,
        daysSinceLastVote: last ? daysBetween(last, now) : null,
        changedVotesSinceLastUpdate: !!(last && last > since),
        listsWithPointsLeft: left
      };
    });

    const leaders = cats.slice().sort((a, b) => (a.order || 0) - (b.order || 0)).map((c) => {
      const top = entries.filter((e) => e.categoryId === c.id && ranks[e.id] && ranks[e.id] <= 3)
        .sort((a, b) => ranks[a.id] - ranks[b.id])
        .map((e) => ({ rank: ranks[e.id], title: e.title, points: (tally[e.id] || {}).total || 0 }));
      return { list: c.name, picks: entries.filter((e) => e.categoryId === c.id).length, top };
    }).filter((l) => l.picks > 0);

    return {
      sinceLabel: baseline ? "since the last update was shared" : "this past week",
      firstUpdate: !baseline,
      newPicks, moves: moves.slice(0, 8), newNumberOnes, revisits, debates, people, leaders,
      _ranks: ranks
    };
  }

  function plainText(f) {
    const lines = ["*Horanimals 25 update* 🏆"];
    const ones = f.newNumberOnes.map((o) => "👑 New No. 1 in " + o.list + ": *" + o.title + "*");
    lines.push(...ones);
    for (const p of f.newPicks.slice(0, 6)) {
      lines.push("🆕 " + p.by + " added *" + p.title + "* to " + p.list + (p.nominated ? " (needs one more backer!)" : ""));
    }
    for (const m of f.moves.slice(0, 5)) {
      lines.push((m.to < m.from ? "📈 " : "📉 ") + m.title + " (" + m.list + ") went from No. " + m.from + " to No. " + m.to);
    }
    for (const r of f.revisits.slice(0, 3)) lines.push("🔁 " + (r.by || "Someone") + " went back to " + r.title);
    if (lines.length === 1) {
      lines.push("Quiet week on the lists. Here's where things stand:");
      for (const l of f.leaders) if (l.top[0]) lines.push("• " + l.list + ": No. 1 is *" + l.top[0].title + "*");
    }
    const nudges = f.people.filter((p) => p.listsWithPointsLeft.length)
      .map((p) => {
        const l = p.listsWithPointsLeft[0];
        return "👀 " + p.name + ", you still have " + l.pointsLeft + " points to hand out on " + l.list + ".";
      }).slice(0, 3);
    if (nudges.length) lines.push("", ...nudges);
    return lines.join("\n");
  }

  async function aiText(f) {
    const c = ai();
    if (!c) return null;
    const today = new Date().toISOString().slice(0, 10);
    if (aiDay !== today) { aiDay = today; aiUsed = 0; }
    if (aiUsed >= AI_PER_DAY) return null;
    aiUsed++;
    const data = Object.assign({}, f);
    delete data._ranks;
    const response = await c.beta.messages.create({
      model: MODEL,
      max_tokens: 2000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system:
        "You write the update message the Horan family posts in their family WhatsApp group about " +
        "\"Horanimals 25\", their private website of family top-25 lists (restaurants, recipes, music and so on). " +
        "Everyone gets 25 points per list to hand out, up to 10 on any one pick, and the ranking adds them up. " +
        "Dad (Jim), Tracy, Jack and Henry are the family. " +
        "Write one WhatsApp message: warm, funny, a little competitive, like a sports-desk recap of the family rivalry. " +
        "Use WhatsApp formatting (*bold*, _italic_) and a few emoji. Keep it under 120 words. " +
        "Use only the facts given; never invent picks, places, scores or events. " +
        "End with one or two specific, friendly nudges that name a person and say exactly what to do " +
        "(for example spend their leftover points on a named list, or back a brand-new pick so it joins the list). " +
        "Tease gently and never shame anyone. Don't add a link; one is added after your message. " +
        "Reply with the message text only.",
      messages: [{ role: "user", content: "Here is what happened " + f.sinceLabel + ", as JSON:\n" + JSON.stringify(data) }]
    });
    if (response.stop_reason === "refusal") return null;
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    return text || null;
  }

  async function build(fresh) {
    const f = await facts();
    const data = Object.assign({}, f);
    delete data._ranks;
    const key = JSON.stringify(data);
    if (!fresh && cache && cache.key === key) return { text: cache.text, ai: cache.ai, facts: f };
    let text = null;
    try { text = await aiText(f); } catch (e) { console.error("WhatsApp update: AI writer failed:", e.message); }
    const out = { text: text || plainText(f), ai: !!text };
    cache = Object.assign({ key }, out);
    return Object.assign(out, { facts: f });
  }

  function reply(res, r) {
    res.json({ text: r.text, ai: r.ai, aiAvailable: !!process.env.ANTHROPIC_API_KEY, firstUpdate: r.facts.firstUpdate });
  }

  router.get("/", auth, wrap(async (req, res) => reply(res, await build(false))));
  router.post("/new", auth, wrap(async (req, res) => reply(res, await build(true))));

  // Someone shared the update: remember today's standings so the next one covers what changed after this.
  router.post("/shared", auth, wrap(async (req, res) => {
    const f = await facts();
    const value = JSON.stringify({ at: new Date().toISOString(), by: req.user.display_name, ranks: f._ranks });
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [BASELINE_KEY, value]
    );
    cache = null;
    res.json({ ok: true });
  }));

  return router;
};
