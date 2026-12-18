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
 * are deduped by aid. Every working English .ass/.ssa track is returned, with
 * full-dialogue tracks first; signs/forced/honorific companions are merged into
 * their release's full track. Reanime's full English .srt is converted when it
 * is all that exists. Other languages and .sup tracks are dropped.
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

import { normalizeAss, rescaleAss, mergeAss } from "./normalize.js";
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
const SUBTITLE_HOSTS = ["subtites4you.com", "lostdreamland.cc"];

function allowedSubHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return SUBTITLE_HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed));
}

export const MANIFEST = {
  id: "cz.reanime.subtitles",
  version: "1.1.16",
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
// key each season separately. ani.zip's TMDB lookup can pick any AniList entry
// sharing that id (Black Clover's TMDB id points at its OVA), so use the
// community anime-lists table to map TMDB show + season to an AniDB id first.
// The table is cached at the edge and parsed once per Worker isolate.
const FRIBB = "https://cdn.jsdelivr.net/gh/Fribb/anime-lists@master/anime-lists-reduced.json";
const FRIBB_CACHE_KEY = "https://anime-lists.internal/tmdb-seasons";
let tmdbSeasonIndexPromise = null;

function loadTmdbSeasonIndex() {
  if (!tmdbSeasonIndexPromise) {
    tmdbSeasonIndexPromise = (async () => {
      const cache = edgeCache();
      let text = "";
      if (cache) {
        try {
          const hit = await cache.match(FRIBB_CACHE_KEY);
          if (hit) text = await hit.text();
        } catch (e) {}
      }
      if (!text) {
        text = await request(FRIBB, { headers: { "User-Agent": UA } }, 8000);
        if (cache) {
          await cache
            .put(
              FRIBB_CACHE_KEY,
              new Response(text, { headers: { "Cache-Control": "public, max-age=21600" } })
            )
            .catch(() => {});
        }
      }
      const index = new Map();
      for (const row of JSON.parse(text)) {
        const tv = row && row.themoviedb_id && row.themoviedb_id.tv;
        const season = row && row.season && row.season.tmdb;
        if (tv == null || season == null || !row.anidb_id) continue;
        const key = Number(tv) + ":" + Number(season);
        const anidb = Number(row.anidb_id);
        if (!index.has(key)) index.set(key, anidb);
        else if (index.get(key) !== anidb) index.set(key, null);
      }
      return index;
    })().catch((e) => {
      tmdbSeasonIndexPromise = null;
      throw e;
    });
  }
  return tmdbSeasonIndexPromise;
}

async function mapTmdbSeason(tmdbId, season) {
  try {
    const index = await loadTmdbSeasonIndex();
    const anidb = index.get(Number(tmdbId) + ":" + Number(season));
    if (!anidb) return null;
    const body = await requestJson(ANIZIP + "?anidb_id=" + anidb);
    const mappings = body && body.mappings;
    if (!mappings || !mappings.anilist_id) return null;
    return {
      anilist: Number(mappings.anilist_id),
      mal: Number(mappings.mal_id) || 0,
      kitsu: Number(mappings.kitsu_id) || 0,
      episodes: (body && body.episodes) || {},
      titles: titlesFrom(body)
    };
  } catch (e) {
    return null;
  }
}

// A season the community table could not resolve falls back to AniList's first
// entry plus Kitsu's sequel chain. Kitsu records the sequel relations, and
// ani.zip maps each Kitsu id back to AniList; neither is blocked from Workers.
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

// Signs/songs/forced/honorific tracks only cover OP/ED and on-screen text. A
// player that picks one looks mistimed: no dialogue, text at odd moments. Full
// dialogue tracks carry the whole episode.
const PARTIAL_TRACK = /\b(forced|signs?|songs?|honorifics?|karaoke|lyrics?|episode\s+name|title)\b/i;

export function isFullTrack(track) {
  return !PARTIAL_TRACK.test(String((track && track.language) || ""));
}

// Words that name the kind of track, not the release/group it came from.
const TRACK_WORDS = new Set([
  "english", "full", "subtitles", "subtitle", "subs", "sub", "dialogue",
  "signs", "sign", "songs", "song", "forced", "honorific", "honorifics",
  "karaoke", "lyrics", "lyric", "track", "episode", "name", "language",
  "enm", "typeset", "insert", "credits", "credit", "screen", "text",
  "dubtitle", "ai"
]);

// Tokens that identify which release/group a track belongs to, so a "Signs &
// Songs [MTBB]" companion is merged into "English [MTBB]" and not into another
// group's track.
function releaseTokens(label) {
  const words = String(label || "")
    .toLowerCase()
    .replace(/^english\b/i, " ")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2 && !/^\d+$/.test(word) && !TRACK_WORDS.has(word));
  return new Set(words);
}

