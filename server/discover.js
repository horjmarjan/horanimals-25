// Discovery: fresh ideas for each list, pulled from free public feeds.
//   - Apple Music's free chart feeds (no account or key needed)
//   - RSS news feeds from food, travel and music publications
//   - Google Places "top rated near home" for restaurants, when GOOGLE_PLACES_KEY is set
// Nothing here needs an account. If a feed stops answering, its section is simply left out,
// and /api/discover/check shows which ones work.
"use strict";

const express = require("express");
const google = require("./google");

const USER_AGENT = "Mozilla/5.0 (compatible; Horanimals25/1.0; private family list site)";
const HOURS = 60 * 60 * 1000;
const PER_FEED = 8;

// Home base for the "top rated near us" restaurant section.
const NEAR = {
  label: process.env.DISCOVER_NEAR || "Manhattan Beach, CA",
  lat: Number(process.env.DISCOVER_LAT || 33.8847),
  lon: Number(process.env.DISCOVER_LON || -118.4109)
};

const SWEET = /dessert|cake|cookie|pie\b|tart|brownie|pudding|ice cream|sorbet|custard|chocolate|caramel|cocktail|martini|margarita|negroni|spritz|drink|punch|sour\b|bake|pastry|cobbler|crisp\b/i;

// Each list kind gets a few sections. type "apple" = Apple Music chart, "rss" = news feed,
// "google" = Google Places top rated. "pick" says what the items are: a ready-made pick
// (a song, a restaurant) or a story to read for ideas.
const FEEDS = {
  place: [
    { id: "near", type: "google", source: "Google Maps", title: "Top rated near " + NEAR.label, pick: true,
      about: "Highly rated spots within about 10 miles, by Google reviews.", query: "best restaurants" },
    { id: "eater-la", type: "rss", source: "Eater LA", title: "Eater LA: latest", url: "https://la.eater.com/rss/index.xml",
      about: "Openings, maps and must-tries around Los Angeles." },
    { id: "latimes-food", type: "rss", source: "Los Angeles Times", title: "LA Times Food", url: "https://www.latimes.com/food/rss2.0.xml",
      about: "Reviews and guides from the Times food desk." },
    { id: "nyt-dining", type: "rss", source: "The New York Times", title: "NYT Food", url: "https://rss.nytimes.com/services/xml/rss/nyt/DiningandWine.xml",
      about: "Restaurant news and reviews." }
  ],
  recipe: [
    { id: "ba-recipes", type: "rss", source: "Bon Appétit", title: "Bon Appétit: new recipes", url: "https://www.bonappetit.com/feed/recipes-rss-feed/rss",
      about: "Fresh recipes from the BA test kitchen." },
    { id: "epicurious", type: "rss", source: "Epicurious", title: "Epicurious: latest", url: "https://www.epicurious.com/feed/rss",
      about: "Recipes and cooking ideas." },
    { id: "nyt-food", type: "rss", source: "The New York Times", title: "NYT Food", url: "https://rss.nytimes.com/services/xml/rss/nyt/DiningandWine.xml",
      about: "Food stories, often with a recipe from NYT Cooking." }
  ],
  sweet: [
    { id: "punch", type: "rss", source: "Punch", title: "Punch: drinks", url: "https://punchdrink.com/feed/",
      about: "Cocktail recipes and bar culture." },
    { id: "ba-sweet", type: "rss", source: "Bon Appétit", title: "Bon Appétit: sweets and drinks", url: "https://www.bonappetit.com/feed/recipes-rss-feed/rss",
      about: "Desserts and drinks from the BA test kitchen.", filter: SWEET },
    { id: "epi-sweet", type: "rss", source: "Epicurious", title: "Epicurious: sweets and drinks", url: "https://www.epicurious.com/feed/rss",
      about: "Desserts, bakes and cocktails.", filter: SWEET }
  ],
  trip: [
    { id: "nyt-travel", type: "rss", source: "The New York Times", title: "NYT Travel", url: "https://rss.nytimes.com/services/xml/rss/nyt/Travel.xml",
      about: "Destinations, 36 Hours and trip ideas." },
    { id: "cnt", type: "rss", source: "Condé Nast Traveler", title: "Condé Nast Traveler", url: "https://www.cntraveler.com/feed/rss",
      about: "Where to go, stay and eat." }
  ],
  song: [
    { id: "apple-songs", type: "apple", source: "Apple Music", title: "Apple Music: top songs right now", pick: true,
      url: "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/25/songs.json",
      // Apple's newer feed sometimes stalls on songs; the older iTunes chart is the backup.
      backup: "https://itunes.apple.com/us/rss/topsongs/limit=25/json",
      about: "The most played songs in the US this week." },
    { id: "apple-albums", type: "apple", source: "Apple Music", title: "Apple Music: top albums right now", pick: true,
      url: "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/25/albums.json",
      backup: "https://itunes.apple.com/us/rss/topalbums/limit=25/json",
      about: "The most played albums in the US this week." },
    { id: "pitchfork", type: "rss", source: "Pitchfork", title: "Pitchfork: new album reviews", url: "https://pitchfork.com/feed/feed-album-reviews/rss",
      backup: "https://pitchfork.com/rss/reviews/albums/",
      about: "The latest albums Pitchfork has reviewed.", pick: true, music: true },
    { id: "rolling-stone", type: "rss", source: "Rolling Stone", title: "Rolling Stone: music", url: "https://www.rollingstone.com/music/feed/",
      about: "Music news, reviews and lists." }
  ]
};

