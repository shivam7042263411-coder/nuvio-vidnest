/**
 * Reanime.cz subtitle addon for Nuvio.
 *
 * Nuvio's JS plugin API only turns `getStreams` results into playable streams,
 * and a stream result without a video url is dropped. Subtitle-only delivery is
 * the Stremio addon protocol, which Nuvio reads through SubtitleRepository
 * (`/subtitles/{type}/{id}.json`). This addon speaks that protocol.
 *
 * Reanime is a SvelteKit site whose catalogue is server-rendered and whose
 * player embed publishes the real subtitle files in plain text:
 *
 *   /api/flix/<anilistId>/<episode>?mal=<malId>
 *     -> servers[].dataLink = https://flixcloud.cc/e/<aid>?v=N
 *   https://flixcloud.cc/e/<aid>?v=N
 *     -> subtitles:[{url:"…/<id>_eng_3.ass",language:"English (…)",format:"ass",default:true}, …]
 *
 * The `?v=N` variants share the same `aid` and the same tracks, so embed pages
 * are deduped by aid. Only .ass/.ssa are returned; Reanime also lists .srt and
 * .sup, which are deliberately dropped.
 *
 * Ids: Nuvio passes anime catalogue ids as `kitsu:11:45` (value:episode) and
 * TMDB ids as `tmdb:123:2:1` (value:season:episode). ani.zip maps any of those
 * to an AniList id, which is what Reanime keys its player on. A TMDB season >
 * 1 is walked through AniList's SEQUEL relations because anime seasons are
 * separate AniList entries behind one TMDB show id.
 *
 * No dependencies: Node 18+ global fetch and node:http only.
 */

"use strict";

const http = require("node:http");

const REANIME = "https://reanime.cz";
const ANIZIP = "https://api.ani.zip/mappings";
const ARM = "https://arm.haglund.dev/api/v2/ids";
const ANILIST = "https://graphql.anilist.co";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

// Reanime's API and its embed both accept a plain browser UA. The subtitle CDN
// (fetch2.subtites4you.com) is public and needs no headers, so returned URLs
// stay standalone — Nuvio's external-player cache drops per-subtitle headers.
const API_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json",
  "Referer": REANIME + "/"
};
const PAGE_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html",
  "Referer": REANIME + "/"
};

// Nuvio abandons a subtitle addon after 20s; each hop gets 6s so a dead host
// fails fast instead of starving the others.
const TIMEOUT_MS = 6000;

const MANIFEST = require("./manifest.json");

const ANIZIP_KEYS = {
  kitsu: "kitsu_id",
  mal: "mal_id",
  myanimelist: "mal_id",
  anilist: "anilist_id",
  anidb: "anidb_id",
  tmdb: "themoviedb_id",
  tvdb: "thetvdb_id",
  imdb: "imdb_id"
};

// ani.zip covers every source above. ARM is the fallback for the ids it keys
// natively (anime catalogues only; TMDB/TVDB/IMDb are not anime there).
const ARM_SOURCES = {
  kitsu: "kitsu",
  mal: "myanimelist",
  myanimelist: "myanimelist",
  anilist: "anilist",
  anidb: "anidb"
};

const LANGUAGE_CODES = {
  english: "en",
  japanese: "ja",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  russian: "ru",
  arabic: "ar",
  hindi: "hi",
  korean: "ko",
  chinese: "zh"
};

function request(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  return fetch(url, Object.assign({}, options, { signal: controller.signal }))
    .then((response) => {
      if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
      return response.text();
    })
    .finally(() => clearTimeout(timer));
}

async function requestJson(url, options) {
  return JSON.parse(await request(url, options));
}