function mergeBasesFor(partial, bases) {
  if (!bases.length) return [];
  const want = releaseTokens(partial.language);
  if (!want.size) return bases;
  const scored = bases
    .map((base) => {
      const have = releaseTokens(base.language);
      let overlap = 0;
      for (const token of want) if (have.has(token)) overlap += 1;
      return { base, overlap, extra: have.size - overlap };
    })
    .filter((entry) => entry.overlap > 0);
  if (!scored.length) {
    // A generic full track ("English (Dialogue)") has no release token, so any
    // partial track can belong to it. Otherwise pair only with a sole base.
    const generic = bases.filter((base) => !releaseTokens(base.language).size);
    if (generic.length) return generic;
    return bases.length === 1 ? bases : [];
  }
  const most = Math.max(...scored.map((entry) => entry.overlap));
  const best = scored.filter((entry) => entry.overlap === most);
  const fewestExtra = Math.min(...best.map((entry) => entry.extra));
  return best.filter((entry) => entry.extra === fewestExtra).map((entry) => entry.base);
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
// dl.subdl.com allows 50 downloads per ~8 hours, so it is only touched to serve
// a track, never to inspect one: rows whose name does not state .ass/.ssa are
// not listed. Those uploads cannot be verified without spending a download.
const SUBDL_CACHE_SECONDS = 86400;
// A 15 MB .ass exists; refuse anything absurd rather than inflate it.
const SUBDL_MAX_BYTES = 30 * 1024 * 1024;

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

  return tracks;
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
  // Key by release version so a deploy that changes subtitle styling serves
  // the new output instead of a previously cached copy for up to a day.
  const cacheKey = "https://subdl-cache.internal/" + MANIFEST.version + "/" + id;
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
    const served = new Response(embedAssFont(normalizeAss(rescaleAss(text))), {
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

// Reanime: every working English .ass/.ssa track for one episode.
async function reanimeTracks(anilistId, malId, episode) {
  const links = await playerLinks(anilistId, malId, episode);
  if (!links.length) return [];

  const pages = await Promise.all(
    links.map((link) => request(link.url, { headers: PAGE_HEADERS }).catch(() => ""))
  );

  const seen = new Set();
  const english = [];
  const honorificLabel = /^language\s*\(enm\)\s*\(.*\bhonorific/i;
  for (const page of pages) {
    for (const track of parseSubtitleTracks(page)) {
      const wantedLabel = isEnglish(track.language) || honorificLabel.test(String(track.language || "").trim());
      if ((!isAss(track) && !isSrt(track)) || !wantedLabel || seen.has(track.url)) continue;
      seen.add(track.url);
      english.push(track);
    }
  }

  // Every working English .ass/.ssa track is listed, with full-dialogue tracks
  // first (default flag first), then any standalone partial ASS/SSA tracks,
  // then full-dialogue .srt tracks (dubtitles). Signs/forced/honorific tracks
  // are merged into their release's full track instead of being listed alone,
  // so one track carries dialogue + signs + honorifics.
  const defaultFirst = (a, b) => Number(b.isDefault) - Number(a.isDefault);
  const full = english.filter(isFullTrack);
  const fullAss = full.filter(isAss).sort(defaultFirst);
  const srt = full.filter(isSrt).sort(defaultFirst);
  const partialAss = english
    .filter((track) => isAss(track) && !isFullTrack(track))
    .sort(defaultFirst);
  const bases = [...fullAss, ...srt];
  const merges = new Map(bases.map((base) => [base, []]));
  const mergedPartials = new Set();
  for (const partial of partialAss) {
    const targets = mergeBasesFor(partial, bases);
    for (const base of targets) merges.get(base).push(partial);
    if (targets.length) mergedPartials.add(partial);
  }

  const entries = [
    ...fullAss.map((track) => ({ track, merge: merges.get(track) })),
    ...partialAss.filter((track) => !mergedPartials.has(track)).map((track) => ({ track, merge: [] })),
    ...srt.map((track) => ({ track, merge: merges.get(track) }))
  ];

  // Only list tracks whose file still exists on at least one host. A 404/410
  // on every candidate means selecting it would just yield an empty subtitle;
  // transient failures keep the track so a slow host cannot empty the list.
  const live = await Promise.all(entries.map(async (entry) => {
    try {
      return (await subtitleExists(entry.track.url)) ? entry : null;
    } catch (e) {
      return entry;
    }
  }));

  return live.filter(Boolean).map(({ track, merge }) => ({
    url: track.url,
    merge: merge.map((extra) => extra.url),
    lang: languageCode(track.language),
    label: track.language || "Reanime"
  }));
}

export async function getSubtitles(mediaType, rawId, origin = "", env = {}) {
  const parsed = parseId(rawId);
  if (!parsed) return [];

  const episode = parsed.episode > 0 ? parsed.episode : 1;
  const season = parsed.seasonGiven ? parsed.season : 1;

  // TMDB puts every anime season behind one show id, and ani.zip's lookup can
  // return a sibling entry sharing that id. Prefer the season-aware table.
  let mapping = null;
  let resolved = null;
  if (parsed.source === "tmdb" && mediaType !== "movie") {
    mapping = await mapTmdbSeason(parsed.value, season);
    if (mapping) resolved = mapping;
  }
  if (!resolved) {
    // An AniList id is already what Reanime keys on; skip the mapping hop.
    mapping =
      parsed.source === "anilist"
        ? { anilist: Number(parsed.value), mal: 0, kitsu: 0, episodes: {} }
        : await mapIds(parsed.source, parsed.value);
    if (!mapping || !mapping.anilist) return [];
    // A season that cannot be resolved must not fall back to season 1: that is a
    // different episode's subtitle, which is exactly how a special plays "way off".
    resolved = await resolveSeason(mapping, season, episode);
  }
  if (!resolved) return [];

  const anilistId = resolved.anilist;
  const malId = resolved.mal || mapping.mal;

  // Reanime is the only source for now; the label below keeps room for more.
  // Sources are independent: a keyed one that is missing or broken must never
  // take the others down with it.
  const titles = resolved.titles && resolved.titles.length
    ? resolved.titles
    : mapping.titles && mapping.titles.length
      ? mapping.titles
      : subdlKey(env) ? await aniZipTitles(anilistId).catch(() => []) : [];

  const [reanime, subdl] = await Promise.all([
    reanimeTracks(anilistId, malId, episode).catch(() => []),
    subdlTracks(titles, mediaType, season, episode, env).catch(() => [])
  ]);

  const out = reanime.map((track) => {
    const urlPath = String(track.url).split("?")[0];
    // Strip .srt from the upstream path so the player sees a clean .ass URL
    // (no .srt anywhere that could make it treat the track as customizable).
    // Native .ass/.ssa tracks keep their extension. /sub/ appends .srt if needed.
    const cleanPath = urlPath.replace(/\.srt$/i, "");
    const ext = ".ass";
    let url = origin ? origin + "/sub/" + encodeURIComponent(cleanPath) + ext : track.url;
    if (origin && track.merge && track.merge.length) {
      const params = new URLSearchParams();
      for (const extra of track.merge) params.append("merge", extra);
      url += "?" + params.toString();
    }
    return {
      id: "reanime-" + shortHash(track.url),
      // Served through this addon so normalizeAss() can fix position and size
      // before the player renders it.
      url,
      lang: track.lang,
      label: "Reanime · " + track.label
    };
  });

  // SubDL is user uploads: show them after the matched Reanime tracks so the
  // player still auto-picks the one that lines up with Reanime's video.
  for (const track of subdl) {
    out.push({
      id: "subdl-" + track.id,
      url: origin + "/subdl/" + track.id + track.ext,
      lang: "en",
      label: "SubDL · " + track.label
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
const ASS_HEADER = "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\nScaledBorderAndShadow: yes\n";
const ASS_FORMAT =
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding";
const ASS_STYLE =
  "Style: Default,Gandhi Sans,80,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,0,2,0,0,60,1";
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
// same path is usually still served by one of the fetch mirrors, so a miss on
// the advertised host is retried there before failing. The mirrors rotate
// which one holds a given release, so every one is tried.
const SUB_FALLBACKS = [
  "https://fetch2.subtites4you.com",
  "https://fetch1.subtites4you.com",
  "https://fetch3.subtites4you.com"
];
// A listing probe only asks whether the file exists, so a HEAD gets an answer
// fast; a dead host must not stall the whole subtitle list.
const PROBE_TIMEOUT_MS = 4000;

const isOk = (status) => status >= 200 && status < 300;
const isGone = (status) => status === 404 || status === 410;

async function probeStatus(href) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(href, { method: "HEAD", signal: controller.signal });
    return response.status;
  } catch (e) {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

// True unless every host that could serve the track answers 404/410. A
// timeout or error keeps the track: a slow mirror must not empty the list.
async function subtitleExists(href) {
  const target = new URL(href);
  const candidates = subtitleCandidates(target);
  const own = candidates.filter((candidate) => new URL(candidate).origin === target.origin);
  // Check the advertised host first; a healthy host costs one probe and does
  // not spend mirror requests. Mirrors are only asked when it answers 404/410.
  const ownStatuses = await Promise.all(own.map(probeStatus));
  if (ownStatuses.some(isOk) || ownStatuses.some((status) => !isGone(status))) return true;
  const rest = candidates.filter((candidate) => !own.includes(candidate));
  const statuses = await Promise.all(rest.map(probeStatus));
  if (statuses.some(isOk)) return true;
  return !statuses.every(isGone);
}

// Every URL that can serve one track, in the order /sub/ tries them. A path
// with no extension had its .srt stripped so the player sees a clean .ass URL;
// the real file may only exist with .srt on either host.
function subtitleCandidates(target) {
  const hasExt = /\.(ass|ssa|srt)$/i.test(target.pathname);
  const candidates = [target.href];
  if (!hasExt) {
    const srt = new URL(target.href);
    srt.pathname += ".srt";
    candidates.push(srt.href);
  }
  for (const fallback of SUB_FALLBACKS) {
    if (target.origin === fallback) continue;
    candidates.push(fallback + target.pathname + target.search);
    if (!hasExt) candidates.push(fallback + target.pathname + ".srt" + target.search);
  }
  return candidates;
}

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
  let lastError;
  for (const href of subtitleCandidates(target)) {
    try {
      return await load(href);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

async function subtitleResponse(url) {
  try {
    const pathname = url.pathname;
    const upstream = decodeURIComponent(pathname.slice("/sub/".length).replace(/\.(ass|ssa|srt)$/i, ""));
    const target = new URL(upstream);
    if (!allowedSubHost(target.hostname)) return new Response("", { status: 400 });
    const extras = [];
    for (const raw of url.searchParams.getAll("merge")) {
      try {
        const extra = new URL(raw);
        if (allowedSubHost(extra.hostname)) extras.push(extra);
      } catch (e) {}
    }
    const shift = Number(url.searchParams.get("shift")) || 0;
    const asked = Number(url.searchParams.get("rate"));
    const rate = asked > 0 && asked !== Infinity ? asked : 1;
    const baseText = await reanimeSubtitle(target);
    const merged = extras.length
      ? Promise.allSettled(extras.map((extra) => reanimeSubtitle(extra)))
      : Promise.resolve([]);
    const extrasSettled = await merged;
    const texts = [rescaleAss(baseText)];
    for (const result of extrasSettled) {
      if (result.status === "fulfilled") texts.push(rescaleAss(result.value));
    }
    const combined = texts.length > 1 ? mergeAss(texts[0], texts.slice(1)) : texts[0];
    return new Response(embedAssFont(normalizeAss(retimeAss(combined, shift, rate))), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=86400"
      }
    });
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

// The parse URL wraps the real flixcloud url in `?url=`. A relative URI in its
// playlist (only ever `key.bin`) belongs to that url's directory, not enc-dec.app.
function flixUrl(parseUrl) {
  const inner = new URL(parseUrl).searchParams.get("url");
  if (!inner) throw new Error("parse url has no url parameter");
  return inner;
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
      return json({ ok: true, addon: MANIFEST.name });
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