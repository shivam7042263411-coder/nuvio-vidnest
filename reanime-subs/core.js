/**
 * Reanime.cz subtitle addon for Nuvio — shared core.
 *
 * Nuvio's JS plugin API only turns `getStreams` results into playable streams,
 * and a stream result without a video url is dropped. Subtitle-only delivery is
 * the Stremio addon protocol, which Nuvio reads through SubtitleRepository
 * (`/subtitles/{type}/{id}.json`). This module implements that protocol as a
 * plain fetch handler, so the same code runs on Node and on serverless hosts
 * (Cloudflare Workers, Deno Deploy).
 *
 * Reanime is a SvelteKit site whose catalogue is server-rendered and whose
 * player embed publishes the real subtitle files in plain text:
 *
 *   /api/flix/<anilistId>/<episode>?mal=<malId>
 *     -> servers[].dataLink = https://flixcloud.cc/e/<aid>?v=N
 *   https://flixcloud.cc/e/<aid>?v=N
 *     -> subtitles:[{url:".../<id>_eng_3.ass",language:"English (...)",format:"ass",default:true}, ...]
 *
 * The `?v=N` variants share the same `aid` and the same tracks, so embed pages
 * are deduped by aid. Only English .ass/.ssa full-dialogue tracks are returned:
 * Reanime also lists .srt/.sup, other languages, and signs-only/forced tracks,
 * which are dropped because a player that picks one looks mistimed.
 *
 * Ids: Nuvio passes anime catalogue ids as `kitsu:11:45` (value:episode) and
 * TMDB ids as `tmdb:123:2:1` (value:season:episode). ani.zip maps any of those
 * to an AniList id, which is what Reanime keys its player on. A TMDB season >
 * 1 is walked through AniList's SEQUEL relations because anime seasons are
 * separate AniList entries behind one TMDB show id.
 *
 * Geometry: subtitle files are proxied through this addon (`/sub/<encoded>.ass`)
 * so every release is rewritten to one fixed position and size before Nuvio
 * renders it. See normalize.js.
 *
 * No dependencies: global fetch, AbortController, URL and Response only.
 */

import { normalizeAss } from "./normalize.js";
import { embedAssFont } from "./font.js";

const REANIME = "https://reanime.cz";
const ANIZIP = "https://api.ani.zip/mappings";
const ARM = "https://arm.haglund.dev/api/v2/ids";
// Kitsu is the only anime relation database that answers Cloudflare Workers:
// AniList blocks their egress outright with a 403.
const KITSU = "https://kitsu.io/api/edge";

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
// The subtitle body is fetched on its own request (Nuvio's 20s addon timeout
// does not apply), so it can afford a little longer for large .ass files.
const SUB_TIMEOUT_MS = 15000;

// The proxy fetches whatever .ass/.ssa URL it is given, so it only reaches
// known subtitle hosts: an open proxy would let anyone route arbitrary traffic
// through the Worker. Add a provider's host here (subdomains are covered) and
// redeploy — no other change is needed, /sub/ normalizes any of them.
const SUBTITLE_HOSTS = ["subtites4you.com", "lostdreamland.cc", "subtitlecat.com"];

function allowedSubHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return SUBTITLE_HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed));
}

export const MANIFEST = {
  id: "cz.reanime.subtitles",
  version: "1.0.0",
  name: "Reanime.cz Subtitles",
  description:
    "ASS/SSA subtitles from Reanime.cz for anime episodes. Resolves Kitsu, MAL, AniList, AniDB, TMDB, TVDB and IMDb ids to Reanime's catalogue.",
  types: ["movie", "series", "anime"],
  catalogs: [],
  resources: [{ name: "subtitles", types: ["movie", "series", "anime"] }]
};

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