// "kitsu:11:45" -> value "11", episode 45. "tmdb:123:2:1" -> season 2, episode
// 1. "tt1234567:2:1" and bare digits follow the TMDB shape.
function parseId(rawId) {
  const id = String(rawId == null ? "" : rawId).trim();
  let match = /^(kitsu|mal|myanimelist|anilist|anidb):(\d+)(?::(\d+))?$/i.exec(id);
  if (match) {
    return { source: match[1].toLowerCase(), value: match[2], season: 0, episode: match[3] ? Number(match[3]) : 0 };
  }
  match = /^(tmdb|tvdb):(\d+)(?::(\d+))?(?::(\d+))?$/i.exec(id);
  if (match) {
    return {
      source: match[1].toLowerCase(),
      value: match[2],
      season: match[3] ? Number(match[3]) : 0,
      episode: match[4] ? Number(match[4]) : 0
    };
  }
  match = /^(tt\d{5,})(?::(\d+))?(?::(\d+))?$/i.exec(id);
  if (match) {
    return { source: "imdb", value: match[1], season: match[2] ? Number(match[2]) : 0, episode: match[3] ? Number(match[3]) : 0 };
  }
  match = /^(\d+)(?::(\d+))?(?::(\d+))?$/.exec(id);
  if (match) {
    return { source: "tmdb", value: match[1], season: match[2] ? Number(match[2]) : 0, episode: match[3] ? Number(match[3]) : 0 };
  }
  return null;
}

async function mapIds(source, value) {
  const key = ANIZIP_KEYS[source];
  if (!key) return null;
  try {
    const body = await requestJson(ANIZIP + "?" + key + "=" + encodeURIComponent(value));
    const mappings = body && body.mappings;
    if (mappings && mappings.anilist_id) {
      return { anilist: Number(mappings.anilist_id), mal: Number(mappings.mal_id) || 0 };
    }
  } catch (e) {}

  const armSource = ARM_SOURCES[source];
  if (!armSource) return null;
  try {
    const body = await requestJson(ARM + "?source=" + armSource + "&id=" + encodeURIComponent(value), {
      Accept: "application/json"
    });
    if (body && body.anilist) return { anilist: Number(body.anilist), mal: Number(body.myanimelist) || 0 };
  } catch (e) {}
  return null;
}

// TMDB puts every anime season behind one show id, while AniList (and Reanime)
// key each season separately. Walk the SEQUEL chain to reach season N.
// shortcut: chains built from prequels/side stories are not followed; extend if
// a multi-season show resolves to the wrong AniList entry.
async function nextSeason(anilistId) {
  const query =
    "query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id type format}}}}}";
  try {
    const body = await requestJson(ANILIST, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables: { id: anilistId } })
    });
    const edges =
      body && body.data && body.data.Media && body.data.Media.relations && body.data.Media.relations.edges;
    const sequel = (Array.isArray(edges) ? edges : []).find(
      (edge) =>
        edge &&
        edge.relationType === "SEQUEL" &&
        edge.node &&
        edge.node.type === "ANIME" &&
        edge.node.format !== "MOVIE"
    );
    return sequel ? Number(sequel.node.id) || 0 : 0;
  } catch (e) {
    return 0;
  }
}

async function seasonAnilist(anilistId, season) {
  let current = anilistId;
  for (let step = 1; step < season; step++) {
    const next = await nextSeason(current);
    if (!next) return anilistId;
    current = next;
  }
  return current;
}

// One request returns every mirror; sub and dub mirrors repeat the same aid, so
// the embed pages are fetched once per distinct aid.
async function playerLinks(anilistId, malId, episode) {
  const query = malId ? "?mal=" + malId : "";
  const body = await requestJson(
    REANIME + "/api/flix/" + anilistId + "/" + episode + query,
    { headers: API_HEADERS }
  );
  const servers = Array.isArray(body && body.servers) ? body.servers : [];
  const links = [];
  for (const server of servers) {
    const dataLink = server && server.dataLink;
    if (!dataLink) continue;
    const match = /\/e\/([^/?#]+)/.exec(String(dataLink));
    const key = match ? match[1] : String(dataLink);
    if (!links.some((link) => link.key === key)) links.push({ key: key, url: String(dataLink) });
  }
  return links;
}

// The embed renders its data as plain JS: {url:"…",language:"…",format:"…",default:true}.
// Fields are read independently so a reordered key or an added field does not
// drop every track. Only subtitle objects carry a `url:` key.
function parseSubtitleTracks(html) {
  const tracks = [];
  const pattern = /\{[^{}]*url:"([^"]+)"[^{}]*\}/g;
  let match;
  while ((match = pattern.exec(String(html || "")))) {
    const body = match[0];
    const language = /language:"([^"]*)"/.exec(body);
    const format = /format:"([^"]*)"/.exec(body);
    tracks.push({
      url: match[1],
      language: language ? language[1] : "",
      format: format ? format[1].toLowerCase() : "",
      isDefault: /\bdefault:true\b/.test(body)
    });
  }
  return tracks;
}

