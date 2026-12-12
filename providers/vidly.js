/**
 * Vidly provider for Nuvio — movies, shows and anime.
 *
 * Vidly (vidly.pro) publishes an embed page per title. The page carries a
 * sealed payload (base64url + a small XOR stream cipher, no crypto required)
 * that lists the playable HLS masters, their quality label and, for anime, the
 * external VTT subtitle tracks. Movies and shows are addressed by TMDB id:
 *
 *   /movie/{tmdb_id}
 *   /tv/{tmdb_id}/{season}/{episode}
 *
 * Anime is addressed by AniList or MyAnimeList id with the show's absolute
 * episode number, which is why anime tracker ids work without a season:
 *
 *   /anime/{anilist_id}/{episode}/sub
 *   /anime/mal/{mal_id}/{episode}/sub
 *
 * The "sub" route carries the original Japanese audio. A Chinese anime (donghua)
 * has no Japanese track, so it uses the "dub" route for its English audio.
 * Movies and shows keep the manifest's own audio/subtitle tracks.
 *
 * The CDN answers without a referer in some regions but 403s in others, so
 * every stream ships Vidly's referer for the player to forward.
 *
 * No request timeouts: the sandbox (QuickJS) has no setTimeout, so an
 * AbortController-based timeout throws and the scrape returns nothing.
 */

var VIDLY_ORIGIN = "https://vidly.pro";

var WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

var PAGE_HEADERS = {
  "User-Agent": WEB_UA,
  "Accept": "text/html,application/xhtml+xml",
  "Referer": VIDLY_ORIGIN + "/"
};

// The media hosts check the referer on the playlist and on every segment.
var STREAM_HEADERS = {
  "User-Agent": WEB_UA,
  "Referer": VIDLY_ORIGIN + "/"
};

var ARM_API = "https://arm.haglund.dev/api/v2/ids";
var ARM_SOURCES = { kitsu: "kitsu", mal: "myanimelist", myanimelist: "myanimelist", anilist: "anilist", anidb: "anidb" };
var ANIZIP_API = "https://api.ani.zip/mappings";
var ANIZIP_KEYS = { kitsu: "kitsu_id", mal: "mal_id", myanimelist: "mal_id", anilist: "anilist_id", anidb: "anidb_id", thetvdb: "thetvdb_id", imdb: "imdb_id", tmdb: "themoviedb_id", themoviedb: "themoviedb_id" };
var TMDB_KEY = "1865f43a0549ca50d341dd9ab8b29f49";

// Vidly's payload cipher key. The stream is generated in-process, so the TV
// sandbox needs no WebCrypto (which it does not have).
var SEAL_KEY = "vY7#qL2!mZ9@wK4$";

var SUBTITLE_LANGUAGES = {
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  russian: "ru",
  japanese: "ja",
  korean: "ko",
  chinese: "zh",
  arabic: "ar",
  hindi: "hi",
  tamil: "ta",
  telugu: "te"
};

function log() {
  try {
    console.log.apply(console, ["[Vidly]"].concat(Array.prototype.slice.call(arguments)));
  } catch (e) {}
}

async function request(url, headers) {
  var response = await fetch(url, { headers: headers });
  if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
  return await response.text();
}

async function requestJson(url, headers) {
  return JSON.parse(await request(url, headers));
}

function isPositiveInt(value) {
  if (value === null || value === undefined || String(value).trim() === "") return false;
  var number = Number(value);
  return isFinite(number) && number >= 0 && Math.floor(number) === number;
}

// The episode number a catalogue puts in the video id ("kitsu:11:45" = episode
// 45). Anime is numbered absolutely, so it is authoritative.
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

// TMDB keeps Chinese anime (donghua) under original_language "zh". Return true
// so the provider offers its English dub instead of forcing Japanese audio.
// Any lookup failure falls back to false (Japanese anime behaviour).
async function tmdbIsChinese(tmdbId, mediaType) {
  if (!isPositiveInt(tmdbId)) return false;
  var path = "/3/tv/";
  if (mediaType !== "tv" && mediaType !== "series" && mediaType !== "show" && mediaType !== "other") {
    path = "/3/movie/";
  }
  // Anime with an episode is a TV series on TMDB.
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
  // Both arrays are always present and an empty one is truthy, so concatenate
  // them: picking "tv_results or movie_results" drops every movie id.
  var results = ((body && body.tv_results) || []).concat((body && body.movie_results) || []);
  return results.length && isPositiveInt(results[0].id) ? String(results[0].id) : "";
}

