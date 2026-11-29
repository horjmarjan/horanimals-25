// Place lookup, photo suggestions and photo fetching for restaurants and destinations.
// Everything here uses free services that need no account or key:
//   - OpenStreetMap's Nominatim for finding a place and its address
//   - Wikidata and Wikimedia Commons for photos (free to reuse with a credit line)
"use strict";

const express = require("express");
const google = require("./google");

const NOMINATIM = process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org";
const COMMONS_API = process.env.COMMONS_API || "https://commons.wikimedia.org/w/api.php";
const WIKIDATA_API = process.env.WIKIDATA_API || "https://www.wikidata.org/w/api.php";
const PHOTON = process.env.PHOTON_URL || "https://photon.komoot.io";
const FILEPATH = process.env.COMMONS_FILEPATH || "https://commons.wikimedia.org/wiki/Special:FilePath/";
const IMAGE_HOSTS = (process.env.IMAGE_HOSTS || "upload.wikimedia.org,commons.wikimedia.org").split(",");
const USER_AGENT = "Horanimals25/1.0 (private family list site; https://github.com/horjmarjan)";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/* ------------------------------ helpers ------------------------------- */

// Nominatim asks for no more than one request a second, so lookups wait their turn.
let nominatimQueue = Promise.resolve();
function nominatimTurn() {
  const turn = nominatimQueue.then(() => new Promise((r) => setTimeout(r, 1100)));
  const mine = nominatimQueue;
  nominatimQueue = turn;
  return mine;
}

const cache = new Map();
function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = fn().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error("Lookup service answered " + r.status);
  return r.json();
}