/* ------------------------------ helpers ------------------------------- */

const cache = new Map();
function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = fn().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function getText(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.5" },
    redirect: "follow",
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error("answered " + r.status);
  return r.text();
}

function decode(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
function stripTags(s) {
  return decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function tag(block, name) {
  const m = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? m[1] : "";
}
function attr(block, name, a) {
  const m = block.match(new RegExp("<" + name + "\\s[^>]*" + a + "=[\"']([^\"']+)[\"']", "i"));
  return m ? decode(m[1]) : "";
}
function clip(s, n) { s = String(s || ""); return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s; }
function httpUrl(u) { return /^https?:\/\//i.test(String(u || "")) ? String(u).trim() : ""; }

// A small RSS / Atom reader: good enough for publication feeds, no extra packages.
function parseFeed(xml) {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return blocks.map((b) => {
    const rawDesc = tag(b, "description") || tag(b, "summary") || tag(b, "content:encoded") || tag(b, "content");
    let link = stripTags(tag(b, "link"));
    if (!link) link = attr(b, "link", "href");
    const image = attr(b, "media:content", "url") || attr(b, "media:thumbnail", "url") ||
      attr(b, "enclosure", "url") || (decode(rawDesc).match(/<img[^>]+src=["']([^"']+)["']/i) || [])[1] || "";
    return {
      title: stripTags(tag(b, "title")),
      link: httpUrl(link),
      summary: clip(stripTags(rawDesc), 220),
      image: httpUrl(image),
      date: stripTags(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date"))
    };
  }).filter((x) => x.title && x.link);
}

// Pitchfork review titles look like "Artist: Album". Split them so the pick fills in neatly.
function splitMusicTitle(t) {
  const m = String(t).match(/^(.+?):\s+(.+)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : { artist: "", title: t };
}

/* ------------------------------ loaders ------------------------------- */

// Fetch a feed's address, or its backup address if the first one fails.
async function fetchFeed(f) {
  try { return await cached("u:" + f.url, 3 * HOURS, () => getText(f.url)); }
  catch (e) {
    if (!f.backup) throw e;
    return cached("u:" + f.backup, 3 * HOURS, () => getText(f.backup));
  }
}

async function loadRss(f) {
  const xml = await fetchFeed(f);
  let items = parseFeed(xml);
  if (f.filter) items = items.filter((x) => f.filter.test(x.title + " " + x.summary));
  items = items.slice(0, PER_FEED);
  if (f.music) items = items.map((x) => Object.assign(x, splitMusicTitle(x.title)));
  return items;
}

async function loadApple(f) {
  const text = await fetchFeed(f);
  const j = JSON.parse(text);
  const isAlbums = /albums/.test(f.url);
  // The older iTunes chart has a different shape; turn it into the newer one.
  const results = (j.feed && j.feed.results) || ((j.feed && j.feed.entry) || []).map((e) => ({
    name: e["im:name"] && e["im:name"].label,
    artistName: e["im:artist"] && e["im:artist"].label,
    releaseDate: e["im:releaseDate"] && e["im:releaseDate"].label,
    url: (e.link && e.link.attributes && e.link.attributes.href) || (e.id && e.id.label) || "",
    artworkUrl100: ((e["im:image"] || []).slice(-1)[0] || {}).label || ""
  }));
  return results.slice(0, 15).map((r, i) => ({
    title: r.name || "",
    artist: r.artistName || "",
    album: isAlbums ? (r.name || "") : "",
    year: String(r.releaseDate || "").slice(0, 4),
    link: httpUrl(r.url),
    image: httpUrl(String(r.artworkUrl100 || "").replace(/100x100bb/, "300x300bb")),
    summary: "#" + (i + 1) + (r.artistName ? " · " + r.artistName : ""),
    rank: i + 1
  })).filter((x) => x.title);
}

async function loadGoogle(f) {
  if (!google.enabled()) throw new Error("not set up (no GOOGLE_PLACES_KEY variable)");
  const places = await cached("g:" + f.query + NEAR.label, 12 * HOURS,
    () => google.topRated(f.query + " near " + NEAR.label, NEAR.lat, NEAR.lon));
  return places.slice(0, 12).map((p) => ({
    title: p.name,
    link: p.mapsUrl,
    summary: [p.rating ? p.rating.toFixed(1) + "★ (" + p.ratings.toLocaleString("en-US") + " reviews)" : "", p.cuisine, p.where]
      .filter(Boolean).join(" · "),
    city: p.where,
    cuisine: p.cuisine,
    address: p.address,
    lat: p.lat,
    lon: p.lon,
    rating: p.rating
  }));
}

function loadSection(f) {
  if (f.type === "apple") return loadApple(f);
  if (f.type === "google") return loadGoogle(f);
  return loadRss(f);
}

function publicSection(f) {
  return { id: f.id, source: f.source, title: f.title, about: f.about, pick: !!f.pick };
}

/* ------------------------------- router ------------------------------- */

module.exports = function discoverRouter(auth, wrap) {
  const r = express.Router();

  // Open this in a browser to see which discovery feeds answer this server.
  r.get("/check", wrap(async (req, res) => {
    const seen = new Set();
    const all = [];
    Object.keys(FEEDS).forEach((k) => FEEDS[k].forEach((f) => {
      if (seen.has(f.id)) return;
      seen.add(f.id);
      all.push(f);
    }));
    const checks = await Promise.all(all.map(async (f) => {
      const t = Date.now();
      try { const items = await loadSection(f); return { feed: f.title, ok: items.length > 0, items: items.length, ms: Date.now() - t }; }
      catch (e) { return { feed: f.title, ok: false, error: (e && e.message) || String(e), ms: Date.now() - t }; }
    }));
    res.json({ checks });
  }));

  r.get("/:kind", auth, wrap(async (req, res) => {
    const feeds = FEEDS[req.params.kind] || [];
    const sections = await Promise.all(feeds.map(async (f) => {
      try {
        const items = await loadSection(f);
        return Object.assign(publicSection(f), { ok: true, items });
      } catch (e) {
        console.error("Discovery feed failed:", f.id, e.message);
        return Object.assign(publicSection(f), { ok: false, items: [] });
      }
    }));
    res.json({ sections: sections.filter((s) => s.ok && s.items.length) });
  }));

  return r;
};

// For tests.
module.exports.parseFeed = parseFeed;
module.exports.splitMusicTitle = splitMusicTitle;