function request(url, options, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
export function parseId(rawId) {
  const id = String(rawId == null ? "" : rawId).trim();
  let match = /^(kitsu|mal|myanimelist|anilist|anidb):(\d+)(?::(\d+))?$/i.exec(id);
  if (match) {
    return {
      source: match[1].toLowerCase(),
      value: match[2],
      season: 0,
      episode: match[3] ? Number(match[3]) : 0,
      seasonGiven: false
    };
  }
  match = /^(tmdb|tvdb):(\d+)(?::(\d+))?(?::(\d+))?$/i.exec(id);
  if (match) {
    return {
      source: match[1].toLowerCase(),
      value: match[2],
      season: match[3] ? Number(match[3]) : 0,
      episode: match[4] ? Number(match[4]) : 0,
      seasonGiven: match[3] !== undefined
    };
  }
  match = /^(tt\d{5,})(?::(\d+))?(?::(\d+))?$/i.exec(id);
  if (match) {
    return {
      source: "imdb",
      value: match[1],
      season: match[2] ? Number(match[2]) : 0,
      episode: match[3] ? Number(match[3]) : 0,
      seasonGiven: match[2] !== undefined
    };
  }
  match = /^(\d+)(?::(\d+))?(?::(\d+))?$/.exec(id);
  if (match) {
    return {
      source: "tmdb",
      value: match[1],
      season: match[2] ? Number(match[2]) : 0,
      episode: match[3] ? Number(match[3]) : 0,
      seasonGiven: match[2] !== undefined
    };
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
      return {
        anilist: Number(mappings.anilist_id),
        mal: Number(mappings.mal_id) || 0,
        kitsu: Number(mappings.kitsu_id) || 0,
        episodes: (body && body.episodes) || {},
        titles: titlesFrom(body)
      };
    }
  } catch (e) {}

  const armSource = ARM_SOURCES[source];
  if (!armSource) return null;
  try {
    const body = await requestJson(ARM + "?source=" + armSource + "&id=" + encodeURIComponent(value), {
      Accept: "application/json"
    });
    if (body && body.anilist) {
      return {
        anilist: Number(body.anilist),
        mal: Number(body.myanimelist) || 0,
        kitsu: 0,
        episodes: {},
        titles: []
      };
    }
  } catch (e) {}
  return null;
}

// TMDB puts every anime season behind one show id, while AniList (and Reanime)
// key each season separately. Kitsu records the sequel relations, and ani.zip
// maps each Kitsu id back to AniList; neither is blocked from Workers.
// shortcut: only sequel relations are walked; a season exposed as a prequel or
// side story resolves to nothing, never to the previous season's subtitles.
async function kitsuRelations(kitsuId, role) {
  if (!kitsuId) return [];
  const query =
    "?filter%5Bsource_id%5D=" +
    encodeURIComponent(kitsuId) +
    (role ? "&filter%5Brole%5D=" + encodeURIComponent(role) : "") +
    "&include=destination&page%5Blimit%5D=20";
  try {
    const body = await requestJson(KITSU + "/media-relationships" + query, {
      headers: { Accept: "application/vnd.api+json" }
    });
    return Array.isArray(body && body.included) ? body.included : [];
  } catch (e) {
    return [];
  }
}

async function nextSeason(kitsuId) {
  const sequel = (await kitsuRelations(kitsuId, "sequel")).find(
    (row) =>
      row &&
      row.type === "anime" &&
      row.attributes &&
      String(row.attributes.subtype || "").toLowerCase() !== "movie"
  );
  return sequel ? Number(sequel.id) || 0 : 0;
}

function hasEpisode(episodes, season, episode) {
  return Object.values(episodes || {}).some(
    (row) => Number(row && row.seasonNumber) === season && Number(row && row.episodeNumber) === episode
  );
}

// A TMDB special (season 0) is its own AniList entry: Undead Unluck's Winter
// special is a sequel of the TV entry, not episode 1 of it. Find the related
// entry whose own episode list places this episode in season 0.
async function specialSeason(kitsuId, episode) {
  for (const row of await kitsuRelations(kitsuId)) {
    if (!row || row.type !== "anime" || String(row.id) === String(kitsuId)) continue;
    const mapped = await mapIds("kitsu", row.id);
    if (mapped && hasEpisode(mapped.episodes, 0, episode)) return mapped;
  }
  return null;
}