function isAss(track) {
  const path = String(track.url).split("?")[0];
  return /\.(ass|ssa)$/i.test(path) || track.format === "ass" || track.format === "ssa";
}

function languageCode(label) {
  const first = String(label || "").trim().toLowerCase().split(/[\s(\[]/)[0];
  return LANGUAGE_CODES[first] || "en";
}

function shortHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

async function getSubtitles(mediaType, rawId) {
  const parsed = parseId(rawId);
  if (!parsed) return [];

  // An AniList id is already what Reanime keys on; skip the mapping hop.
  const mapping =
    parsed.source === "anilist"
      ? { anilist: Number(parsed.value), mal: 0 }
      : await mapIds(parsed.source, parsed.value);
  if (!mapping || !mapping.anilist) return [];

  const anilistId = parsed.season > 1 ? await seasonAnilist(mapping.anilist, parsed.season) : mapping.anilist;
  const episode = parsed.episode > 0 ? parsed.episode : 1;

  let links;
  try {
    links = await playerLinks(anilistId, mapping.mal, episode);
  } catch (e) {
    return [];
  }
  if (!links.length) return [];

  const pages = await Promise.all(
    links.map((link) => request(link.url, { headers: PAGE_HEADERS }).catch(() => ""))
  );

  const seen = new Set();
  const subtitles = [];
  for (const page of pages) {
    for (const track of parseSubtitleTracks(page)) {
      if (!isAss(track) || seen.has(track.url)) continue;
      seen.add(track.url);
      subtitles.push({
        id: "reanime-" + shortHash(track.url),
        url: track.url,
        lang: languageCode(track.language),
        label: track.language || "Reanime"
      });
    }
  }
  return subtitles;
}

function send(response, status, body, contentType) {
  response.writeHead(status, {
    "Content-Type": contentType || "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=300"
  });
  response.end(body);
}

function createServer() {
  return http.createServer(async (request_, response) => {
    try {
      const url = new URL(request_.url, "http://localhost");
      if (url.pathname === "/manifest.json") {
        return send(response, 200, JSON.stringify(MANIFEST));
      }
      if (url.pathname === "/" || url.pathname === "/health") {
        return send(response, 200, JSON.stringify({ ok: true, addon: MANIFEST.name }));
      }

      // /subtitles/<type>/<id>.json and /subtitles/<type>/<id>/<extra>.json
      const match = /^\/subtitles\/([^/]+)\/(.+)\.json$/.exec(url.pathname);
      if (!match) return send(response, 404, JSON.stringify({ error: "not found" }));

      const type = decodeURIComponent(match[1]);
      const id = decodeURIComponent(match[2].split("/")[0]);
      const subtitles = await getSubtitles(type, id);
      return send(response, 200, JSON.stringify({ subtitles: subtitles }));
    } catch (e) {
      // A subtitle addon must always answer, even on bad input.
      return send(response, 200, JSON.stringify({ subtitles: [] }));
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 7000;
  createServer().listen(port, () => {
    console.log(MANIFEST.name + " on http://localhost:" + port + "/manifest.json");
  });
}

module.exports = {
  MANIFEST: MANIFEST,
  createServer: createServer,
  getSubtitles: getSubtitles,
  parseId: parseId,
  parseSubtitleTracks: parseSubtitleTracks,
  isAss: isAss,
  languageCode: languageCode
};