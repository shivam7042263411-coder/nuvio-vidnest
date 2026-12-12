/**
 * VidLink provider for Nuvio.
 *
 * Uses VidLink's own JSON API. The TMDB id is first encrypted by enc-dec.app
 * (the same helper the 7movies front end uses), then the API returns direct
 * progressive MP4 qualities plus subtitle tracks. Ids from non-TMDB
 * catalogues (kitsu:/mal:/anilist:/anidb:/tvdb:/imdb) are resolved to TMDB
 * first, so anime catalogues work too.
 *
 * Source policy: MP4 only, no HLS. 1080p/4K are preferred; a title whose best
 * quality is below 1080p uses its best available quality instead of returning
 * nothing (VidLink carries 720p-only files for a lot of older catalogue).
 * Anime files carry their original Japanese audio; no dubbed track is offered.
 *
 * Headers matter: VidLink's media CDN (bcdn.hakunaymatata.com) answers 428
 * Forbidden to a browser User-Agent and 206 to "okhttp/4.12.0", so every
 * stream carries that UA for the player to forward.
 *
 * No request timeouts: Nuvio's plugin sandbox (QuickJS) has no setTimeout, so
 * an AbortController-based timeout throws ReferenceError and the whole scrape
 * returns nothing. That is how this provider used to fail on TV only.
 */

var VIDLINK_API = "https://vidlink.pro/api/b";
var ENC_API = "https://enc-dec.app/api/enc-vidlink";

var WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
var MEDIA_UA = "okhttp/4.12.0";

var PREFERRED_QUALITY = 1080;

var API_HEADERS = {
  "User-Agent": WEB_UA,
  "Accept": "application/json",
  "Referer": "https://vidlink.pro/",
  "Origin": "https://vidlink.pro"
};

// The CDN answers 428 to a browser User-Agent, so the player must send this
// one. MovieBox's host additionally demands a referer; VidLink supplies its
// own per quality, so only the UA is unconditional here.
var STREAM_HEADERS = { "User-Agent": MEDIA_UA };

// VidLink names its caption tracks in the track's own language ("Español",
// "Русский", "中文"), so Latin-only names left most tracks as "und" and the
// app could not auto-select them. Codes match what Nuvio matches against.
var SUBTITLE_LANGUAGES = {
  english: "en",
  hindi: "hi",
  "हिन्दी": "hi",
  "हिंदी": "hi",
  spanish: "es",
  "español": "es",
  french: "fr",
  "français": "fr",
  german: "de",
  deutsch: "de",
  italian: "it",
  italiano: "it",
  arabic: "ar",
  "العربية": "ar",
  "اَلْعَرَبِيَّةُ": "ar",
  portuguese: "pt",
  "português": "pt",
  russian: "ru",
  "русский": "ru",
  japanese: "ja",
  "日本語": "ja",
  korean: "ko",
  "한국어": "ko",
  chinese: "zh",
  "中文": "zh",
  tamil: "ta",
  telugu: "te",
  bengali: "bn",
  "বাংলা": "bn",
  indonesian: "id",
  "bahasa indonesia": "id",
  malay: "ms",
  melayu: "ms",
  "bahasa melayu": "ms",
  filipino: "tl",
  turkish: "tr",
  "türkçe": "tr",
  urdu: "ur",
  "اردو": "ur",
  "اُردُو": "ur",
  persian: "fa",
  farsi: "fa",
  "فارسی": "fa",
  swahili: "sw",
  kiswahili: "sw",
  hausa: "ha",
  "هَرْشٜن هَوْس": "ha",
  punjabi: "pa",
  "ਪੰਜਾਬੀ": "pa",
  thai: "th",
  "ภาษาไทย": "th",
  vietnamese: "vi",
  "tiếng việt": "vi"
};

function log() {
  try {
    console.log.apply(console, ["[VidLink]"].concat(Array.prototype.slice.call(arguments)));
  } catch (e) {}
}

// The sandbox has no setTimeout/AbortController, so there is no request
// timeout here; the host enforces its own 60s plugin deadline.
async function request(url, headers) {
  var response = await fetch(url, { headers: headers });
  if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
  return await response.text();
}