async function resolveSeason(mapping, season, episode) {
  if (season === 1) return mapping;
  if (season === 0) {
    if (hasEpisode(mapping.episodes, 0, episode)) return mapping;
    return specialSeason(mapping.kitsu, episode);
  }
  let current = mapping;
  for (let step = 1; step < season; step++) {
    const next = await nextSeason(current.kitsu);
    if (!next) return null;
    current = await mapIds("kitsu", next);
    if (!current || !current.anilist) return null;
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
  // Prefer the sub release: dub mirrors can carry differently timed tracks.
  const subs = servers.filter((server) => server && server.dataType === "sub");
  const pool = subs.length ? subs : servers;
  const links = [];
  for (const server of pool) {
    const dataLink = server && server.dataLink;
    if (!dataLink) continue;
    const match = /\/e\/([^/?#]+)/.exec(String(dataLink));
    const key = match ? match[1] : String(dataLink);
    if (!links.some((link) => link.key === key)) links.push({ key: key, url: String(dataLink) });
  }
  return links;
}

// The embed renders its data as plain JS: {url:"...",language:"...",format:"...",default:true}.
// Fields are read independently so a reordered key or an added field does not
// drop every track. Only subtitle objects carry a `url:` key.
export function parseSubtitleTracks(html) {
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

export function isAss(track) {
  const path = String(track.url).split("?")[0];
  return /\.(ass|ssa)$/i.test(path) || track.format === "ass" || track.format === "ssa";
}

function isSrt(track) {
  const path = String(track.url).split("?")[0];
  return /\.srt$/i.test(path) || track.format === "srt";
}

export function languageCode(label) {
  const first = String(label || "").trim().toLowerCase().split(/[\s(\[]/)[0];
  return LANGUAGE_CODES[first] || "en";
}

// Reanime labels every track with its language first ("English (...)",
// "Portuguese (...)", "Language (enm) ..."). Only English tracks are wanted, so
// match the leading word rather than guessing from a language code.
export function isEnglish(label) {
  return /^english\b/i.test(String(label || "").trim());
}

// Signs/songs/forced/honorifics tracks only cover OP/ED and on-screen text. A
// player that picks one looks mistimed: no dialogue, text at odd moments. Full
// dialogue tracks carry the whole episode.
const PARTIAL_TRACK = /\b(forced|signs?|songs?|honorifics?|karaoke|lyrics?)\b/i;

export function isFullTrack(track) {
  return !PARTIAL_TRACK.test(String((track && track.language) || ""));
}

function shortHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

// ---------------------------------------------------------------------------
// SubDL — user-uploaded subtitles. Enabled by the SUBDL_API_KEY secret; without
// it this source contributes nothing. Files arrive as a ZIP containing the .ass,
// so the episode's bytes are fetched and unpacked in the Worker, never exposing
// the API key in a URL the player can see.
// ---------------------------------------------------------------------------

const SUBDL_API = "https://api.subdl.com/api/v1/subtitles";
const SUBDL_FILE = "https://dl.subdl.com";
const SUBDL_MAX_TRACKS = 3;
// dl.subdl.com allows 50 downloads per ~8 hours, so it is only touched to serve
// a track, never to inspect one: rows whose name does not state .ass/.ssa are
// not listed. Those uploads cannot be verified without spending a download.
const SUBDL_CACHE_SECONDS = 86400;
// A 15 MB .ass exists; refuse anything absurd rather than inflate it.
const SUBDL_MAX_BYTES = 30 * 1024 * 1024;

// SubtitleCat: free public subtitle mirror, no API key. Search by title, open
// the matching release page, take its English .srt. Served through /sub/ which
// converts SRT to ASS and applies the fixed style.
const SUBTITLECAT_SEARCH = "https://www.subtitlecat.com/index.php?search=";

function subdlKey(env) {
  return (env && env.SUBDL_API_KEY) || "";
}

// Kitsunekko-style archives key on titles, so keep every name ani.zip knows.
function titlesFrom(body) {
  const titles = (body && body.titles) || {};
  const list = [titles.en, titles["x-jat"], titles.ja]
    .concat(Object.keys(titles).map((key) => titles[key]))
    .concat((body && body.synonyms) || []);
  return [...new Set(list.filter(Boolean))];
}

async function aniZipTitles(anilistId) {
  const body = await requestJson(ANIZIP + "?anilist_id=" + encodeURIComponent(anilistId));
  return titlesFrom(body);
}

async function subdlTracks(titles, mediaType, season, episode, env) {
  const key = subdlKey(env);
  const title = titles.length ? titles[0] : "";
  if (!key || !title) return [];
  // Out of downloads until the window resets: list nothing rather than tracks
  // that cannot be served.
  if (await subdlBlocked()) return [];

  const params = new URLSearchParams({ api_key: key, film_name: title, languages: "EN" });
  if (mediaType === "movie") {
    params.set("type", "movie");
  } else {
    params.set("type", "tv");
    params.set("season_number", String(season || 1));
    params.set("episode_number", String(episode));
  }

  const body = await requestJson(SUBDL_API + "?" + params.toString());
  const rows = (body && (body.subtitles || body.results)) || [];
  // A batch is not an episode: SubDL maps "S01E53" onto episode 1 with
  // episode_end 53, so the release name is checked against the episode asked
  // for, and multi-episode uploads are skipped.
  const wanted = new RegExp("S0*" + season + "E0*" + episode + "(?![0-9])", "i");
  const anyEpisode = /S\d+E\d+/i;
  const tracks = [];
  for (const row of rows) {
    const name = String(row.name || "");
    // Only a single-episode upload is safe: a season pack holds several files
    // and the one we would unpack first may be a different episode.
    const from = Number(row.episode_from);
    const to = Number(row.episode_end);
    if (row.full_season || Number(row.episode) <= 0) continue;
    if (mediaType !== "movie" && !(from === to && to === episode)) continue;
    const release = String(row.release_name || name);
    if (anyEpisode.test(release) && !wanted.test(release)) continue;
    // /subtitle/3775806-8698093.zip?api_key=... -> 3775806-8698093
    const id = (/(\d+-\d+)\.zip/.exec(String(row.url || "")) || [])[1];
    if (!id) continue;
    // The name is the file SubDL will hand out. Only .ass/.ssa is listed: a
    // .zip row could hold anything and checking it would cost a download.
    const ext = /\.ass$/i.test(name) ? ".ass" : /\.ssa$/i.test(name) ? ".ssa" : null;
    if (!ext) continue;
    tracks.push({
      id: id,
      label: "English (" + release.replace(/\.(ass|ssa)$/i, "").slice(0, 70) + ")",
      ext: ext
    });
  }

  return tracks.slice(0, SUBDL_MAX_TRACKS);
}

// SubtitleCat: parse a search page's release rows into {href, label}.
function subtitlecatRows(html) {
  const rows = [];
  for (const m of String(html || "").matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const body = m[1];
    const href = (/href="(subs\/[^"]+\.html)"/i.exec(body) || [])[1];
    if (!href) continue;
    const label = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    rows.push({ href, label });
  }
  return rows;
}

// SubtitleCat tracks for one episode. Returns at most one English .srt, served
// through /sub/ so it is converted to ASS and restyled like everything else.
async function subtitlecatTracks(titles, mediaType, season, episode) {
  const title = titles.length ? titles[0] : "";
  if (!title) return [];
  const seasonEp =
    mediaType !== "movie" && season && episode ? " S" + String(season).padStart(2, "0") + "E" + String(episode).padStart(2, "0") : "";
  const wanted = mediaType !== "movie" && season && episode ? new RegExp("S0*" + season + "E0*" + episode, "i") : null;
  // Try "<title> S0xE0y" first, then the bare title. A row is only taken when it
  // actually names the requested season/episode: a wrongly-timed track is worse
  // than no track, so never fall back to the first search result.
  for (const query of [title + seasonEp, title]) {
    try {
      const html = await request(SUBTITLECAT_SEARCH + encodeURIComponent(query));
      const rows = wanted ? subtitlecatRows(html).filter((row) => wanted.test(row.href + " " + row.label)) : subtitlecatRows(html);
      const row = rows[0];
      if (!row) continue;
      const page = await request("https://www.subtitlecat.com/" + row.href);
      const en = [...String(page).matchAll(/href="([^"]+-en\.srt)"/gi)].map((m) => m[1]);
      if (!en.length) continue;
      const release = row.href.split("/").pop().replace(/\.html$/, "");
      return [
        {
          id: "subtitlecat-" + shortHash(en[0]),
          label: "English (" + release.slice(0, 70) + ")",
          ext: ".srt",
          url: "https://www.subtitlecat.com" + en[0]
        }
      ];
    } catch (e) {}
  }
  return [];
}

// Minimal ZIP reader: first .ass/.ssa entry, stored or deflated.
async function unzipFirstSubtitle(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 66000; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip");
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);

  for (let n = 0; n < count; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localAt = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (!/\.(ass|ssa)$/i.test(name)) continue;

    const localName = view.getUint16(localAt + 26, true);
    const localExtra = view.getUint16(localAt + 28, true);
    const start = localAt + 30 + localName + localExtra;
    const data = bytes.subarray(start, start + compressed);
    let text;
    if (method === 0) {
      text = new TextDecoder().decode(data);
    } else if (method === 8) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      text = await new Response(stream).text();
    } else {
      continue;
    }
    if (text.length > SUBDL_MAX_BYTES) throw new Error("subtitle too large");
    return text;
  }
  throw new Error("no subtitle inside the zip");
}

// SubDL's 50-downloads-per-window limit answers 429 with a retry-after. Remember
// it for that long so the listing stops offering tracks that would fail.
const SUBDL_BLOCK_KEY = "https://subdl-quota.internal/blocked";

function edgeCache() {
  return typeof caches !== "undefined" && caches.default ? caches.default : null;
}

async function subdlBlocked() {
  const cache = edgeCache();
  return cache ? !!(await cache.match(SUBDL_BLOCK_KEY).catch(() => null)) : false;
}

async function markSubdlBlocked(retryAfter) {
  const cache = edgeCache();
  if (!cache) return;
  const wait = Math.min(Number(retryAfter) || 3600, 86400);
  await cache
    .put(SUBDL_BLOCK_KEY, new Response("1", { headers: { "Cache-Control": "max-age=" + wait } }))
    .catch(() => {});
}

// /subdl/<id>.ass — fetch that upload, unpack it, style it, serve it.
async function subdlResponse(url, env) {
  const key = subdlKey(env);
  if (!key) return new Response("", { status: 404 });
  const id = url.pathname.slice("/subdl/".length).replace(/\.(ass|ssa)$/i, "");
  if (!/^\d+-\d+$/.test(id)) return new Response("", { status: 400 });
  // SubDL allows 50 downloads per ~8 hours, so the finished track is cached at
  // the edge: replaying an episode must not spend another download.
  const cache = edgeCache();
  const cacheKey = "https://subdl-cache.internal/" + id;
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => null);
    if (hit) return hit;
  }
  try {
    const response = await fetch(SUBDL_FILE + "/subtitle/" + id + ".zip?api_key=" + encodeURIComponent(key), {
      headers: { "User-Agent": UA }
    });
    if (response.status === 429) {
      await markSubdlBlocked(response.headers.get("retry-after"));
      return new Response("", { status: 502 });
    }
    if (!response.ok) return new Response("", { status: 502 });
    const text = ensureAssHeader(await unzipFirstSubtitle(await response.arrayBuffer()));
    if (!looksLikeAss(text)) return new Response("", { status: 502 });
    const served = new Response(embedAssFont(normalizeAss(text)), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=" + SUBDL_CACHE_SECONDS
      }
    });
    if (cache) await cache.put(cacheKey, served.clone()).catch(() => {});
    return served;
  } catch (e) {
    return new Response("", { status: 502 });
  }
}

