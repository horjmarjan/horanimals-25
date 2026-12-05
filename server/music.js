// Song lookup for the Music list. Everything here is free and needs no account or key:
//   - Apple's iTunes Search API: finds songs, album covers, release dates, album track lists,
//     30-second previews and Apple Music links
//   - Wikipedia: when and where a song was recorded, plus a short "about this song" summary
//   - MusicBrainz and the Cover Art Archive: a backup finder if Apple's search isn't answering
"use strict";

const express = require("express");

const ITUNES = process.env.ITUNES_URL || "https://itunes.apple.com";
const WIKI = process.env.WIKIPEDIA_URL || "https://en.wikipedia.org";
const MB = process.env.MUSICBRAINZ_URL || "https://musicbrainz.org";
const CAA = process.env.COVERART_URL || "https://coverartarchive.org";
const COUNTRY = process.env.ITUNES_COUNTRY || "us";
const USER_AGENT = "Horanimals25/1.0 (private family list site; https://github.com/horjmarjan)";
const ART_HOSTS = /(^|\.)(mzstatic\.com|coverartarchive\.org|archive\.org)$/;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/* ------------------------------ helpers ------------------------------- */

const cache = new Map();
function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = fn().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 800) cache.delete(cache.keys().next().value);
  return value;
}

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error("Music service answered " + r.status);
  return r.json();
}

// MusicBrainz asks for no more than one request a second.
let mbQueue = Promise.resolve();
function mbJson(url) {
  const turn = mbQueue.then(() => getJson(url));
  mbQueue = turn.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 1100)));
  return turn;
}

// Apple's cover links end in a size, like .../100x100bb.jpg. Any size up to 3000 works.
function artAt(url, px) {
  return url ? String(url).replace(/\/\d+x\d+(bb)?(-\d+)?\.(jpg|png|webp)$/i, "/" + px + "x" + px + "bb.jpg") : "";
}

function yearOf(d) { const m = /^(\d{4})/.exec(String(d || "")); return m ? m[1] : ""; }
function dayOf(d) { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(d || "")); return m ? m[1] : (yearOf(d) || ""); }

function norm(s) {
  return String(s || "").toLowerCase()
    .replace(/\s*[([][^)\]]*(remaster|version|mono|stereo|edit|mix|live|deluxe|anniversary|edition|expanded|bonus)[^)\]]*[)\]]/g, "")
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live).*$/g, "")
    .replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
}

function fromItunes(t) {
  return {
    source: "apple",
    trackId: t.trackId || null,
    collectionId: t.collectionId || null,
    title: t.trackName || "",
    artist: t.artistName || "",
    album: t.collectionName || "",
    releaseDate: dayOf(t.releaseDate),
    year: yearOf(t.releaseDate),
    genre: t.primaryGenreName || "",
    durationMs: t.trackTimeMillis || null,
    trackNumber: t.trackNumber || null,
    trackCount: t.trackCount || null,
    discNumber: t.discNumber || null,
    discCount: t.discCount || null,
    compilation: !!(t.collectionArtistName && t.collectionArtistName !== t.artistName),
    explicit: t.trackExplicitness === "explicit",
    previewUrl: t.previewUrl || "",
    appleUrl: (t.trackViewUrl || "").replace(/[?&]uo=\d+/, ""),
    art: artAt(t.artworkUrl100, 600),
    artThumb: artAt(t.artworkUrl100, 200),
    artBig: artAt(t.artworkUrl100, 1400)
  };
}

/* ------------------------------ searching ------------------------------ */

async function searchItunes(q, limit) {
  const qs = new URLSearchParams({ term: q, entity: "song", media: "music", limit: String(limit || 25), country: COUNTRY });
  const j = await getJson(ITUNES + "/search?" + qs);
  return (j.results || []).filter((t) => t.kind === "song").map(fromItunes);
}