async function requestJson(url, headers) {
  return JSON.parse(await request(url, headers));
}

// Nuvio passes whatever id the catalogue uses. TMDB ids arrive as digits and
// imdb ids as "tt...", but anime catalogues (AIOMetadata) use episode ids like
// "kitsu:47083:12" or "mal:52991:3", which no TMDB lookup accepts as-is.
// Resolve those to a TMDB id so the provider works with any catalogue and
// numbering the user picks.
var ARM_API = "https://arm.haglund.dev/api/v2/ids";
var ARM_SOURCES = { kitsu: "kitsu", mal: "myanimelist", myanimelist: "myanimelist", anilist: "anilist", anidb: "anidb" };
// Second mapper: ARM is tried first, ani.zip again if ARM is slow or down, so
// one flaky service cannot empty every anime scrape at once.
var ANIZIP_API = "https://api.ani.zip/mappings";
var ANIZIP_KEYS = { kitsu: "kitsu_id", mal: "mal_id", myanimelist: "mal_id", anilist: "anilist_id", anidb: "anidb_id", thetvdb: "thetvdb_id", imdb: "imdb_id", tmdb: "themoviedb_id", themoviedb: "themoviedb_id" };
var TMDB_KEY = "1865f43a0549ca50d341dd9ab8b29f49";

// { tmdb, season } from ARM, then ani.zip. null when neither maps the id.
async function animeMapping(source, value) {
  var armSource = ARM_SOURCES[source];
  if (armSource) {
    try {
      var arm = await requestJson(
        ARM_API + "?source=" + armSource + "&id=" + encodeURIComponent(value),
        { Accept: "application/json" }
      );
      var tmdb = arm && arm.themoviedb != null ? String(arm.themoviedb).split(",")[0].trim() : "";
      var entrySeason = arm && arm["themoviedb-season"] != null ? parseInt(arm["themoviedb-season"], 10) : null;
      if (isPositiveInt(tmdb)) return { tmdb: tmdb, season: entrySeason > 0 ? entrySeason : 1, special: entrySeason === 0 };
    } catch (e) {}
  }
  var zipKey = ANIZIP_KEYS[source];
  if (!zipKey) return null;
  try {
    var zip = await requestJson(ANIZIP_API + "?" + zipKey + "=" + encodeURIComponent(value), { Accept: "application/json" });
    var mapped = zip && zip.mappings;
    var zipTmdb = mapped && mapped.themoviedb_id != null ? String(mapped.themoviedb_id) : "";
    if (isPositiveInt(zipTmdb)) return { tmdb: zipTmdb, season: 1 };
  } catch (e) {}
  return null;
}

async function tmdbJson(path) {
  var hosts = ["https://api.themoviedb.org", "https://api.tmdb.org"];
  var query = path + (path.indexOf("?") < 0 ? "?api_key=" : "&api_key=") + TMDB_KEY;
  for (var i = 0; i < hosts.length; i++) {
    try {
      return await requestJson(hosts[i] + query, { Accept: "application/json" });
    } catch (e) {}
  }
  return null;
}

// TMDB keeps Chinese anime (donghua) under original_language "zh": offer its
// English dub instead of the generic "Original" label. Any lookup failure
// falls back to false.
async function tmdbIsChinese(tmdbId, mediaType) {
  if (!isPositiveInt(tmdbId)) return false;
  var path = mediaType === "tv" || mediaType === "series" || mediaType === "show" || mediaType === "other"
    ? "/3/tv/"
    : "/3/movie/";
  if (mediaType === "anime") path = "/3/tv/";
  try {
    var info = await tmdbJson(path + encodeURIComponent(tmdbId));
    return info && info.original_language === "zh";
  } catch (e) {
    return false;
  }
}

async function tmdbFind(externalSource, value) {
  var body = await tmdbJson("/3/find/" + encodeURIComponent(value) + "?external_source=" + externalSource);
  // TMDB always returns both arrays, and an empty one is truthy: picking
  // "tv_results or movie_results" discarded every IMDb/TVDB movie id.
  var results = ((body && body.tv_results) || []).concat((body && body.movie_results) || []);
  return results.length && isPositiveInt(results[0].id) ? String(results[0].id) : "";
}