// Reanime: English .ass/.ssa full-dialogue tracks for one episode.
async function reanimeTracks(anilistId, malId, episode) {
  const links = await playerLinks(anilistId, malId, episode);
  if (!links.length) return [];

  const pages = await Promise.all(
    links.map((link) => request(link.url, { headers: PAGE_HEADERS }).catch(() => ""))
  );

  const seen = new Set();
  const english = [];
  for (const page of pages) {
    for (const track of parseSubtitleTracks(page)) {
      if ((!isAss(track) && !isSrt(track)) || !isEnglish(track.language) || seen.has(track.url)) continue;
      seen.add(track.url);
      english.push(track);
    }
  }

  // Keep full dialogue tracks only: English full-dialogue .ass/.ssa, never
  // signs/forced/honorifics. Some specials ship only .srt — convert the default
  // English full-dialogue one instead of returning nothing. If there is neither,
  // return nothing rather than a signs track that reads as "out of sync".
  const full = english.filter(isFullTrack);
  const ass = full.filter(isAss);
  let chosen = ass;
  if (!ass.length) {
    // Some specials only ship .srt. The default track is the full dialogue one;
    // dubtitles read the dub script against a sub stream, so skip them.
    const srt = full.filter((track) => isSrt(track) && !/dubtitle/i.test(track.language));
    if (srt.length) chosen = [srt.find((track) => track.isDefault) || srt[0]];
  }
  // Reanime flags the canonical full track default:true; put it first so the
  // player's auto-pick is the one that lines up.
  chosen.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

  return chosen.map((track) => ({
    url: track.url,
    lang: languageCode(track.language),
    label: track.language || "Reanime"
  }));
}