function stripHtml(s) {
  return String(s || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }

/* ---------------------------- place search ---------------------------- */

function formatAddress(a) {
  if (!a) return "";
  const street = [a.house_number, a.road].filter(Boolean).join(" ");
  const town = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality || "";
  const parts = [street, town, a.state, a.postcode, a.country].filter(Boolean);
  return parts.join(", ");
}

function shortWhere(a) {
  if (!a) return "";
  const town = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality || a.county || "";
  const region = a.state || a.region || "";
  const country = a.country_code === "us" && region ? "" : (a.country || "");
  return [town, region, country].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(", ");
}

// Photon is a second free address finder, used when OpenStreetMap's own one says no
// (it sometimes refuses requests from shared cloud servers like Railway's).
const EAT_TAGS = ["amenity:restaurant", "amenity:cafe", "amenity:bar", "amenity:pub", "amenity:fast_food",
  "amenity:ice_cream", "amenity:biergarten", "amenity:food_court", "shop:bakery", "shop:deli", "shop:pastry", "shop:wine",
  "craft:brewery", "craft:winery", "tourism:hotel"];
const TRIP_TAGS = ["place", "tourism", "natural", "boundary:national_park", "leisure:park", "historic", "landuse:winter_sports"];
const EAT_CATEGORIES = ["amenity", "shop", "craft", "tourism", "leisure"];

// Words like "restaurant" (and its common misspellings) only confuse the finders.
function cleanQuery(q, kind) {
  if (kind !== "place") return q;
  const cleaned = q.replace(/\b(the\s+)?(rest[a-z]*r[a-z]*n[a-z]*t|resto|restraunt|diner|eatery|food|place)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  return cleaned.length >= 2 ? cleaned : q;
}

async function searchPhoton(q, opts) {
  opts = opts || {};
  const params = new URLSearchParams({ q, limit: String(opts.limit || 6), lang: "en" });
  (opts.tags || []).forEach((t) => params.append("osm_tag", t));
  if (opts.lat !== null && opts.lat !== undefined && opts.lon !== null && opts.lon !== undefined) {
    params.set("lat", String(opts.lat)); params.set("lon", String(opts.lon));
    params.set("location_bias_scale", "0.3"); params.set("zoom", "10");
  }
  const url = PHOTON + "/api/?" + params;
  const j = await getJson(url);
  return ((j && j.features) || []).map((f) => {
    const p = f.properties || {};
    const c = (f.geometry && f.geometry.coordinates) || [];
    const a = {
      house_number: p.housenumber, road: p.street, city: p.city || p.town || p.village || p.locality || p.district,
      state: p.state, postcode: p.postcode, country: p.country, country_code: String(p.countrycode || "").toLowerCase(), county: p.county
    };
    const t = { N: "node", W: "way", R: "relation" }[p.osm_type] || "";
    return {
      name: p.name || [p.housenumber, p.street].filter(Boolean).join(" ") || a.city || "",
      address: formatAddress(a),
      where: shortWhere(a),
      lat: num(c[1]),
      lon: num(c[0]),
      type: String(p.osm_value || p.type || "").replace(/_/g, " "),
      website: "",
      cuisine: "",
      wikidata: "",
      osmUrl: t && p.osm_id ? "https://www.openstreetmap.org/" + t + "/" + p.osm_id : "",
      category: p.osm_key || ""
    };
  }).filter((p) => p.name && p.lat !== null && p.lon !== null);
}

function distKm(a, lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return 0;
  const r = Math.PI / 180;
  const x = (a.lon - lon) * r * Math.cos(((a.lat + lat) / 2) * r);
  const y = (a.lat - lat) * r;
  return Math.sqrt(x * x + y * y) * 6371;
}

// Finds restaurants (kind "place") or destinations (kind "trip"), nearest to `near` first when given.
async function searchPlaces(rawQ, opts) {
  const kind = opts.kind === "trip" ? "trip" : "place";
  if (google.enabled()) {
    try {
      const g = await google.search(rawQ, opts);
      if (kind === "place") g.sort((a, b) => Number(b.isFood) - Number(a.isFood));
      if (g.length) return g;
    } catch (e) {
      console.error("Google search failed, using the free finders:", e.message);
    }
  }
  const q = cleanQuery(rawQ, kind);
  const near = { lat: opts.lat, lon: opts.lon };
  const jobs = [
    searchPhoton(q, { tags: kind === "place" ? EAT_TAGS : TRIP_TAGS, lat: near.lat, lon: near.lon, limit: 8 }).catch((e) => { console.error("Photon failed:", e.message); return []; }),
    searchNominatim(q).catch((e) => { console.error("Nominatim failed:", e.message); return []; })
  ];
  const [photon, nom] = await Promise.all(jobs);
  const roads = /^(highway|railway|waterway|power|route)$/;
  let good = nom.filter((p) => kind === "place" ? EAT_CATEGORIES.includes(p.category) : !roads.test(p.category));
  // Nominatim has websites and photos links, so prefer its copy of a place both found.
  const merged = good.slice();
  photon.forEach((p) => {
    if (!merged.some((m) => m.name.toLowerCase() === p.name.toLowerCase() && distKm(m, p.lat, p.lon) < 0.3)) merged.push(p);
  });
  if (near.lat !== null && near.lat !== undefined && kind === "place") {
    merged.sort((a, b) => distKm(a, near.lat, near.lon) - distKm(b, near.lat, near.lon));
  }
  if (merged.length) return merged.slice(0, 8);
  // Nothing matched as a restaurant or destination: show whatever came back rather than nothing.
  const any = await searchPhoton(q, { lat: near.lat, lon: near.lon }).catch(() => []);
  return any.filter((p) => !roads.test(p.category)).slice(0, 6);
}

async function searchNominatim(q) {
  await nominatimTurn();
  const url = NOMINATIM + "/search?" + new URLSearchParams({
    q, format: "jsonv2", addressdetails: "1", extratags: "1", namedetails: "1", limit: "6"
  });
  const rows = await getJson(url);
  return (rows || []).map((r) => {
    const a = r.address || {};
    const x = r.extratags || {};
    const name = (r.namedetails && (r.namedetails["name:en"] || r.namedetails.name)) || r.name || String(r.display_name || "").split(",")[0];
    return {
      name,
      address: formatAddress(a) || r.display_name || "",
      where: shortWhere(a),
      lat: num(r.lat),
      lon: num(r.lon),
      type: String(r.type || r.category || "").replace(/_/g, " "),
      website: x.website || x["contact:website"] || x.url || "",
      cuisine: x.cuisine ? x.cuisine.split(";").map((c) => c.replace(/_/g, " ")).join(", ") : "",
      wikidata: /^Q\d+$/.test(x.wikidata || "") ? x.wikidata : "",
      osmUrl: r.osm_type && r.osm_id ? "https://www.openstreetmap.org/" + r.osm_type + "/" + r.osm_id : "",
      category: r.category || ""
    };
  }).filter((p) => p.lat !== null && p.lon !== null);
}

/* ---------------------------- photo finder ---------------------------- */

const IMAGE_PROPS = {
  prop: "imageinfo",
  iiprop: "url|extmetadata|mime|size",
  iiurlwidth: "480",
  iiextmetadatafilter: "Artist|LicenseShortName|ObjectName|ImageDescription"
};

function toPhoto(page) {
  const ii = page && page.imageinfo && page.imageinfo[0];
  if (!ii || !/^image\/(jpeg|png|webp)$/.test(ii.mime || "")) return null;
  if (ii.width && ii.width < 400) return null;
  const m = ii.extmetadata || {};
  const artist = stripHtml(m.Artist && m.Artist.value).slice(0, 120);
  const license = stripHtml(m.LicenseShortName && m.LicenseShortName.value).slice(0, 60);
  const caption = stripHtml((m.ObjectName && m.ObjectName.value) || (m.ImageDescription && m.ImageDescription.value)).slice(0, 140);
  return {
    file: String(page.title || "").replace(/^File:/, ""),
    thumb: ii.thumburl || ii.url,
    page: ii.descriptionurl || "",
    caption,
    credit: [artist || "Unknown photographer", license, "Wikimedia Commons"].filter(Boolean).join(" · ")
  };
}

async function commonsQuery(params) {
  const url = COMMONS_API + "?" + new URLSearchParams(Object.assign({ action: "query", format: "json", formatversion: "2", origin: "*" }, IMAGE_PROPS, params));
  const j = await getJson(url);
  const pages = (j.query && j.query.pages) || [];
  return pages
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .map(toPhoto).filter(Boolean);
}

async function wikidataImages(qid) {
  if (!qid) return [];
  const url = WIKIDATA_API + "?" + new URLSearchParams({ action: "wbgetentities", ids: qid, props: "claims", format: "json" });
  const j = await getJson(url);
  const ent = j.entities && j.entities[qid];
  const claims = (ent && ent.claims) || {};
  const files = [];
  ["P18", "P8592", "P5775", "P3451"].forEach((p) => (claims[p] || []).forEach((c) => {
    const v = c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value;
    if (typeof v === "string") files.push("File:" + v);
  }));
  if (!files.length) return [];
  return commonsQuery({ titles: files.slice(0, 6).join("|") });
}

async function findPhotos({ name, where, lat, lon, wikidata, kind }) {
  const tasks = [];
  if (wikidata) tasks.push(wikidataImages(wikidata).catch(() => []));
  if (name) {
    const words = [name, kind === "trip" ? "" : (where || "").split(",")[0]].filter(Boolean).join(" ");
    tasks.push(commonsQuery({ generator: "search", gsrnamespace: "6", gsrsearch: words + " filetype:bitmap", gsrlimit: "10" }).catch(() => []));
  }
  if (lat !== null && lon !== null) {
    tasks.push(commonsQuery({
      generator: "geosearch", ggscoord: lat + "|" + lon, ggsnamespace: "6", ggslimit: "10",
      ggsradius: kind === "trip" ? "3000" : "120"
    }).catch(() => []));
  }
  const groups = await Promise.all(tasks);
  const seen = new Set();
  const out = [];
  // Take turns from each source so the best of each shows first.
  for (let i = 0; i < 12; i++) {
    for (const g of groups) {
      const p = g[i];
      if (p && !seen.has(p.file)) { seen.add(p.file); out.push(p); }
    }
  }
  return out.slice(0, 12);
}

/* ------------------------------- router ------------------------------- */

module.exports = function placesRouter(auth, wrap) {
  const r = express.Router();

  // Open this in a browser to see whether the free lookup services answer this server.
  r.get("/check", wrap(async (req, res) => {
    async function probe(name, fn) {
      const t = Date.now();
      const limit = new Promise((_, rej) => setTimeout(() => rej(new Error("no answer within 15 seconds")), 15000));
      try { const n = await Promise.race([fn(), limit]); return { service: name, ok: true, results: n, ms: Date.now() - t }; }
      catch (e) { return { service: name, ok: false, error: (e && e.message) || String(e), ms: Date.now() - t }; }
    }
    const checks = await Promise.all([
      google.enabled()
        ? probe("Google Places", async () => (await google.search("Eiffel Tower", {})).length)
        : Promise.resolve({ service: "Google Places", ok: false, error: "not set up (no GOOGLE_PLACES_KEY variable)" }),
      probe("OpenStreetMap address finder", async () => (await searchNominatim("Eiffel Tower")).length),
      probe("Photon address finder", async () => (await searchPhoton("Eiffel Tower")).length),
      probe("Wikimedia photos", async () => (await commonsQuery({ generator: "search", gsrnamespace: "6", gsrsearch: "Eiffel Tower", gsrlimit: "2" })).length)
    ]);
    res.json({ checks });
  }));

  r.get("/search", auth, wrap(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 200);
    if (q.length < 2) return res.json({ places: [] });
    const opts = {
      kind: req.query.kind === "trip" ? "trip" : "place",
      lat: req.query.lat ? num(req.query.lat) : null,
      lon: req.query.lon ? num(req.query.lon) : null
    };
    if (opts.lat !== null) opts.lat = Math.round(opts.lat * 10) / 10;
    if (opts.lon !== null) opts.lon = Math.round(opts.lon * 10) / 10;
    try {
      const key = "s:" + opts.kind + ":" + opts.lat + ":" + opts.lon + ":" + q.toLowerCase();
      const places = await cached(key, 24 * 3600 * 1000, () => searchPlaces(q, opts));
      res.json({ places });
    } catch (e) {
      console.error("place search failed:", e.message);
      res.status(502).json({ error: "The address finder isn't answering right now. Try again in a minute, or type the address yourself." });
    }
  }));

  r.get("/photos", auth, wrap(async (req, res) => {
    const args = {
      name: String(req.query.name || "").trim().slice(0, 120),
      where: String(req.query.where || "").trim().slice(0, 120),
      lat: req.query.lat !== undefined && req.query.lat !== "" ? num(req.query.lat) : null,
      lon: req.query.lon !== undefined && req.query.lon !== "" ? num(req.query.lon) : null,
      wikidata: /^Q\d+$/.test(String(req.query.wikidata || "")) ? String(req.query.wikidata) : "",
      kind: req.query.kind === "trip" ? "trip" : "place"
    };
    const googleId = /^[A-Za-z0-9_-]{10,300}$/.test(String(req.query.googleId || "")) ? String(req.query.googleId) : "";
    if (googleId && google.enabled()) {
      try {
        const d = await cached("g:" + googleId, 30 * 60 * 1000, () => google.details(googleId));
        if (d.photos.length) return res.json({ photos: d.photos, website: d.website, source: "google" });
      } catch (e) {
        console.error("Google details failed:", e.message);
      }
    }
    try {
      const key = "p:" + JSON.stringify(args);
      const photos = await cached(key, 6 * 3600 * 1000, () => findPhotos(args));
      res.json({ photos });
    } catch (e) {
      console.error("photo search failed:", e.message);
      res.status(502).json({ error: "Couldn't look for photos right now. Try again in a minute." });
    }
  }));

  // Fetches one Wikimedia Commons photo so the site can shrink and save it like any other photo.
  r.get("/image", auth, wrap(async (req, res) => {
    let url;
    const direct = String(req.query.url || "");
    if (direct) {
      let u;
      try { u = new URL(direct); } catch (e) { return res.status(400).json({ error: "Bad photo address." }); }
      if (u.protocol !== "https:" || !/(^|\.)googleusercontent\.com$/.test(u.hostname)) return res.status(400).json({ error: "Bad photo address." });
      url = u.toString();
    } else {
      const file = String(req.query.file || "").replace(/^File:/, "").trim();
      if (!file || file.length > 250) return res.status(400).json({ error: "Bad file." });
      url = FILEPATH + encodeURIComponent(file.replace(/ /g, "_")) + "?width=1600";
    }
    let resp;
    try {
      resp = await fetch(url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(20000) });
    } catch (e) {
      return res.status(502).json({ error: "Couldn't fetch that photo." });
    }
    let host = "";
    try { host = new URL(resp.url).hostname; } catch (e) { host = ""; }
    const type = resp.headers.get("content-type") || "";
    const hostOk = IMAGE_HOSTS.includes(host) || /(^|\.)googleusercontent\.com$/.test(host);
    if (!resp.ok || !/^image\/(jpeg|png|webp)/.test(type) || !hostOk) {
      return res.status(502).json({ error: "Couldn't fetch that photo." });
    }
    const len = Number(resp.headers.get("content-length") || 0);
    if (len > MAX_IMAGE_BYTES) return res.status(413).json({ error: "That photo is too big." });
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) return res.status(413).json({ error: "That photo is too big." });
    res.set("Content-Type", type.split(";")[0]);
    res.set("Cache-Control", "private, max-age=86400");
    res.send(buf);
  }));

  return r;
};