// The episode number a catalogue puts in the video id ("kitsu:11:45" = episode
// 45). It is authoritative: some anime catalogues keep numbering continuous
// while the app shows the episodes split into fake seasons.
function episodeFromVideoId(rawId) {
  var match = /^[a-z-]+:\d+:(\d+)$/i.exec(String(rawId == null ? "" : rawId).trim());
  return match ? Number(match[1]) : 0;
}

// Any id Nuvio can pass -> { source, value }. Sources: tmdb, thetvdb, imdb,
// kitsu, mal, anilist, anidb.
function parseAnyId(rawId) {
  var raw = String(rawId == null ? "" : rawId).trim();
  if (!raw) return null;
  var m = /^(tmdb|movie|series)[:/](\d+)/i.exec(raw);
  if (m) return { source: "tmdb", value: m[2] };
  if (/^\d+$/.test(raw)) return { source: "tmdb", value: raw };
  m = /^([a-z-]+)[:/](.+)$/i.exec(raw);
  if (m) {
    var source = m[1].toLowerCase();
    var value = m[2].split(/[:\/]/)[0].trim();
    if (source === "myanimelist") source = "mal";
    if (source === "tvdb" || source === "thetvdb") source = "thetvdb";
    if (source === "imdb") {
      var t = /(tt\d{5,})/i.exec(value);
      if (t) value = t[1];
    }
    return { source: source, value: value };
  }
  var tt = /(tt\d{5,})/i.exec(raw);
  return tt ? { source: "imdb", value: tt[1] } : null;
}

// Resolve any id to a TMDB id. Anime goes through ARM then ani.zip; TVDB/IMDb
// try TMDB's own find first, then ani.zip; anything else falls back to ani.zip.
async function resolveId(rawId) {
  var parsed = parseAnyId(rawId);
  if (!parsed) return { id: "", anime: false, season: 1, special: false };
  var source = parsed.source;
  var value = parsed.value;
  if (source === "tmdb") return { id: value, anime: false, season: 1, special: false };

  var anime = Object.prototype.hasOwnProperty.call(ARM_SOURCES, source);
  if (source === "thetvdb") {
    var byTvdb = await tmdbFind("tvdb_id", value);
    if (byTvdb) return { id: byTvdb, anime: anime, season: 1, special: false };
  }
  if (source === "imdb") {
    var byImdb = await tmdbFind("imdb_id", value);
    if (byImdb) return { id: byImdb, anime: anime, season: 1, special: false };
  }
  var mapped = await animeMapping(source, value);
  if (mapped) return { id: mapped.tmdb, anime: anime, season: mapped.season, special: !!mapped.special };
  return { id: "", anime: anime, season: 1, special: false };
}

// Anime catalogues number episodes within a single entry (Naruto: 1..220 in
// season 1), and some apps split those into seasons for display while the
// video id keeps the real number. VidLink — like TMDB — uses real seasons, so
// this returns every position worth trying, best first: the absolute episode,
// the position the app passed, then a flat season one.
async function animePositions(tmdbId, season, episode, rawEpisode, entrySeason) {
  // Without a catalogue episode number there is nothing to translate: the app
  // already passed a TMDB position, so skip the extra TMDB request.
  if (!(rawEpisode > 0)) return [{ season: season, episode: episode }];
  var show = await tmdbJson("/3/tv/" + encodeURIComponent(tmdbId));
  var seasons = ((show && show.seasons) || [])
    .filter(function (s) { return s && s.season_number >= 1 && s.episode_count > 0; })
    .sort(function (a, b) { return a.season_number - b.season_number; });
  var positions = [];

  function add(seasonNumber, episodeNumber) {
    if (!isPositiveInt(seasonNumber) || !isPositiveInt(episodeNumber)) return;
    for (var i = 0; i < positions.length; i++) {
      if (positions[i].season === seasonNumber && positions[i].episode === episodeNumber) return;
    }
    positions.push({ season: seasonNumber, episode: episodeNumber });
  }

  var offsetOf = function (seasonNumber) {
    var offset = 0;
    for (var i = 0; i < seasons.length; i++) {
      if (seasons[i].season_number >= seasonNumber) break;
      offset += seasons[i].episode_count;
    }
    return offset;
  };

  function positionOf(absolute) {
    var offset = 0;
    for (var i = 0; i < seasons.length; i++) {
      if (absolute <= offset + seasons[i].episode_count) {
        return { season: seasons[i].season_number, episode: absolute - offset };
      }
      offset += seasons[i].episode_count;
    }
    return null;
  }

  if (rawEpisode > 0 && seasons.length) {
    var mapped = positionOf(offsetOf(entrySeason) + rawEpisode);
    if (mapped) add(mapped.season, mapped.episode);
    add(season, episode);
    add(1, rawEpisode);
  } else {
    add(season, episode);
  }
  return positions;
}