export async function getSubtitles(mediaType, rawId, origin = "", env = {}) {
  const parsed = parseId(rawId);
  if (!parsed) return [];

  // An AniList id is already what Reanime keys on; skip the mapping hop.
  const mapping =
    parsed.source === "anilist"
      ? { anilist: Number(parsed.value), mal: 0, kitsu: 0, episodes: {} }
      : await mapIds(parsed.source, parsed.value);
  if (!mapping || !mapping.anilist) return [];

  const episode = parsed.episode > 0 ? parsed.episode : 1;
  const season = parsed.seasonGiven ? parsed.season : 1;
  // A season that cannot be resolved must not fall back to season 1: that is a
  // different episode's subtitle, which is exactly how a special plays "way off".
  const resolved = await resolveSeason(mapping, season, episode);
  if (!resolved) return [];

  const anilistId = resolved.anilist;
  const malId = resolved.mal || mapping.mal;

  // Sources are independent: a keyed or broken one must never take the others
  // down with it. Reanime tracks come first; SubDL and SubtitleCat follow.
  const titles = resolved.titles && resolved.titles.length
    ? resolved.titles
    : mapping.titles && mapping.titles.length
      ? mapping.titles
      : subdlKey(env) ? await aniZipTitles(anilistId).catch(() => []) : [];

  const [reanime, subdl, subtitlecat] = await Promise.all([
    reanimeTracks(anilistId, malId, episode).catch(() => []),
    subdlTracks(titles, mediaType, season, episode, env).catch(() => []),
    subtitlecatTracks(titles, mediaType, season, episode).catch(() => [])
  ]);

  const out = reanime.map((track) => {
    const ext = /\.ssa$/i.test(String(track.url).split("?")[0]) ? ".ssa" : ".ass";
    return {
      id: "reanime-" + shortHash(track.url),
      // Served through this addon so normalizeAss() can fix position and size
      // before the player renders it.
      url: origin ? origin + "/sub/" + encodeURIComponent(track.url) + ext : track.url,
      lang: track.lang,
      label: "Reanime · " + track.label
    };
  });

  // SubDL is user uploads: show them after the matched Reanime track so the
  // player still auto-picks the one that lines up with Reanime's video.
  for (const track of subdl) {
    out.push({
      id: "subdl-" + track.id,
      url: origin + "/subdl/" + track.id + track.ext,
      lang: "en",
      label: "SubDL · " + track.label
    });
  }

  // SubtitleCat: public mirror, served through /sub/ which converts its .srt
  // to ASS and applies the fixed style. Shown after SubDL.
  for (const track of subtitlecat) {
    out.push({
      id: track.id,
      url: origin ? origin + "/sub/" + encodeURIComponent(track.url) + ".ass" : track.url,
      lang: "en",
      label: "SubtitleCat · " + track.label
    });
  }
  return out;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300"
    }
  });
}

