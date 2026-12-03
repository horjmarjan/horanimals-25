// Google Places (New): better restaurant search and real photos.
// Only used when the GOOGLE_PLACES_KEY variable is set on Railway. The key stays on the
// server; the website never sees it.
"use strict";

const BASE = process.env.GOOGLE_PLACES_URL || "https://places.googleapis.com/v1";

function key() { return (process.env.GOOGLE_PLACES_KEY || "").trim(); }
function enabled() { return !!key(); }

async function call(path, opts) {
  opts = opts || {};
  const r = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: Object.assign({
      "X-Goog-Api-Key": key(),
      "Content-Type": "application/json"
    }, opts.fieldMask ? { "X-Goog-FieldMask": opts.fieldMask } : {}),
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(12000)
  });
  const text = await r.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch (e) { j = {}; }
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ("Google answered " + r.status);
    throw new Error(msg);
  }
  return j;
}

function comp(place, type, short) {
  const c = (place.addressComponents || []).find((x) => (x.types || []).includes(type));
  return c ? (short ? c.shortText : c.longText) : "";
}

function whereOf(place) {
  const town = comp(place, "locality") || comp(place, "postal_town") || comp(place, "sublocality") ||
    comp(place, "administrative_area_level_2");
  const region = comp(place, "administrative_area_level_1", true);
  const cc = comp(place, "country", true);
  const country = cc === "US" ? "" : comp(place, "country");
  return [town, region, country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(", ");
}

const FOODISH = /restaurant|cafe|coffee|bar|pub|bakery|food|meal|diner|brewery|winery|ice_cream|steak|pizza|sushi|deli/;

async function search(q, opts) {
  const body = { textQuery: q, maxResultCount: 8, languageCode: "en" };
  if (opts.lat !== null && opts.lat !== undefined && opts.lon !== null && opts.lon !== undefined) {
    body.locationBias = { circle: { center: { latitude: opts.lat, longitude: opts.lon }, radius: 50000 } };
  }
  const j = await call("/places:searchText", {
    method: "POST",
    body,
    fieldMask: "places.id,places.displayName,places.formattedAddress,places.location,places.types,places.primaryType,places.primaryTypeDisplayName,places.addressComponents"
  });
  return (j.places || []).map((p) => {
    const typeName = (p.primaryTypeDisplayName && p.primaryTypeDisplayName.text) || "";
    const isFood = FOODISH.test(String(p.primaryType || "")) || (p.types || []).some((t) => FOODISH.test(t));
    return {
      name: (p.displayName && p.displayName.text) || "",
      address: p.formattedAddress || "",
      where: whereOf(p),
      lat: p.location ? p.location.latitude : null,
      lon: p.location ? p.location.longitude : null,
      type: typeName.toLowerCase(),
      website: "",
      cuisine: isFood && typeName && !/^restaurant$/i.test(typeName) ? typeName.replace(/ restaurant$/i, "") : "",
      wikidata: "",
      osmUrl: "",
      googleId: p.id || "",
      isFood
    };
  }).filter((p) => p.name && p.lat !== null && p.lon !== null);
}

// Photos plus the website, fetched only once someone picks a place.
async function details(placeId) {
  const j = await call("/places/" + encodeURIComponent(placeId), {
    fieldMask: "photos,websiteUri,googleMapsUri"
  });
  const photos = [];
  for (const ph of (j.photos || []).slice(0, 8)) {
    try {
      const m = await call("/" + ph.name + "/media?maxWidthPx=1600&skipHttpRedirect=true");
      if (!m.photoUri) continue;
      const who = (ph.authorAttributions || [])[0] || {};
      photos.push({
        file: "",
        google: true,
        url: m.photoUri,
        thumb: m.photoUri,
        page: who.uri || j.googleMapsUri || "",
        caption: "",
        credit: (who.displayName ? who.displayName + " · " : "") + "Google Maps"
      });
    } catch (e) {
      console.error("Google photo failed:", e.message);
    }
  }
  return { photos, website: j.websiteUri || "", mapsUrl: j.googleMapsUri || "" };
}

// Highly rated restaurants around a point, for the Discovery page. Cached by the caller.
async function topRated(q, lat, lon) {
  const j = await call("/places:searchText", {
    method: "POST",
    body: {
      textQuery: q, maxResultCount: 20, languageCode: "en", includedType: "restaurant",
      locationBias: { circle: { center: { latitude: lat, longitude: lon }, radius: 16000 } }
    },
    fieldMask: "places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName,places.addressComponents,places.rating,places.userRatingCount,places.googleMapsUri"
  });
  return (j.places || []).map((p) => {
    const typeName = (p.primaryTypeDisplayName && p.primaryTypeDisplayName.text) || "";
    return {
      name: (p.displayName && p.displayName.text) || "",
      address: p.formattedAddress || "",
      where: whereOf(p),
      lat: p.location ? p.location.latitude : null,
      lon: p.location ? p.location.longitude : null,
      cuisine: typeName && !/^restaurant$/i.test(typeName) ? typeName.replace(/ restaurant$/i, "") : "",
      rating: Number(p.rating) || 0,
      ratings: Number(p.userRatingCount) || 0,
      mapsUrl: p.googleMapsUri || ""
    };
  }).filter((p) => p.name && p.ratings >= 100)
    // Favor places that are both well rated and well reviewed.
    .sort((a, b) => (b.rating + Math.log10(b.ratings) / 10) - (a.rating + Math.log10(a.ratings) / 10));
}

module.exports = { enabled, search, details, topRated };
