/**
 * MegaPlay provider for Nuvio — anime only.
 *
 * MegaPlay (megaplay.buzz) publishes every anime episode as HLS addressed by
 * MyAnimeList id and the show's absolute episode number, so a long anime that
 * a catalogue splits into fake seasons still lands on the right file. The
 * player shell /stream/mal/{malId}/{ep}/{sub} carries the internal file id;
 * /stream/getSources answers with an AES-CBC encrypted payload decrypted
 * in-process: WebCrypto on phones, the sandbox's global crypto-js on Android
 * TV, whose QuickJS has no crypto.subtle, TextEncoder or TextDecoder.
 *
 * The media CDN answers 403 without a megaplay.buzz referer — the playlist and
 * every segment — so each stream ships that referer for the player to forward.
 *
 * No request timeouts: the sandbox (QuickJS) has no setTimeout, so an
 * AbortController-based timeout throws and the scrape returns nothing.
 */

var MEGAPLAY_ORIGIN = "https://megaplay.buzz";

var ARM_API = "https://arm.haglund.dev/api/v2/ids";
// MegaPlay is keyed by MyAnimeList id. Anime ids map through ARM, then ani.zip;
// TMDB ids map through ani.zip too, so a TMDB catalogue reaches MAL as well.
var ARM_SOURCES = { kitsu: "kitsu", mal: "myanimelist", myanimelist: "myanimelist", anilist: "anilist", anidb: "anidb" };
var ANIZIP_API = "https://api.ani.zip/mappings";
var ANIZIP_KEYS = { kitsu: "kitsu_id", mal: "mal_id", myanimelist: "mal_id", anilist: "anilist_id", anidb: "anidb_id", thetvdb: "thetvdb_id", imdb: "imdb_id", tmdb: "themoviedb_id", themoviedb: "themoviedb_id" };
var ANILIST_API = "https://graphql.anilist.co";
var TMDB_KEY = "1865f43a0549ca50d341dd9ab8b29f49";
// AniList formats that TMDB keeps in a show's season 0.
var SPECIAL_FORMATS = { SPECIAL: true, TV_SPECIAL: true, OVA: true, ONA: true };

// MegaPlay's fixed source-encryption key/iv, zero-padded to the AES sizes.
var SOURCE_ENC_KEY = "i?LMTAx0Q6,:}50U";
var SOURCE_ENC_IV = "W0;27ToaUpl_P%'c";

var WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

var API_HEADERS = {
  "User-Agent": WEB_UA,
  "Accept": "application/json",
  "Referer": MEGAPLAY_ORIGIN + "/"
};

// Carries the referer the CDN demands on the playlist and on every segment.
var STREAM_HEADERS = {
  "User-Agent": WEB_UA,
  "Referer": MEGAPLAY_ORIGIN + "/"
};