// Retiming for a video the file was not authored against. `shift` moves every
// cue by that many seconds; `rate` scales the timeline (1.0427 retimes a 23.976
// fps release onto a 25 fps print). Those two are the only mismatches a file can
// absorb — a different cut (extra recap, no next-episode preview) cannot.
function formatAssTime(seconds) {
  const cs = Math.max(0, Math.round(seconds * 100));
  return (
    Math.floor(cs / 360000) +
    ":" +
    String(Math.floor((cs % 360000) / 6000)).padStart(2, "0") +
    ":" +
    String(Math.floor((cs % 6000) / 100)).padStart(2, "0") +
    "." +
    String(cs % 100).padStart(2, "0")
  );
}

function assTimeToSeconds(text) {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(String(text).trim());
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number("0." + match[4]);
}

// Start and End are always the second and third field of a Dialogue line.
function retimeAss(text, shift, rate) {
  if (!shift && rate === 1) return text;
  return String(text)
    .split("\n")
    .map((line) => {
      if (!line.startsWith("Dialogue:")) return line;
      const fields = line.split(",");
      if (fields.length < 3) return line;
      const start = assTimeToSeconds(fields[1]);
      const end = assTimeToSeconds(fields[2]);
      if (start === null || end === null) return line;
      fields[1] = formatAssTime(start * rate + shift);
      fields[2] = formatAssTime(end * rate + shift);
      return fields.join(",");
    })
    .join("\n");
}

// /sub/<url-encoded subtitle url>.ass[?shift=<seconds>&rate=<factor>] — fetch the
// upstream file, rewrite its geometry, embed the dialogue font, retime if asked,
// and return it. Only the subtitle CDN may be fetched, so the Worker cannot be
// used as an open proxy.
// A track is only served when it really is a subtitle script: an HTML error
// page or a stale link must never reach the player as "subtitles".
function looksLikeAss(text) {
  return /^\[Script Info\]/im.test(text) && /^Dialogue:/m.test(text);
}

function looksLikeSrt(text) {
  return /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(String(text || ""));
}

// Some uploads are dialogue-only — no [Script Info], no styles — so the fixed
// look would have nothing to rewrite. Supply the missing header, and only that.
const ASS_HEADER = "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\n";
const ASS_FORMAT =
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding";
const ASS_STYLE =
  "Style: Default,Gandhi Sans,80,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,0,2,10,10,60,1";
const ASS_EVENT_FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";