// A TMDB id from ARM, then ani.zip. "" when neither maps the id.
async function animeTmdb(source, value) {
  var armSource = ARM_SOURCES[source];
  if (armSource) {
    try {
      var arm = await requestJson(
        ARM_API + "?source=" + armSource + "&id=" + encodeURIComponent(value),
        { Accept: "application/json" }
      );
      var tmdb = arm && arm.themoviedb != null ? String(arm.themoviedb).split(",")[0].trim() : "";
      if (isPositiveInt(tmdb)) return tmdb;
    } catch (e) {}
  }
  var zipKey = ANIZIP_KEYS[source];
  if (!zipKey) return "";
  try {
    var zip = await requestJson(ANIZIP_API + "?" + zipKey + "=" + encodeURIComponent(value), { Accept: "application/json" });
    var mapped = zip && zip.mappings && zip.mappings.themoviedb_id;
    return isPositiveInt(mapped) ? String(mapped) : "";
  } catch (e) {
    return "";
  }
}

// Any id Nuvio can pass -> TMDB id, for the movie/show routes.
async function resolveTmdbId(rawId) {
  var parsed = parseAnyId(rawId);
  if (!parsed) return "";
  if (parsed.source === "tmdb") return parsed.value;
  if (parsed.source === "thetvdb") {
    var byTvdb = await tmdbFind("tvdb_id", parsed.value);
    if (byTvdb) return byTvdb;
  }
  if (parsed.source === "imdb") {
    var byImdb = await tmdbFind("imdb_id", parsed.value);
    if (byImdb) return byImdb;
  }
  return animeTmdb(parsed.source, parsed.value);
}

// An AniList (or MyAnimeList fallback) id for the anime route.
async function resolveAnimeId(rawId, tmdbId) {
  var parsed = parseAnyId(rawId);
  if (parsed && parsed.source === "anilist" && isPositiveInt(parsed.value)) {
    return { id: String(parsed.value), mal: "" };
  }
  if (parsed && ARM_SOURCES[parsed.source]) {
    try {
      var arm = await requestJson(
        ARM_API + "?source=" + ARM_SOURCES[parsed.source] + "&id=" + encodeURIComponent(parsed.value),
        { Accept: "application/json" }
      );
      if (arm && isPositiveInt(arm.anilist)) return { id: String(arm.anilist), mal: "" };
    } catch (e) {}
  }
  if (isPositiveInt(tmdbId)) {
    try {
      var zip = await requestJson(ANIZIP_API + "?themoviedb_id=" + encodeURIComponent(tmdbId), { Accept: "application/json" });
      var mappings = (zip && zip.mappings) || {};
      if (isPositiveInt(mappings.anilist_id)) return { id: String(mappings.anilist_id), mal: "" };
      if (isPositiveInt(mappings.mal_id)) return { id: "", mal: String(mappings.mal_id) };
    } catch (e) {}
  }
  // A MAL id Nuvio passed directly still works on the /anime/mal route.
  if (parsed && parsed.source === "mal" && isPositiveInt(parsed.value)) {
    return { id: "", mal: String(parsed.value) };
  }
  return null;
}

// Absolute episode for Vidly's anime route. Nuvio already sends absolute
// numbers for tracker ids; TMDB season/episode pairs need the real offset.
async function absoluteEpisode(rawId, season, episode, tmdbId) {
  var raw = episodeFromVideoId(rawId);
  if (raw > 0) return raw;
  if (!isPositiveInt(episode) || Number(episode) <= 0) return 1;
  if (!isPositiveInt(season) || Number(season) <= 0) return Number(episode);
  if (!isPositiveInt(tmdbId)) return Number(episode);
  var show = await tmdbJson("/3/tv/" + encodeURIComponent(tmdbId));
  var seasons = ((show && show.seasons) || [])
    .filter(function (s) { return s && s.season_number >= 1 && s.episode_count > 0; })
    .sort(function (a, b) { return a.season_number - b.season_number; });
  var offset = 0;
  for (var i = 0; i < seasons.length; i++) {
    if (seasons[i].season_number >= Number(season)) break;
    offset += seasons[i].episode_count;
  }
  return offset + Number(episode);
}