async function searchMusicBrainz(q) {
  const qs = new URLSearchParams({ query: q, fmt: "json", limit: "15" });
  const j = await mbJson(MB + "/ws/2/recording?" + qs);
  const out = [];
  for (const r of j.recordings || []) {
    const rel = (r.releases || []).find((x) => x["release-group"] && x["release-group"]["primary-type"] === "Album" && !(x["release-group"]["secondary-types"] || []).length)
      || (r.releases || [])[0];
    out.push({
      source: "musicbrainz",
      trackId: null, collectionId: null,
      mbRecording: r.id, mbRelease: rel ? rel.id : null,
      title: r.title || "",
      artist: (r["artist-credit"] || []).map((a) => a.name + (a.joinphrase || "")).join("") || "",
      album: rel ? rel.title : "",
      releaseDate: dayOf(r["first-release-date"]),
      year: yearOf(r["first-release-date"]),
      genre: "", durationMs: r.length || null, trackNumber: null, trackCount: null,
      previewUrl: "", appleUrl: "",
      art: rel ? CAA + "/release/" + rel.id + "/front-500" : "",
      artThumb: rel ? CAA + "/release/" + rel.id + "/front-250" : "",
      artBig: rel ? CAA + "/release/" + rel.id + "/front-1200" : ""
    });
  }
  return out;
}

// Shorten the list to one line per song (the same song on a "greatest hits" or a live album
// is kept as extra cover choices, not as another line).
function groupSongs(list) {
  const groups = [];
  const byKey = new Map();
  for (const s of list) {
    const key = norm(s.title) + "|" + norm(s.artist);
    let g = byKey.get(key);
    if (!g) {
      g = Object.assign({}, s, { covers: [] });
      byKey.set(key, g);
      groups.push(g);
    }
    if (s.art && !g.covers.some((c) => c.art === s.art) && g.covers.length < 12) {
      g.covers.push({ art: s.art, artThumb: s.artThumb, artBig: s.artBig, album: s.album, year: s.year, collectionId: s.collectionId });
    }
  }
  // Within each group, lead with the earliest regular album release (usually the original).
  for (const g of groups) {
    const versions = list.filter((s) => norm(s.title) + "|" + norm(s.artist) === norm(g.title) + "|" + norm(g.artist));
    const plain = versions.filter((s) => !/live|karaoke|tribute|instrumental|cover|remix/i.test(s.title + " " + s.album));
    const pool = plain.length ? plain : versions;
    // Earliest first; on a tie, the original album beats a "best of", a deluxe edition or a single.
    const extra = (s) => (/best of|greatest|hits|collection|essential|anthology|gold|favorites|favourites|ultimate|definitive|compilation|now that|thank you for|\d{4}\s*-\s*\d{4}|blue album|red album/i.test(s.album) ? 2 : 0)
      + (/soundtrack|motion picture|the movie|original cast|music from|music inspired/i.test(s.album) || s.compilation ? 3 : 0)
      + (s.discCount > 1 ? 1 : 0)
      + (/deluxe|expanded|edition|remaster|bonus|anniversary/i.test(s.album) ? 1 : 0)
      + (/ - single$| - ep$/i.test(s.album) ? 1 : 0);
    pool.sort((a, b) => (a.releaseDate || "9999").localeCompare(b.releaseDate || "9999") || extra(a) - extra(b));
    const best = pool[0];
    const covers = g.covers;
    Object.assign(g, best, { covers });
    // Put the chosen version's cover first.
    g.covers.sort((a, b) => (a.art === best.art ? -1 : b.art === best.art ? 1 : 0));
  }
  return groups.slice(0, 8);
}

async function searchSongs(q) {
  try {
    const list = await searchItunes(q, 40);
    if (list.length) return { songs: groupSongs(list), source: "apple" };
  } catch (e) {
    console.error("iTunes search failed:", e.message);
  }
  const list = await searchMusicBrainz(q);
  return { songs: groupSongs(list), source: "musicbrainz" };
}

/* ------------------------------ albums ------------------------------- */