// Reanime ships a plain .srt for some specials (Undead Unluck Winter-hen is one)
// while every TV episode has .ass. Convert the default track so those episodes
// still get the fixed dialogue look instead of an unstyled player default.
export function srtToAss(text) {
  const blocks = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/);
  const events = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0) continue;
    const time = /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/.exec(lines[at]);
    if (!time) continue;
    const start = assTimeToSeconds(time[1]);
    const end = assTimeToSeconds(time[2]);
    if (start === null || end === null) continue;
    const body = lines
      .slice(at + 1)
      .join("\n")
      .replace(/\{[^}]*\}/g, "")
      .replace(/[{}]/g, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<i[^>]*>/gi, "{\\i1}")
      .replace(/<\/i>/gi, "{\\i0}")
      .replace(/<b[^>]*>/gi, "{\\b1}")
      .replace(/<\/b>/gi, "{\\b0}")
      .replace(/<u[^>]*>/gi, "{\\u1}")
      .replace(/<\/u>/gi, "{\\u0}")
      .replace(/<[^>]+>/g, "")
      .replace(/\n/g, "\\N")
      .trim();
    if (!body) continue;
    events.push(
      "Dialogue: 0," + formatAssTime(start) + "," + formatAssTime(end) + ",Default,,0,0,0,," + body
    );
  }
  if (!events.length) return "";
  return (
    ASS_HEADER +
    "\n[V4+ Styles]\n" +
    ASS_FORMAT +
    "\n" +
    ASS_STYLE +
    "\n\n[Events]\n" +
    ASS_EVENT_FORMAT +
    "\n" +
    events.join("\n") +
    "\n"
  );
}

function ensureAssHeader(text) {
  let body = String(text).replace(/^\uFEFF/, "");
  if (!/^\[Script Info\]/im.test(body)) body = ASS_HEADER + body;
  if (/^Style:\s*Default,/im.test(body)) return body;
  if (/^\[V4\+ Styles\]/im.test(body)) {
    return body.replace(/^(\[V4\+ Styles\][^\n]*\nFormat:[^\n]*\n)/im, "$1" + ASS_STYLE + "\n");
  }
  const block = "[V4+ Styles]\n" + ASS_FORMAT + "\n" + ASS_STYLE + "\n\n";
  const at = body.search(/^\[Events\]/im);
  return at < 0 ? body + "\n" + block : body.slice(0, at) + block + body.slice(at);
}

// Reanime's embed advertises a subtitle host that can lag behind its CDN: the
// same path is still served by fetch2, so a miss on the advertised host is
// retried there before failing.
const SUB_FALLBACK = "https://fetch2.subtites4you.com";

async function reanimeSubtitle(target) {
  const load = async (href) => {
    const raw = await request(href, {}, SUB_TIMEOUT_MS);
    const withHeader = ensureAssHeader(raw);
    if (looksLikeAss(withHeader)) return withHeader;
    if (looksLikeSrt(raw)) {
      const converted = srtToAss(raw);
      if (looksLikeAss(converted)) return converted;
    }
    throw new Error("not a subtitle");
  };
  try {
    return await load(target.href);
  } catch (e) {
    if (target.origin === SUB_FALLBACK) throw e;
    return load(SUB_FALLBACK + target.pathname + target.search);
  }
}

async function subtitleResponse(url) {
  try {
    const pathname = url.pathname;
    const upstream = decodeURIComponent(pathname.slice("/sub/".length).replace(/\.(ass|ssa|srt)$/i, ""));
    const target = new URL(upstream);
    if (!allowedSubHost(target.hostname)) return new Response("", { status: 400 });
    const shift = Number(url.searchParams.get("shift")) || 0;
    const asked = Number(url.searchParams.get("rate"));
    const rate = asked > 0 && asked !== Infinity ? asked : 1;
    // The normalized+styled body (with the embedded font) is expensive to
    // recompute on every replay: cache it at the edge for 24 h, keyed by the
    // upstream plus any retiming, exactly like /subdl/.
    const cache = edgeCache();
    const cacheKey = "https://sub-cache.internal/" + encodeURIComponent(upstream) + "?shift=" + shift + "&rate=" + rate;
    if (cache) {
      const hit = await cache.match(cacheKey).catch(() => null);
      if (hit) return hit;
    }
    const text = await reanimeSubtitle(target);
    const served = new Response(embedAssFont(normalizeAss(retimeAss(text, shift, rate))), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=86400"
      }
    });
    if (cache) await cache.put(cacheKey, served.clone()).catch(() => {});
    return served;
  } catch (e) {
    return new Response("", { status: 502 });
  }
}