function log() {
  try {
    console.log.apply(console, ["[MegaPlay]"].concat(Array.prototype.slice.call(arguments)));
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
// 45). It is authoritative: some anime catalogues number continuously while
// the app shows fake seasons, and MegaPlay numbers episodes absolutely too.
function episodeFromVideoId(rawId) {
  var match = /^[a-z-]+:\d+:(\d+)$/i.exec(String(rawId == null ? "" : rawId).trim());
  return match ? Number(match[1]) : 0;
}

// A MyAnimeList id from ARM, then ani.zip. "" when neither maps the id.
async function mapAnime(source, value) {
  var armSource = ARM_SOURCES[source];
  if (armSource) {
    try {
      var arm = await requestJson(
        ARM_API + "?source=" + armSource + "&id=" + encodeURIComponent(value),
        { Accept: "application/json" }
      );
      if (arm && isPositiveInt(arm.myanimelist)) return String(arm.myanimelist);
    } catch (e) {}
  }
  var zipKey = ANIZIP_KEYS[source];
  if (!zipKey) return "";
  try {
    var zip = await requestJson(ANIZIP_API + "?" + zipKey + "=" + encodeURIComponent(value), { Accept: "application/json" });
    var mapped = zip && zip.mappings;
    return mapped && isPositiveInt(mapped.mal_id) ? String(mapped.mal_id) : "";
  } catch (e) {
    return "";
  }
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

// Any id -> a MyAnimeList id. Anime sources map through ARM then ani.zip;
// TMDB/TVDB/IMDb through ani.zip; a MAL id is used directly. A bare TMDB id
// only maps for a series request, so a plain movie spends no request.
async function resolveMalId(rawId, allowTmdb) {
  var parsed = parseAnyId(rawId);
  if (!parsed) return "";
  var source = parsed.source;
  var value = parsed.value;
  if (source === "mal") return value;
  if (source === "tmdb" && !allowTmdb && !/^tmdb[:/]/i.test(String(rawId == null ? "" : rawId).trim())) return "";
  if (!ARM_SOURCES[source] && !ANIZIP_KEYS[source]) return "";
  return await mapAnime(source, value);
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

// Any id -> a TMDB id, used to look up the parent show of a season-0 special.
async function tmdbIdOf(rawId) {
  var parsed = parseAnyId(rawId);
  if (!parsed) return "";
  if (parsed.source === "tmdb") return parsed.value;
  var armSource = ARM_SOURCES[parsed.source];
  if (armSource) {
    try {
      var arm = await requestJson(ARM_API + "?source=" + armSource + "&id=" + encodeURIComponent(parsed.value), { Accept: "application/json" });
      var tmdb = arm && arm.themoviedb != null ? String(arm.themoviedb).split(",")[0].trim() : "";
      if (isPositiveInt(tmdb)) return tmdb;
    } catch (e) {}
  }
  var zipKey = ANIZIP_KEYS[parsed.source];
  if (!zipKey) return "";
  try {
    var zip = await requestJson(ANIZIP_API + "?" + zipKey + "=" + encodeURIComponent(parsed.value), { Accept: "application/json" });
    var mapped = zip && zip.mappings && zip.mappings.themoviedb_id;
    return isPositiveInt(mapped) ? String(mapped) : "";
  } catch (e) {
    return "";
  }
}

// TMDB keeps Chinese anime (donghua) under original_language "zh": MegaPlay
// offers its English dub instead of forcing Japanese audio. Any lookup failure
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
// each special its own entry; MegaPlay is keyed by the entry's MAL id. Pair the
// TMDB special with its AniList entry, or return null rather than episode 1 of
// the main show.
async function seasonZeroMAL(tmdbId, episode) {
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

  var chosen = null;
  var within = 1;
  if (candidates.length === 1) {
    chosen = candidates[0];
    within = Number(chosen.episodes) === 1 ? 1 : Number(episode || 1);
    if (!(within > 0) || within > Number(chosen.episodes)) within = 1;
  } else {
    var airDate = "";
    try {
      var info = await tmdbJson("/3/tv/" + encodeURIComponent(tmdbId) + "/season/0/episode/" + encodeURIComponent(episode || 1));
      airDate = info && typeof info.air_date === "string" ? info.air_date : "";
    } catch (e) {}
    if (!airDate) return null;
    var matches = candidates.filter(function (node) {
      return dateKey(node.startDate) === airDate;
    });
    if (matches.length !== 1) return null;
    chosen = matches[0];
  }

  var mal = await mapAnime("anilist", String(chosen.id));
  return mal ? { mal: mal, episode: within } : null;
}

// The source key and iv are ASCII and zero-padded, so no TextEncoder is
// needed (Android TV's QuickJS does not have one).
function paddedBytes(text, length) {
  var value = String(text);
  var out = new Uint8Array(length);
  for (var i = 0; i < length && i < value.length; i++) out[i] = value.charCodeAt(i) & 0xff;
  return out;
}

function bytesToWordArray(bytes) {
  var words = [];
  for (var i = 0; i < bytes.length; i++) {
    words[i >>> 2] = (words[i >>> 2] || 0) | ((bytes[i] & 0xff) << (24 - (i % 4) * 8));
  }
  return CryptoJS.lib.WordArray.create(words, bytes.length);
}

function wordArrayBytes(wordArray) {
  var bytes = new Uint8Array(wordArray.sigBytes);
  for (var i = 0; i < wordArray.sigBytes; i++) {
    bytes[i] = (wordArray.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
  }
  return bytes;
}

// JSON from MegaPlay is UTF-8; decode it without TextDecoder, which the TV
// sandbox also lacks.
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

function base64UrlToBytes(value) {
  var text = String(value).replace(/-/g, "+").replace(/_/g, "/");
  var remainder = text.length % 4;
  if (remainder) text += "====".slice(remainder);
  var binary = atob(text);
  var out = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function decryptSources(encrypted) {
  var cipher = base64UrlToBytes(encrypted);
  var keyBytes = paddedBytes(SOURCE_ENC_KEY, 32);
  var ivBytes = paddedBytes(SOURCE_ENC_IV, 16);

  if (typeof crypto !== "undefined" && crypto && crypto.subtle) {
    var key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
    var plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: ivBytes }, key, cipher);
    return JSON.parse(utf8Decode(new Uint8Array(plain)));
  }

  // Nuvio loads crypto-js as a global before every plugin; use it when the
  // host has no WebCrypto (Android TV).
  if (typeof CryptoJS !== "undefined" && CryptoJS && CryptoJS.AES) {
    var decrypted = CryptoJS.AES.decrypt(
      CryptoJS.lib.CipherParams.create({ ciphertext: bytesToWordArray(cipher) }),
      bytesToWordArray(keyBytes),
      {
        iv: bytesToWordArray(ivBytes),
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7
      }
    );
    return JSON.parse(utf8Decode(wordArrayBytes(decrypted)));
  }

  throw new Error("no AES-CBC implementation available");
}

// The master playlist is a single rendition. Returns its text, or "" when the
// host is unreachable — the signal to fail over to a mirror.
async function masterOf(url) {
  try {
    return await request(url, STREAM_HEADERS);
  } catch (e) {
    return "";
  }
}

function heightOf(master) {
  var match = /RESOLUTION=\d+x(\d+)/i.exec(master || "");
  return match ? Number(match[1]) : 0;
}

function swapHost(url, host) {
  return String(url).replace(/^https?:\/\/[^/]+/i, "https://" + host);
}

// The same file is mirrored on MegaPlay's alternate server (?s=tcdn) and on the
// host its check_domain.json declares. Collect those so a dead primary host can
// fail over instead of returning a URL the player cannot open.
async function mirrorFiles(fileId, primaryFile) {
  var mirrors = [];
  try {
    var alt = await requestJson(
      MEGAPLAY_ORIGIN + "/stream/getSources?id=" + fileId + "&s=tcdn",
      Object.assign({ "X-Requested-With": "XMLHttpRequest" }, API_HEADERS)
    );
    if (alt && alt.enc) {
      var altSources = await decryptSources(alt.enc);
      if (altSources && altSources.file && String(altSources.file) !== primaryFile) {
        mirrors.push(String(altSources.file));
      }
    }
  } catch (e) {}
  try {
    var domain = await requestJson(MEGAPLAY_ORIGIN + "/lib/check_domain.json", {
      Accept: "application/json",
      "User-Agent": WEB_UA,
      "Referer": MEGAPLAY_ORIGIN + "/"
    });
    if (domain && domain.fallback) {
      var swapped = swapHost(primaryFile, String(domain.fallback));
      if (mirrors.indexOf(swapped) === -1) mirrors.push(swapped);
    }
  } catch (e) {}
  return mirrors;
}

function qualityLabel(height) {
  if (height >= 2160) return "4K";
  if (height >= 1440) return "1440p";
  return height ? height + "p" : "Auto";
}

// The bundle ships an English caption; other languages are left to the user's
// subtitle addon.
function englishSubtitles(tracks) {
  var out = [];
  (Array.isArray(tracks) ? tracks : []).forEach(function (track) {
    if (!track || track.kind !== "captions" || !track.file) return;
    if (!/^english/i.test(String(track.label || "").trim())) return;
    out.push({
      url: String(track.file),
      language: "en",
      name: track.label || "English",
      headers: STREAM_HEADERS
    });
  });
  return out;
}

async function getStreams(rawId, mediaType, season, episode) {
  try {
    var malId = "";
    var specialEpisode = 0;
    // Season 0 is a special. MegaPlay keeps each special as its own MAL entry,
    // so the parent show's MAL id would return episode 1 of the series.
    if (isPositiveInt(season) && Number(season) === 0) {
      var special = await seasonZeroMAL(await tmdbIdOf(rawId), episode);
      if (!special) {
        log("special " + rawId + " S0E" + episode + " -> no stream");
        return [];
      }
      malId = special.mal;
      specialEpisode = special.episode;
    } else {
      // A TMDB id is only mapped for series/anime requests, so plain movies
      // never spend a mapping request. Nuvio passes anime with season=null and
      // an absolute episode, while ordinary TV requests have a season.
      var allowTmdb = mediaType === "anime" ||
        (isPositiveInt(episode) && Number(episode) > 0 &&
          ((isPositiveInt(season) && Number(season) > 0) || season == null));
      malId = await resolveMalId(rawId, allowTmdb);
      if (!malId) {
        log("not an anime id: " + rawId);
        return [];
      }
    }

    // A Chinese anime (donghua) gets its English dub instead of Japanese. The
    // check is not tied to the anime media type: catalogues also open one as a
    // plain show, and a bare TMDB id makes the lookup free.
    var parsedId = parseAnyId(rawId);
    var chineseTmdb = parsedId && parsedId.source === "tmdb"
      ? parsedId.value
      : mediaType === "anime" ? await tmdbIdOf(rawId) : "";
    var isChinese = isPositiveInt(chineseTmdb) && await tmdbIsChinese(chineseTmdb, mediaType);

    var episodeNumber = specialEpisode || episodeFromVideoId(rawId);
    if (!episodeNumber && isPositiveInt(episode) && Number(episode) > 0) episodeNumber = Number(episode);
    if (!episodeNumber) episodeNumber = 1;

    var dubbed = isChinese;
    var page = await request(MEGAPLAY_ORIGIN + "/stream/mal/" + malId + "/" + episodeNumber + (dubbed ? "/dub" : "/sub"), API_HEADERS);
    var fileId = /data-id="(\d+)"/.exec(page);
    if (!fileId && dubbed) {
      // No dub for this episode: the subbed Chinese audio beats nothing.
      dubbed = false;
      page = await request(MEGAPLAY_ORIGIN + "/stream/mal/" + malId + "/" + episodeNumber + "/sub", API_HEADERS);
      fileId = /data-id="(\d+)"/.exec(page);
    }
    if (!fileId) {
      log("mal:" + malId + " ep" + episodeNumber + " -> no file");
      return [];
    }

    var payload = await requestJson(
      MEGAPLAY_ORIGIN + "/stream/getSources?id=" + fileId[1],
      Object.assign({ "X-Requested-With": "XMLHttpRequest" }, API_HEADERS)
    );
    if (!payload || !payload.enc) {
      log("mal:" + malId + " ep" + episodeNumber + " -> no encrypted sources");
      return [];
    }

    var sources = await decryptSources(payload.enc);
    if (!sources || !sources.file) {
      log("mal:" + malId + " ep" + episodeNumber + " -> empty payload");
      return [];
    }

    var playable = String(sources.file);
    var master = await masterOf(playable);
    if (!master) {
      var mirrors = await mirrorFiles(fileId[1], playable);
      for (var m = 0; m < mirrors.length && !master; m++) {
        master = await masterOf(mirrors[m]);
        if (master) playable = mirrors[m];
      }
    }
    // An unreadable or non-HLS master would stall the player on "starting
    // stream", so it is not offered at all.
    if (!master || master.indexOf("#EXTM3U") === -1) {
      log("mal:" + malId + " ep" + episodeNumber + " -> unreadable master");
      return [];
    }
    var label = qualityLabel(heightOf(master));
    log("mal:" + malId + " ep" + episodeNumber + " -> " + label);
    return [{
      name: "MegaPlay • " + label + (dubbed ? " (Dub)" : " (Sub)"),
      title: "MegaPlay • " + label + " • HLS",
      url: playable,
      quality: label,
      language: dubbed ? "English" : (isChinese ? "Original" : "Japanese"),
      type: "hls",
      provider: "MegaPlay",
      headers: STREAM_HEADERS,
      subtitles: englishSubtitles(payload.tracks)
    }];
  } catch (e) {
    log("getStreams failed: " + (e && e.message));
    return [];
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
}