async function albumItunes(collectionId) {
  const qs = new URLSearchParams({ id: String(collectionId), entity: "song", country: COUNTRY, limit: "200" });
  const j = await getJson(ITUNES + "/lookup?" + qs);
  const res = j.results || [];
  const coll = res.find((x) => x.wrapperType === "collection") || {};
  const tracks = res.filter((x) => x.wrapperType === "track" && x.kind === "song")
    .sort((a, b) => (a.discNumber - b.discNumber) || (a.trackNumber - b.trackNumber))
    .map((t) => ({
      n: t.trackNumber, disc: t.discNumber, title: t.trackName, artist: t.artistName, trackId: t.trackId,
      durationMs: t.trackTimeMillis || null, previewUrl: t.previewUrl || "", appleUrl: (t.trackViewUrl || "").replace(/[?&]uo=\d+/, "")
    }));
  return {
    collectionId: coll.collectionId || collectionId,
    title: coll.collectionName || "",
    artist: coll.artistName || "",
    releaseDate: dayOf(coll.releaseDate),
    year: yearOf(coll.releaseDate),
    genre: coll.primaryGenreName || "",
    label: coll.copyright || "",
    trackCount: coll.trackCount || tracks.length,
    art: artAt(coll.artworkUrl100, 600),
    appleUrl: (coll.collectionViewUrl || "").replace(/[?&]uo=\d+/, ""),
    tracks
  };
}

async function albumMusicBrainz(releaseId) {
  const j = await mbJson(MB + "/ws/2/release/" + encodeURIComponent(releaseId) + "?fmt=json&inc=recordings+artist-credits");
  const tracks = [];
  for (const m of j.media || []) {
    for (const t of m.tracks || []) {
      tracks.push({ n: t.position, disc: m.position, title: t.title, durationMs: t.length || null, previewUrl: "", appleUrl: "" });
    }
  }
  return {
    mbRelease: releaseId,
    title: j.title || "",
    artist: (j["artist-credit"] || []).map((a) => a.name + (a.joinphrase || "")).join(""),
    releaseDate: dayOf(j.date), year: yearOf(j.date),
    genre: "", label: "", trackCount: tracks.length,
    art: CAA + "/release/" + releaseId + "/front-500",
    appleUrl: "",
    tracks
  };
}

// For a song saved before the lookup existed: find it by name and artist.
async function matchSong(title, artist, album) {
  const { songs } = await searchSongs([title, artist].filter(Boolean).join(" "));
  const nt = norm(title), na = norm(artist), nal = norm(album);
  const scored = songs.map((s) => {
    let score = 0;
    if (norm(s.title) === nt) score += 3;
    else if (norm(s.title).includes(nt) || nt.includes(norm(s.title))) score += 1;
    if (na && norm(s.artist) === na) score += 3;
    else if (na && (norm(s.artist).includes(na) || na.includes(norm(s.artist)))) score += 1;
    if (nal && norm(s.album) === nal) score += 1;
    return { s, score };
  }).filter((x) => x.score >= (na ? 4 : 3)).sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const best = scored[0].s;
  // If the family wrote down a particular album, prefer that version's cover and tracks.
  if (nal) {
    const c = best.covers.find((cv) => norm(cv.album) === nal && cv.collectionId);
    if (c) best.collectionId = c.collectionId;
  }
  return best;
}

/* ---------------------- Wikipedia: when it was recorded ---------------------- */