function qualityLabel(height) {
  if (height >= 2160) return "4K";
  if (height >= 1440) return "1440p";
  return height + "p";
}

function formatSize(bytes) {
  var value = Number(bytes);
  if (!isFinite(value) || value <= 0) return null;
  return (value / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function languageCode(name) {
  var key = String(name || "").trim().toLowerCase();
  // "Português (Brasil)" and "English (SDH)" name the language first.
  var base = key.replace(/\s*[\(\[].*$/, "").trim();
  if (SUBTITLE_LANGUAGES[key]) return SUBTITLE_LANGUAGES[key];
  if (SUBTITLE_LANGUAGES[base]) return SUBTITLE_LANGUAGES[base];
  if (/^[a-z]{2}$/.test(base)) return base;
  return "und";
}

function subtitlesOf(stream) {
  var captions = Array.isArray(stream.captions) ? stream.captions : [];
  var out = [];
  var seen = {};
  captions.forEach(function (caption) {
    if (!caption || !caption.url || seen[caption.url]) return;
    seen[caption.url] = true;
    var name = caption.language || caption.label || caption.name || "Subtitle";
    out.push({
      url: caption.url,
      language: languageCode(name),
      name: name,
      headers: STREAM_HEADERS
    });
  });
  return out;
}

// VidLink ships a per-quality referer for the CDN (filmboom.top); keep the
// native media UA and forward whatever else the API asks for.
function playbackHeaders(source) {
  var headers = Object.assign({}, STREAM_HEADERS);
  var extra = (source && source.headers) || {};
  Object.keys(extra).forEach(function (key) {
    var value = extra[key];
    if (!value) return;
    if (/^referer$/i.test(key)) headers.Referer = value;
    else if (/^origin$/i.test(key)) headers.Origin = value;
    else if (/^user-agent$/i.test(key)) headers["User-Agent"] = MEDIA_UA;
    else headers[key] = value;
  });
  return headers;
}

// An aggregator page (e.g. fzmovies `...-hmp4.htm`) is HTML, not media; giving
// it to the player leaves it stuck on "starting stream".
function isPlayableUrl(url) {
  var value = String(url || "").trim();
  if (!/^https?:\/\//i.test(value)) return false;
  return !/\.(?:html?|php|aspx?|jsp|cgi)\b/i.test(value);
}

// One entry per declared quality, keeping 1080p and 4K when the source has
// them. When it only has SD/HD, the best available quality is used instead:
// returning nothing made a whole title look like "no sources".
function selectStreams(stream, subtitles, isChinese) {
  var qualities = stream && stream.qualities ? stream.qualities : null;
  if (!qualities) return [];

  var entries = [];
  Object.keys(qualities).forEach(function (key) {
    var entry = qualities[key];
    if (!entry || !entry.url || !isPlayableUrl(entry.url)) return;
    var height = parseInt(key, 10);
    entries.push({
      height: isNaN(height) ? 0 : height,
      label: isNaN(height) ? "Auto" : qualityLabel(height),
      url: String(entry.url),
      size: formatSize(entry.size),
      headers: playbackHeaders(entry)
    });
  });
  if (!entries.length) return [];

  // 1080p and 4K when available; otherwise the best quality there is.
  var chosen = entries.filter(function (entry) {
    return entry.height >= PREFERRED_QUALITY;
  });
  if (!chosen.length) {
    chosen = [entries.reduce(function (best, entry) {
      return entry.height > best.height ? entry : best;
    })];
  }

  return chosen.map(function (entry) {
    return {
      name: "VidLink • " + entry.label,
      title: "VidLink • " + entry.label + " • MP4",
      url: entry.url,
      quality: entry.label,
      size: entry.size,
      language: isChinese ? "English" : "Original",
      type: "mp4",
      provider: "VidLink",
      headers: entry.headers,
      subtitles: subtitles
    };
  });
}

function isPositiveInt(value) {
  if (value === null || value === undefined || String(value).trim() === "") return false;
  var number = Number(value);
  return isFinite(number) && number >= 0 && Math.floor(number) === number;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    var resolved = await resolveId(tmdbId);
    if (!resolved.id) {
      log("could not resolve a TMDB id from " + tmdbId);
      return [];
    }
    // VidLink keys an episode by the show's season 1, and its API answers null
    // for season 0, so a special cannot be fetched here. Leave it empty rather
    // than handing back episode 1 of the main show.
    if (resolved.special || (isPositiveInt(season) && Number(season) === 0)) {
      log("VidLink has no specials for " + tmdbId);
      return [];
    }
    var id = resolved.id;
    // A TMDB id loses the catalogue's "anime" tag; the app's media type keeps
    // it, so a TV library (all TMDB ids) still gets the anime rules.
    var isAnime = resolved.anime || mediaType === "anime";
    // A Chinese anime (donghua) gets its English dub instead of "Original".
    var isChinese = isAnime && isPositiveInt(id) && await tmdbIsChinese(id, mediaType);

    // Nuvio tags anime with the "anime" media type. It is a series when an
    // episode is known (from the app or the video id), and a film otherwise.
    var hasEpisode = isPositiveInt(episode);
    var rawEpisode = episodeFromVideoId(tmdbId);
    // Nuvio's TV app passes season=null plus the absolute episode number for
    // every anime tracker id (kitsu/mal/anilist/anidb), even when it resolved
    // a TMDB id first. A series request with no season is that convention.
    var absoluteStyle = hasEpisode && !isPositiveInt(season);
    // "series"/"show"/"other" are Nuvio's other names for a show.
    var isSeries = mediaType === "tv" || mediaType === "series" || mediaType === "show" ||
      mediaType === "other" || rawEpisode > 0 || (mediaType === "anime" && hasEpisode);
    if (isSeries && !hasEpisode && rawEpisode <= 0) return [];
    var kind = isSeries ? "tv" : "movie";

    // Anime ids carry the episode number; season splits shown by the app are
    // cosmetic. Try TMDB's real positions so the right episode is fetched.
    var positions = [{ season: season, episode: episode }];
    if (kind === "tv") {
      if (rawEpisode > 0) {
        positions = await animePositions(id, season, episode, rawEpisode, resolved.season);
      } else if (absoluteStyle) {
        positions = await animePositions(id, 1, episode, Number(episode), resolved.season);
      }
    }

    // enc-dec.app is VidLink's single hard dependency; retry transient
    // failures so one flaky response doesn't empty every scrape.
    var encoded = null;
    for (var e = 0; e < 3 && (!encoded || !encoded.result); e++) {
      try {
        encoded = await requestJson(
          ENC_API + "?text=" + encodeURIComponent(id),
          { "User-Agent": WEB_UA, Accept: "application/json" }
        );
      } catch (err) {}
    }
    if (!encoded || !encoded.result) {
      log(kind + " " + id + " -> no encrypted id");
      return [];
    }

    for (var p = 0; p < positions.length; p++) {
      var position = positions[p];
      var url = kind === "tv"
        ? VIDLINK_API + "/tv/" + encodeURIComponent(encoded.result) + "/" + position.season + "/" + position.episode
        : VIDLINK_API + "/movie/" + encodeURIComponent(encoded.result);

      var payload = await requestJson(url, API_HEADERS);
      var stream = payload && payload.stream;
      if (!stream) continue;

      var streams = selectStreams(stream, subtitlesOf(stream), isChinese);
      if (streams.length) {
        log(kind + " " + id + " S" + position.season + "E" + position.episode + " -> " + streams.length + " source(s)");
        return streams;
      }
    }

    log(kind + " " + id + " -> no stream");
    return [];
  } catch (e) {
    log("getStreams failed: " + (e && e.message));
    return [];
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
}