// The sealed payload is base64url after a "v1." prefix: 12 nonce bytes, then
// the ciphertext. Copy of Vidly's own decoder so no crypto/subtle is needed.
function base64UrlToBytes(value) {
  var text = String(value).replace(/-/g, "+").replace(/_/g, "/");
  var remainder = text.length % 4;
  if (remainder) text += "====".slice(remainder);
  var binary = atob(text);
  var out = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function utf8Decode(bytes) {
  var out = "";
  var i = 0;
  while (i < bytes.length) {
    var c = bytes[i++];
    if (c < 0x80) {
      out += String.fromCharCode(c);
    } else if (c < 0xe0) {
      out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if (c < 0xf0) {
      out += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    } else {
      var cp = ((c & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function unseal(sealed) {
  if (!/^v1\./.test(sealed)) throw new Error("bad payload");
  var all = base64UrlToBytes(sealed.slice(3));
  var nonce = all.subarray(0, 12);
  var data = all.slice(12);
  var schedule = [];
  for (var k = 0; k < 4; k++) {
    var h = (0x811c9dc5 ^ Math.imul(0x9e3779b9, k)) >>> 0;
    for (var s = 0; s < SEAL_KEY.length; s++) h = Math.imul(h ^ SEAL_KEY.charCodeAt(s), 0x1000193) >>> 0;
    for (var b = 0; b < nonce.length; b++) h = Math.imul(h ^ nonce[b], 0x1000193) >>> 0;
    schedule.push(h >>> 0);
  }
  var n = schedule[0];
  var p = schedule[1];
  var l = schedule[2];
  var a = schedule[3];
  var r = 0;
  for (var i = 0; i < data.length; i++) {
    if ((i & 3) === 0) {
      l >>>= 0;
      a >>>= 0;
      var sum = (n + p) | 0;
      n = p ^ (p >>> 9);
      p = (l + (l << 3)) | 0;
      l = (((l << 21) | (l >>> 11)) + (sum = (sum + (a = (a + 1) | 0)) | 0)) | 0;
      r = sum >>> 0;
    }
    data[i] ^= (r >>> ((i & 3) * 8)) & 255;
  }
  return JSON.parse(utf8Decode(data));
}

// The payload is inline for movies/shows and a separate RSC chunk for anime;
// both are the only "v1." strings on the page.
function sealedPayload(html) {
  var match = /(v1\.[A-Za-z0-9_\-\/+=]{100,})/.exec(String(html || ""));
  return match ? match[1] : "";
}

function qualityLabel(height) {
  if (height >= 2160) return "4K";
  if (height >= 1440) return "1440p";
  return height ? height + "p" : "Auto";
}

function declaredLabel(quality) {
  var value = String(quality || "").trim();
  if (/^\d+$/.test(value)) return value + "p";
  if (/^4k$/i.test(value)) return "4K";
  if (/^\d+p$/i.test(value)) return value.toLowerCase();
  return value || "Auto";
}

function heightOf(master) {
  var best = 0;
  // Letterboxed masters (e.g. 1920x800) are still 1080p-class, so the width
  // counts too; otherwise a good 1080p source would look like an 800p one.
  var re = /RESOLUTION=(\d+)x(\d+)/gi;
  var match;
  while ((match = re.exec(String(master || "")))) {
    var height = Math.max(Number(match[2]) || 0, Math.round(((Number(match[1]) || 0) * 9) / 16));
    if (height > best) best = height;
  }
  return best;
}

function resolveUrl(base, ref) {
  if (/^https?:\/\//i.test(ref)) return ref;
  var origin = /^(https?:\/\/[^/]+)/i.exec(String(base || ""));
  if (!origin) return "";
  if (ref.charAt(0) === "/") return origin[1] + ref;
  return String(base).replace(/[?#].*$/, "").replace(/\/[^/]*$/, "/") + ref;
}

// Some Vidly masters keep audio in the variants and list the lowest one first
// (480p, then 720p, then 1080p). A player that opens the first variant then
// plays 480p under a 1080p row. Hand those players the top variant playlist
// instead. A master with separate audio renditions keeps the master URL, or
// the audio rendition would be lost.
function muxedTopVariant(master, masterUrl) {
  var text = String(master || "");
  if (!text || /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text)) return "";
  var lines = text.split(/\r?\n/);
  var best = 0;
  var bestIndex = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue;
    var height = heightOf(lines[i]);
    if (height > best) {
      best = height;
      bestIndex = i;
    }
  }
  if (bestIndex < 0 || best < 1080) return "";
  for (var j = bestIndex + 1; j < lines.length; j++) {
    var row = lines[j].trim();
    if (!row || row.charAt(0) === "#") continue;
    return resolveUrl(masterUrl, row);
  }
  return "";
}

// Vidly keeps every audio track inside one HLS master, so the source list can
// only name the tracks it actually carries. The app's "Preferred audio
// language" setting then picks between them.
//
// Japanese anime keeps its original Japanese audio. A Chinese anime (donghua,
// e.g. Lord of the Mysteries) is played from Vidly's English dub route, so its
// row is labelled English.
function streamLanguage(master, isAnime, isChinese, isDub) {
  if (isDub) return "English";
  if (isAnime && !isChinese) return "Japanese";
  var tags = [];
  var re = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*/gi;
  var match;
  while ((match = re.exec(String(master || "")))) {
    var code = (match[0].match(/LANGUAGE="([^"]+)"/i) || [])[1] || "";
    var name = (match[0].match(/NAME="([^"]+)"/i) || [])[1] || "";
    tags.push((code + " " + name).toLowerCase());
  }
  var hasEnglish = false;
  var hasHindi = false;
  tags.forEach(function (tag) {
    if (/\b(en|eng|english)\b/.test(tag)) hasEnglish = true;
    if (/\b(hi|hin|hindi)\b/.test(tag)) hasHindi = true;
  });
  if (hasEnglish && hasHindi) return "English / Hindi";
  if (hasEnglish) return "English";
  if (hasHindi) return "Hindi";
  // No audio renditions are declared when the media host muxes audio into the
  // variants, so the tracks exist but their languages are not visible here.
  // The row still offers English and Hindi, and the player picks the matching
  // track from its preferred-language setting.
  if (!tags.length) return "English / Hindi";
  return "Original";
}

// Only English and Hindi subtitles are offered.
var SUBTITLE_LANGUAGES_KEPT = { en: true, hi: true };

async function masterOf(url) {
  try {
    return await request(url, STREAM_HEADERS);
  } catch (e) {
    return "";
  }
}

function languageCode(name) {
  var key = String(name || "").trim().toLowerCase();
  if (SUBTITLE_LANGUAGES[key]) return SUBTITLE_LANGUAGES[key];
  if (/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(key)) return key.split("-")[0];
  return "und";
}

function subtitlesOf(stream) {
  var tracks = Array.isArray(stream && stream.subtitles) ? stream.subtitles : [];
  var out = [];
  var seen = {};
  tracks.forEach(function (track) {
    if (!track || !track.url || seen[track.url]) return;
    var language = languageCode(track.lang || track.label);
    if (!SUBTITLE_LANGUAGES_KEPT[language]) return;
    seen[track.url] = true;
    out.push({
      url: String(track.url),
      language: language,
      name: track.label || track.lang || "Subtitle",
      headers: STREAM_HEADERS
    });
  });
  return out;
}

async function streamsOf(payload, isAnime, isChinese, isDub) {
  var entries = (payload && payload.streams) || [];
  var out = [];
  var seen = {};
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    if (!entry || !entry.url || !/^https?:\/\//i.test(String(entry.url)) || seen[entry.url]) continue;
    seen[entry.url] = true;
    var master = await masterOf(String(entry.url));
    // A CDN error page is not HLS; the player would sit on "starting stream".
    if (master && master.indexOf("#EXTM3U") === -1) continue;
    var height = heightOf(master);
    var label = height ? qualityLabel(height) : declaredLabel(entry.quality);
    // A muxed master can list its 480p variant first; serve the top variant so
    // the row's quality is what actually plays.
    var url = muxedTopVariant(master, String(entry.url)) || String(entry.url);
    out.push({
      name: "Vidly • " + label,
      title: "Vidly • " + label + " • HLS",
      url: url,
      quality: label,
      language: streamLanguage(master, isAnime, isChinese, isDub),
      type: "hls",
      provider: "Vidly",
      headers: STREAM_HEADERS,
      subtitles: subtitlesOf(entry)
    });
  }
  // Vidly is the add-on's quality source: only 1080p/4K rows are listed.
  return out.filter(function (stream) {
    return stream.quality === "4K" || (parseInt(stream.quality, 10) || 0) >= 1080;
  });
}

async function pageStreams(path, isAnime, isChinese, isDub) {
  // A missing page or an unreadable payload must not abort the caller: an
  // anime route failure still has the TMDB fallback to try.
  try {
    var html = await request(VIDLY_ORIGIN + path, PAGE_HEADERS);
    var sealed = sealedPayload(html);
    if (!sealed) return [];
    var streams = await streamsOf(unseal(sealed), isAnime, isChinese, isDub);
    log(path + " -> " + streams.length + " source(s)");
    return streams;
  } catch (e) {
    log(path + " failed: " + (e && e.message));
    return [];
  }
}

var ANILIST_API = "https://graphql.anilist.co";
// AniList formats that TMDB keeps in a show's season 0.
var SPECIAL_FORMATS = { SPECIAL: true, TV_SPECIAL: true, OVA: true, ONA: true };

function pad2(value) {
  return value == null || value === "" ? "" : (value < 10 ? "0" : "") + value;
}

function dateKey(date) {
  if (!date || !date.year) return "";
  return date.year + "-" + pad2(date.month) + "-" + pad2(date.day);
}

async function anilistRelations(anilistId) {
  var response = await fetch(ANILIST_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      query:
        "query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id format episodes startDate{year month day}}}}}}",
      variables: { id: Number(anilistId) }
    })
  });
  if (!response.ok) return [];
  var body = JSON.parse(await response.text());
  var edges = body && body.data && body.data.Media && body.data.Media.relations && body.data.Media.relations.edges;
  return Array.isArray(edges) ? edges : [];
}

// TMDB keeps specials inside the parent show as season 0, while AniList gives
// each special its own entry, so the parent's ids cannot fetch one. Return the
// special's AniList id and its episode, or null when it cannot be identified —
// better an empty row than episode 1 of the main show.
async function seasonZeroSpecial(tmdbId, episode) {
  if (!isPositiveInt(tmdbId)) return null;
  var main = "";
  try {
    var zip = await requestJson(ANIZIP_API + "?themoviedb_id=" + encodeURIComponent(tmdbId), { Accept: "application/json" });
    main = zip && zip.mappings && isPositiveInt(zip.mappings.anilist_id) ? String(zip.mappings.anilist_id) : "";
  } catch (e) {}
  if (!main) return null;

  var edges = [];
  try {
    edges = await anilistRelations(main);
  } catch (e) {
    return null;
  }
  var candidates = [];
  edges.forEach(function (edge) {
    var node = edge && edge.node;
    if (!node || !isPositiveInt(node.id) || !SPECIAL_FORMATS[String(node.format || "").toUpperCase()]) return;
    if (!(Number(node.episodes) > 0)) return;
    candidates.push(node);
  });
  if (!candidates.length) return null;

  // One special: TMDB and AniList agree on which entry it is.
  if (candidates.length === 1) {
    var only = candidates[0];
    var within = Number(only.episodes) === 1 ? 1 : Number(episode || 1);
    if (!(within > 0) || within > Number(only.episodes)) within = 1;
    return { id: String(only.id), episode: within };
  }

  // Several specials: pair by air date so the request cannot land on a
  // different special.
  var airDate = "";
  try {
    var info = await tmdbJson("/3/tv/" + encodeURIComponent(tmdbId) + "/season/0/episode/" + encodeURIComponent(episode || 1));
    airDate = info && typeof info.air_date === "string" ? info.air_date : "";
  } catch (e) {}
  if (!airDate) return null;
  var matches = candidates.filter(function (node) {
    return dateKey(node.startDate) === airDate;
  });
  return matches.length === 1 ? { id: String(matches[0].id), episode: 1 } : null;
}

async function getStreams(rawId, mediaType, season, episode) {
  try {
    var type = String(mediaType || "").toLowerCase();
    var isAnime = type === "anime";
    // "series"/"show"/"other" are Nuvio's other names for a show.
    var isTv = type === "tv" || type === "series" || type === "show" || type === "other";
    var rawEpisode = episodeFromVideoId(rawId);
    var hasEpisode = isPositiveInt(episode) && Number(episode) > 0;

    var tmdbId = await resolveTmdbId(rawId);

    // A Chinese anime (donghua) plays Vidly's English dub; Japanese anime
    // keeps the original Japanese audio route.
    var isChinese = isAnime && isPositiveInt(tmdbId) && await tmdbIsChinese(tmdbId, type);
    var route = isChinese ? "/dub" : "/sub";

    // Season 0 is a special, not a season. Vidly's show endpoint falls back to
    // episode 1 for it, so a special only ever comes from its own anime entry.
    if (isPositiveInt(season) && Number(season) === 0 && (isTv || isAnime || rawEpisode > 0)) {
      var special = await seasonZeroSpecial(tmdbId, episode || rawEpisode);
      if (special) {
        var specialStreams = await pageStreams("/anime/" + special.id + "/" + special.episode + route, true, isChinese, isChinese);
        // A dub route that is missing an episode still beats returning nothing.
        if (!specialStreams.length && isChinese) {
          specialStreams = await pageStreams("/anime/" + special.id + "/" + special.episode + "/sub", true, isChinese, false);
        }
        if (specialStreams.length) return specialStreams;
      }
      log("special " + rawId + " S0E" + (episode || rawEpisode) + " -> no stream");
      return [];
    }

    // An anime film has no episode and takes the movie route.
    if (isAnime && (hasEpisode || rawEpisode > 0)) {
      var target = await resolveAnimeId(rawId, tmdbId);
      if (target && (target.id || target.mal)) {
        var number = await absoluteEpisode(rawId, season, episode, tmdbId);
        var animeBase = target.id
          ? "/anime/" + target.id + "/" + number
          : "/anime/mal/" + target.mal + "/" + number;
        var anime = await pageStreams(animeBase + route, true, isChinese, isChinese);
        if (!anime.length && isChinese) {
          anime = await pageStreams(animeBase + "/sub", true, isChinese, false);
        }
        if (anime.length) return anime;
        log("anime " + rawId + " ep" + number + " -> no stream");
      }
      // No AniList mapping: fall through to the TMDB show route rather than
      // dropping a title that Vidly may still host.
    }

    if (!tmdbId) {
      log("could not resolve a TMDB id from " + rawId);
      return [];
    }

    // An anime film (no episode) keeps the movie route.
    if (isTv || rawEpisode > 0 || (isAnime && hasEpisode)) {
      var tvSeason = isPositiveInt(season) && Number(season) > 0 ? Number(season) : 1;
      var tvEpisode = hasEpisode ? Number(episode) : 1;
      // A donghua opened as a plain show still plays the anime dub route: the
      // tv route carries only some episodes and no English audio. Only titles
      // with an anime mapping are checked, so ordinary shows cost no request.
      if (isTv && !isAnime) {
        var animeTarget = await resolveAnimeId(rawId, tmdbId);
        if (animeTarget && (animeTarget.id || animeTarget.mal) && await tmdbIsChinese(tmdbId, type)) {
          var animeNumber = await absoluteEpisode(rawId, season, episode, tmdbId);
          var animePath = animeTarget.id
            ? "/anime/" + animeTarget.id + "/" + animeNumber
            : "/anime/mal/" + animeTarget.mal + "/" + animeNumber;
          var dubbed = await pageStreams(animePath + "/dub", true, true, true);
          if (!dubbed.length) dubbed = await pageStreams(animePath + "/sub", true, true, false);
          if (dubbed.length) return dubbed;
        }
      }
      var tv = await pageStreams("/tv/" + tmdbId + "/" + tvSeason + "/" + tvEpisode, false, false);
      if (tv.length) return tv;
      log("tv " + tmdbId + " S" + tvSeason + "E" + tvEpisode + " -> no stream");
      return [];
    }

    return await pageStreams("/movie/" + tmdbId, false);
  } catch (e) {
    log("getStreams failed: " + (e && e.message));
    return [];
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
}