// ---------------------------------------------------------------------------
// HLS relay for the Reanime streaming plugin.
//
// flixcloud playlists name their AES key as a relative `URI="key.bin"`, which a
// player resolves against the parse URL's host (enc-dec.app) and 404s. A data:
// playlist is not an option either: mpv treats `data:` as a file path, and
// ffmpeg skips AES for `data://`. So the two small playlists are served from
// here with every relative URI resolved against the real flixcloud url; the
// segments stay on the CDN and the player fetches them with the Referer header
// the plugin returns.
// ---------------------------------------------------------------------------

const HLS_HEADERS = {
  "Content-Type": "application/vnd.apple.mpegurl",
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store"
};

// The plugin only ever relays flixcloud variant playlists, fetched either via
// its enc-dec.app parse service or directly. Anything else would make
// /hls/pl an open proxy, so reject every other host.
function allowedHlsHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "enc-dec.app" ||
    host.endsWith(".enc-dec.app") ||
    host === "flixcloud.cc" ||
    host.endsWith(".flixcloud.cc")
  );
}

// The parse URL wraps the real flixcloud url in `?url=`. A variant URL passed
// directly (no `?url=`) is used as-is.
function flixUrl(parseUrl) {
  const inner = new URL(parseUrl).searchParams.get("url");
  return inner || parseUrl;
}

function resolvePlaylist(text, base) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP")) {
        return line.replace(/URI="([^"]*)"/, (_, uri) => 'URI="' + new URL(uri, base).href + '"');
      }
      return line && line[0] !== "#" ? new URL(line, base).href : line;
    })
    .join("\n");
}

async function hlsPlaylist(url) {
  try {
    const parseUrl = url.searchParams.get("u");
    if (!parseUrl) return new Response("", { status: 400 });
    if (!allowedHlsHost(new URL(parseUrl).hostname)) return new Response("", { status: 400 });
    const base = flixUrl(parseUrl);
    const text = await request(parseUrl, { headers: { "User-Agent": UA } });
    if (!text.startsWith("#EXTM3U")) throw new Error("playlist not plain");
    return new Response(resolvePlaylist(text, base), { headers: HLS_HEADERS });
  } catch (e) {
    return new Response("", { status: 502 });
  }
}

// The plugin picks the 1080p video rendition and the Japanese audio rendition,
// and passes their master lines through unchanged, so the choice stays in one
// place. Only their URIs are swapped for relays.
function hlsMaster(url) {
  const audio = url.searchParams.get("m") || "";
  const video = url.searchParams.get("s") || "";
  const variant = url.searchParams.get("v") || "";
  const audioUri = /URI="([^"]*)"/.exec(audio);
  if (!audioUri || !video || !variant) return new Response("", { status: 400 });
  const relay = (u) => url.origin + "/hls/pl?u=" + encodeURIComponent(u);
  const audioLine = audio.replace(/URI="[^"]*"/, 'URI="' + relay(audioUri[1]) + '"');
  const body = ["#EXTM3U", "#EXT-X-VERSION:3", audioLine, video, relay(variant)].join("\n");
  return new Response(body, { headers: HLS_HEADERS });
}

// Web-standard request handler: Node, Cloudflare Workers and Deno Deploy all
// use it unchanged.
export async function handleRequest(request, env = {}) {
  try {
    const url = new URL(request.url);
    if (url.pathname === "/hls/master") return hlsMaster(url);
    if (url.pathname === "/hls/pl") return hlsPlaylist(url);
    if (url.pathname === "/manifest.json") return json(MANIFEST);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        ok: true,
        addon: MANIFEST.name,
        version: MANIFEST.version,
        sources: { reanime: true, subdl: !!subdlKey(env), subtitlecat: true }
      });
    }
    if (url.pathname.startsWith("/sub/")) return subtitleResponse(url);
    if (url.pathname.startsWith("/subdl/")) return subdlResponse(url, env);

    // /subtitles/<type>/<id>.json and /subtitles/<type>/<id>/<extra>.json
    const match = /^\/subtitles\/([^/]+)\/(.+)\.json$/.exec(url.pathname);
    if (!match) return json({ error: "not found" }, 404);

    const type = decodeURIComponent(match[1]);
    const id = decodeURIComponent(match[2].split("/")[0]);
    return json({ subtitles: await getSubtitles(type, id, url.origin, env) });
  } catch (e) {
    // A subtitle addon must always answer, even on bad input.
    return json({ subtitles: [] });
  }
}