function cleanWikitext(s) {
  let t = String(s || "");
  t = t.replace(/<ref[^>]*\/>/gi, "").replace(/<ref[\s\S]*?<\/ref>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  t = t.replace(/<br\s*\/?>/gi, "; ");
  // Simple list templates: {{hlist|a|b}}, {{flatlist|...}}, {{ubl|a|b}}
  for (let i = 0; i < 4; i++) {
    t = t.replace(/\{\{\s*(hlist|flatlist|plainlist|ubl|unbulleted list|nowrap)\s*\|([^{}]*)\}\}/gi, (m, n, body) =>
      body.split("|").map((x) => x.replace(/^\s*\w+\s*=.*$/, "").trim()).filter(Boolean).join("; "));
    t = t.replace(/\{\{\s*(start date|start date and age|end date|dts)\s*\|([^{}]*)\}\}/gi, (m, n, body) => {
      const p = body.split("|").map((x) => x.trim()).filter((x) => x && !/=/.test(x));
      const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      if (p[1] && /^\d+$/.test(p[1])) return (p[2] ? p[2] + " " : "") + months[Number(p[1]) - 1] + " " + p[0];
      return p.join(" ");
    });
    t = t.replace(/\{\{[^{}]*\}\}/g, "");
  }
  t = t.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1");
  t = t.replace(/\[https?:[^\s\]]+\s?([^\]]*)\]/g, "$1");
  t = t.replace(/'''?/g, "").replace(/<[^>]+>/g, "");
  t = t.replace(/^\s*\*\s*/gm, "").replace(/\n\s*\*\s*/g, "; ").replace(/\s*\n\s*/g, "; ");
  t = t.replace(/&nbsp;/g, " ").replace(/&ndash;/g, "–").replace(/\s+/g, " ").replace(/(;\s*)+/g, "; ").replace(/^[;,\s]+|[;,\s]+$/g, "");
  return t.slice(0, 200);
}

function infoboxField(wt, name) {
  const re = new RegExp("\\n\\s*\\|\\s*" + name + "\\s*=([\\s\\S]*?)(?=\\n\\s*\\||\\n\\s*\\}\\})", "i");
  const m = re.exec(wt);
  return m ? cleanWikitext(m[1]) : "";
}

async function wikiAbout(title, artist) {
  const t0 = String(title || "").replace(/\s*[([].*?[)\]]\s*/g, " ").replace(/\s+-\s+.*$/, "").trim();
  if (!t0) return null;
  const qs = new URLSearchParams({ action: "query", list: "search", format: "json", srlimit: "5", srsearch: '"' + t0 + '" ' + (artist || "") + " song" });
  const s = await getJson(WIKI + "/w/api.php?" + qs);
  const hits = ((s.query && s.query.search) || []).map((h) => h.title);
  const nt = norm(t0), na = norm(artist);
  for (const page of hits.slice(0, 3)) {
    if (!norm(page).startsWith(nt)) continue;
    const pq = new URLSearchParams({ action: "parse", format: "json", prop: "wikitext", section: "0", redirects: "1", page });
    const p = await getJson(WIKI + "/w/api.php?" + pq);
    const wt = (p.parse && p.parse.wikitext && p.parse.wikitext["*"]) || "";
    if (!/\{\{\s*Infobox (song|single)/i.test(wt)) continue;
    const by = norm(infoboxField(wt, "artist"));
    if (na && by && !(by.includes(na) || na.includes(by))) continue;
    const pageTitle = (p.parse && p.parse.title) || page;
    let summary = "";
    try {
      const sum = await getJson(WIKI + "/api/rest_v1/page/summary/" + encodeURIComponent(pageTitle.replace(/ /g, "_")));
      summary = String(sum.extract || "").slice(0, 900);
    } catch (e) { summary = ""; }
    return {
      recorded: infoboxField(wt, "recorded"),
      studio: infoboxField(wt, "studio"),
      released: infoboxField(wt, "released"),
      album: infoboxField(wt, "album"),
      writers: infoboxField(wt, "writer") || infoboxField(wt, "songwriter")
        || [...new Set([infoboxField(wt, "composer"), infoboxField(wt, "lyricist")].join("; ").split("; ").filter(Boolean))].join("; "),
      producers: infoboxField(wt, "producer"),
      label: infoboxField(wt, "label"),
      summary,
      wikiTitle: pageTitle,
      wikiUrl: "https://en.wikipedia.org/wiki/" + encodeURIComponent(pageTitle.replace(/ /g, "_"))
    };
  }
  return null;
}

/* ------------------------------- routes -------------------------------- */

module.exports = function (auth, wrap) {
  const r = express.Router();

  async function probe(name, fn) {
    try { const n = await fn(); return { service: name, ok: n > 0, found: n }; }
    catch (e) { return { service: name, ok: false, error: e.message }; }
  }

  // Open /api/music/check in a browser to see if the music services answer (no login needed).
  r.get("/check", wrap(async (req, res) => {
    const checks = await Promise.all([
      probe("Apple song search", async () => (await searchItunes("Once in a Lifetime Talking Heads", 5)).length),
      probe("Apple album tracks", async () => (await albumItunes(300948043)).tracks.length),
      probe("Wikipedia recording info", async () => ((await wikiAbout("Once in a Lifetime", "Talking Heads")) || {}).recorded ? 1 : 0),
      probe("MusicBrainz backup finder", async () => (await searchMusicBrainz("Once in a Lifetime Talking Heads")).length)
    ]);
    res.json({ checks });
  }));

  r.get("/search", auth, wrap(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 150);
    if (q.length < 2) return res.json({ songs: [] });
    try {
      const out = await cached("s:" + q.toLowerCase(), 12 * 3600 * 1000, () => searchSongs(q));
      res.json(out);
    } catch (e) {
      console.error("song search failed:", e.message);
      res.status(502).json({ error: "The song finder isn't answering right now. Try again in a minute, or type the details yourself." });
    }
  }));

  // Everything about one song: its album's track list and (from Wikipedia) when and where it was recorded.
  // Give collectionId (Apple) or mbRelease (MusicBrainz), or just title + artist for older picks.
  r.get("/details", auth, wrap(async (req, res) => {
    const title = String(req.query.title || "").trim().slice(0, 150);
    const artist = String(req.query.artist || "").trim().slice(0, 150);
    const albumName = String(req.query.album || "").trim().slice(0, 150);
    let collectionId = /^\d{1,15}$/.test(String(req.query.collectionId || "")) ? String(req.query.collectionId) : "";
    const mbRelease = /^[0-9a-f-]{36}$/.test(String(req.query.mbRelease || "")) ? String(req.query.mbRelease) : "";
    let song = null;
    // Without an artist a name alone is too easy to get wrong (there are dozens of "Moon River"s).
    if (!collectionId && !mbRelease && title && artist) {
      try {
        song = await cached("m:" + [title, artist, albumName].join("|").toLowerCase(), 24 * 3600 * 1000, () => matchSong(title, artist, albumName));
        if (song && song.collectionId) collectionId = String(song.collectionId);
      } catch (e) { console.error("song match failed:", e.message); }
    }
    let [album, about] = await Promise.all([
      (collectionId
        ? cached("a:" + collectionId, 24 * 3600 * 1000, () => albumItunes(collectionId))
        : mbRelease ? cached("mb:" + mbRelease, 24 * 3600 * 1000, () => albumMusicBrainz(mbRelease)) : Promise.resolve(null)
      ).catch((e) => { console.error("album lookup failed:", e.message); return null; }),
      (title && artist ? cached("w:" + (title + "|" + artist).toLowerCase(), 24 * 3600 * 1000, () => wikiAbout(title, artist)) : Promise.resolve(null))
        .catch((e) => { console.error("wikipedia lookup failed:", e.message); return null; })
    ]);
    // Apple often files a song under a "best of" or a soundtrack. If Wikipedia names the album it
    // first came out on, and Apple has the song on that album too, use that one instead.
    let original = null;
    const want = about && about.album ? norm(about.album) : "";
    if (want && title && !(album && norm(album.title) === want)) {
      try {
        const found = await cached("s:" + (title + " " + artist).toLowerCase(), 12 * 3600 * 1000, () => searchSongs(title + " " + artist));
        const g = found.songs.find((x) => norm(x.title) === norm(title) && (!artist || norm(x.artist) === norm(artist)));
        const c = g && g.covers.find((cv) => norm(cv.album) === want && cv.collectionId);
        if (c) {
          album = await cached("a:" + c.collectionId, 24 * 3600 * 1000, () => albumItunes(c.collectionId));
          original = c;
        }
      } catch (e) { console.error("original album lookup failed:", e.message); }
    }
    res.json({ song, album, about, original });
  }));

  // Fetches one album cover so the site can shrink and save it like any other photo.
  r.get("/art", auth, wrap(async (req, res) => {
    let u;
    try { u = new URL(String(req.query.url || "")); } catch (e) { return res.status(400).json({ error: "Bad cover address." }); }
    if (u.protocol !== "https:" || !ART_HOSTS.test(u.hostname)) return res.status(400).json({ error: "Bad cover address." });
    let resp;
    try {
      resp = await fetch(u.toString(), { headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(20000) });
    } catch (e) {
      return res.status(502).json({ error: "Couldn't fetch that cover." });
    }
    let host = "";
    try { host = new URL(resp.url).hostname; } catch (e) { host = ""; }
    const type = resp.headers.get("content-type") || "";
    if (!resp.ok || !/^image\/(jpeg|png|webp)/.test(type) || !ART_HOSTS.test(host)) {
      return res.status(502).json({ error: "Couldn't fetch that cover." });
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) return res.status(413).json({ error: "That cover is too big." });
    res.set("Content-Type", type.split(";")[0]);
    res.set("Cache-Control", "private, max-age=86400");
    res.send(buf);
  }));

  return r;
};

module.exports._test = { cleanWikitext, infoboxField, norm, groupSongs, artAt };
