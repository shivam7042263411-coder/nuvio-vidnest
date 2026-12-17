/**
 * SSR Movies provider for Nuvio — Bollywood movies and Indian reality shows.
 *
 * Flow:
 *   TMDB id/title (+ season, episode, air date) -> SSR Movies WordPress search
 *     -> the post for this movie, or the post/heading for this episode
 *     -> linkszilla view page -> HubCloud/GDFlix mirror -> direct video file
 *
 * Reality shows (Bigg Boss, Khatron Ke Khiladi, ...) either keep every
 * episode in one post with "Episode N - date" headings, or publish one post
 * per episode titled with its air date. Both layouts are matched explicitly;
 * an episode request never falls back to a different episode or show.
 *
 * No timers, AbortController or TextEncoder/TextDecoder: the QuickJS Android
 * TV sandbox has none of them, and the host enforces its own 60s deadline.
 */

var SSR_HOSTS = ["https://site7.ssrmovies.page", "https://site6.ssrmovies.page"];
var SSR_BASE = SSR_HOSTS[0];

var TMDB_KEY = "1865f43a0549ca50d341dd9ab8b29f49";
var TMDB_HOSTS = ["https://api.tmdb.org", "https://api.themoviedb.org"];

var UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

var GD_KEY = "acbe2066696a1d44345698deb3d9ebf9ae9bbdfd";
var MAX_SEARCH_TITLES = 3;
var MAX_CONTENT_POSTS = 3;

var SERIES_CATEGORIES = [2, 106, 114]; // TV Shows, Web Series, WWE

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toInt(value, fallback) {
    var n = parseInt(value, 10);
    return isNaN(n) ? fallback : n;
}

function isPositiveInt(value) {
    var n = Number(value);
    return isFinite(n) && Math.floor(n) === n && n > 0;
}

function pad2(n) {
    return n < 10 ? "0" + n : String(n);
}

function decodeEntities(value) {
    var s = String(value == null ? "" : value);
    return s
        .replace(/&#(\d+);/g, function (_, code) {
            return String.fromCharCode(toInt(code, 32));
        })
        .replace(/&#x([0-9a-f]+);/gi, function (_, code) {
            return String.fromCharCode(parseInt(code, 16));
        })
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, "-");
}

function stripTags(html) {
    return decodeEntities(String(html || "").replace(/<[^>]*>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
}

function normalizeTitle(value) {
    return decodeEntities(value)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function getText(url, headers, label) {
    var last = null;
    for (var attempt = 0; attempt < 2; attempt++) {
        try {
            var res = await fetch(url, { headers: headers });
            if (res.ok) return await res.text();
            last = new Error(label + " HTTP " + res.status);
        } catch (e) {
            last = e;
        }
    }
    throw last || new Error(label + " failed");
}

async function getJson(url, headers, label) {
    var text = await getText(url, headers, label);
    return JSON.parse(text);
}

async function postForm(url, body, headers, label) {
    var res = await fetch(url, { method: "POST", headers: headers, body: body });
    if (!res.ok) throw new Error(label + " HTTP " + res.status);
    return await res.text();
}

// ---------------------------------------------------------------------------
// TMDB metadata
// ---------------------------------------------------------------------------

async function tmdbJson(path) {
    var sep = path.indexOf("?") < 0 ? "?" : "&";
    var urlPath = path + sep + "api_key=" + TMDB_KEY + "&language=en-US";
    var last = null;
    for (var i = 0; i < TMDB_HOSTS.length; i++) {
        try {
            return await getJson(TMDB_HOSTS[i] + urlPath, { Accept: "application/json" }, "TMDB");
        } catch (e) {
            last = e;
        }
    }
    throw last || new Error("TMDB failed");
}

function parseContentId(rawId) {
    var raw = String(rawId == null ? "" : rawId).trim();
    if (!raw) return null;
    var m = /^(tmdb|movie|series|show)[:/](\d+)/i.exec(raw);
    if (m) return { source: "tmdb", value: m[2] };
    if (/^\d+$/.test(raw)) return { source: "tmdb", value: raw };
    m = /^([a-z-]+)[:/](.+)$/i.exec(raw);
    if (m) {
        var source = m[1].toLowerCase();
        var value = m[2].split(/[:\/]/)[0].trim();
        if (source === "imdb") {
            var tt = /(tt\d{5,})/i.exec(value);
            if (tt) value = tt[1];
        }
        return { source: source, value: value };
    }
    var bare = /(tt\d{5,})/i.exec(raw);
    return bare ? { source: "imdb", value: bare[1] } : null;
}

async function resolveTmdbId(rawId, isMovie) {
    var parsed = parseContentId(rawId);
    if (!parsed) return "";
    if (parsed.source === "tmdb") return parsed.value;
    if (parsed.source === "imdb") {
        var found = await tmdbJson("/3/find/" + encodeURIComponent(parsed.value) + "?external_source=imdb_id");
        var tv = (found && found.tv_results) || [];
        var movies = (found && found.movie_results) || [];
        var pick = isMovie ? movies[0] || tv[0] : tv[0] || movies[0];
        return pick && pick.id ? String(pick.id) : "";
    }
    return "";
}

function addTitleVariants(titles, value) {
    var text = String(value == null ? "" : value).trim();
    if (!text || !/^[\x20-\x7e]+$/.test(text)) return;
    function push(v) {
        v = String(v || "").replace(/\s+/g, " ").trim();
        if (!v || normalizeTitle(v).length < 2) return;
        var norm = normalizeTitle(v);
        for (var i = 0; i < titles.length; i++) {
            if (normalizeTitle(titles[i]) === norm) return;
        }
        titles.push(v);
    }
    push(text);
    var colon = text.indexOf(":");
    if (colon >= 0) push(text.slice(colon + 1));
}

function yearOfDate(value) {
    var m = /^(\d{4})-/.exec(String(value || ""));
    return m ? toInt(m[1], 0) : 0;
}

async function getMetadata(rawId, isMovie, season, episode) {
    var id = await resolveTmdbId(rawId, isMovie);
    if (!id) return null;
    var titles = [];

    if (isMovie) {
        var movie = await tmdbJson("/3/movie/" + encodeURIComponent(id));
        if (!movie) return null;
        addTitleVariants(titles, movie.title);
        addTitleVariants(titles, movie.original_title);
        try {
            var altMovie = await tmdbJson("/3/movie/" + encodeURIComponent(id) + "/alternative_titles");
            var altRows = (altMovie && altMovie.titles) || [];
            for (var i = 0; i < altRows.length && titles.length < 5; i++) {
                addTitleVariants(titles, altRows[i] && altRows[i].title);
            }
        } catch (e) {}
        return {
            kind: "movie",
            id: id,
            titles: titles,
            year: yearOfDate(movie.release_date),
            airDate: "",
            showTitle: movie.title || movie.original_title || titles[0] || ""
        };
    }

    var show = await tmdbJson("/3/tv/" + encodeURIComponent(id));
    if (!show) return null;
    addTitleVariants(titles, show.name);
    addTitleVariants(titles, show.original_name);
    try {
        var altShow = await tmdbJson("/3/tv/" + encodeURIComponent(id) + "/alternative_titles");
        var altShows = (altShow && altShow.results) || [];
        for (var j = 0; j < altShows.length && titles.length < 5; j++) {
            addTitleVariants(titles, altShows[j] && altShows[j].title);
        }
    } catch (e) {}

    var wantedSeason = toInt(season, 1);
    var wantedEpisode = toInt(episode, 1);
    var seasonYear = 0;
    var airDate = "";
    var seasons = show.seasons || [];
    for (var s = 0; s < seasons.length; s++) {
        if (toInt(seasons[s].season_number, -1) === wantedSeason) {
            seasonYear = yearOfDate(seasons[s].air_date);
            break;
        }
    }
    try {
        var seasonData = await tmdbJson(
            "/3/tv/" + encodeURIComponent(id) + "/season/" + encodeURIComponent(wantedSeason)
        );
        if (seasonData) {
            if (!seasonYear) seasonYear = yearOfDate(seasonData.air_date);
            var eps = seasonData.episodes || [];
            for (var e = 0; e < eps.length; e++) {
                if (toInt(eps[e].episode_number, -1) === wantedEpisode) {
                    airDate = String(eps[e].air_date || "");
                    if (!seasonYear) seasonYear = yearOfDate(airDate);
                    break;
                }
            }
        }
    } catch (e) {}

    return {
        kind: "tv",
        id: id,
        titles: titles,
        year: seasonYear,
        airDate: airDate,
        showTitle: show.name || show.original_name || titles[0] || ""
    };
}

// ---------------------------------------------------------------------------
// SSR Movies WordPress API
// ---------------------------------------------------------------------------

async function ssrRequest(path) {
    var last = null;
    for (var i = 0; i < SSR_HOSTS.length; i++) {
        try {
            return await getText(SSR_HOSTS[i] + path, { "User-Agent": UA, Accept: "application/json" }, "SSR Movies");
        } catch (e) {
            last = e;
        }
    }
    throw last || new Error("SSR Movies failed");
}

async function ssrSearch(query) {
    var path =
        "/wp-json/wp/v2/posts?search=" +
        encodeURIComponent(query) +
        "&per_page=100&orderby=relevance&_fields=id,title,link,categories";
    var data = JSON.parse(await ssrRequest(path));
    return Array.isArray(data) ? data : [];
}

async function ssrPosts(ids) {
    if (!ids.length) return [];
    var path =
        "/wp-json/wp/v2/posts?include=" +
        ids.join(",") +
        "&per_page=" +
        ids.length +
        "&_fields=id,title,link,categories,content";
    var data = JSON.parse(await ssrRequest(path));
    return Array.isArray(data) ? data : [];
}

// ---------------------------------------------------------------------------
// Title / date / quality parsing
// ---------------------------------------------------------------------------

var MONTHS = {
    january: 1, jan: 1,
    february: 2, feb: 2,
    march: 3, mar: 3,
    april: 4, apr: 4,
    may: 5,
    june: 6, jun: 6,
    july: 7, jul: 7,
    august: 8, aug: 8,
    september: 9, sep: 9, sept: 9,
    october: 10, oct: 10,
    november: 11, nov: 11,
    december: 12, dec: 12
};

function dateIsoFromText(text) {
    var m = String(text || "").match(
        /(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{4})/i
    );
    if (!m) return "";
    var month = MONTHS[String(m[2]).toLowerCase()];
    if (!month) return "";
    return m[3] + "-" + pad2(month) + "-" + pad2(toInt(m[1], 1));
}

function qualityFromText(text) {
    var s = String(text || "");
    if (/\b(2160p|4k|uhd)\b/i.test(s)) return { label: "4K", rank: 5 };
    if (/\b1440p\b/i.test(s)) return { label: "1440p", rank: 4 };
    if (/\b1080p\b/i.test(s)) return { label: "1080p", rank: 3 };
    if (/\b720p\b/i.test(s)) return { label: "720p", rank: 2 };
    if (/\b480p\b/i.test(s)) return { label: "480p", rank: 1 };
    if (/\b360p\b/i.test(s)) return { label: "360p", rank: 0 };
    return null;
}

function sizeFromText(text) {
    var m = String(text || "").match(/(\d+(?:\.\d+)?)\s*(GB|MB)\b/i);
    return m ? m[1] + m[2].toUpperCase() : "";
}

function episodeFromText(text) {
    var s = String(text || "");
    var m =
        /\bEpisode\s*0*(\d+)\b/i.exec(s) ||
        /\bEp\s*0*(\d+)\b/i.exec(s) ||
        /\bS\d{1,2}E0*(\d+)\b/i.exec(s);
    return m ? toInt(m[1], null) : null;
}

function parsePostTitle(raw) {
    var title = decodeEntities(raw).replace(/\s+/g, " ").trim();
    var se =
        /\bS\s*0*(\d{1,2})(?:E\s*0*(\d{1,3}))?\b/i.exec(title) ||
        /\bSeason\s*0*(\d{1,2})\b/i.exec(title);
    var season = se ? toInt(se[1], null) : null;
    var episode = se && se[2] ? toInt(se[2], null) : null;
    var yearMatch = /\b((?:19|20)\d{2})\b/.exec(title);
    var year = yearMatch ? toInt(yearMatch[1], 0) : 0;

    var cutAt = title.length;
    var cutPatterns = [
        /[\(\[\s-]*\b(?:19|20)\d{2}\b/,
        /\bS\s*0*\d{1,2}(?:E\s*0*\d{1,3})?\b/i,
        /\bSeason\s*0*\d{1,2}\b/i,
        /\b(?:4K|UHD|2160p|1440p|1080p|720p|480p|360p|WEB-?DL|WEBRip|Blu-?Ray|HDRip|HDTV|CAMRip|HDCAM|AMZN|NF|ZEE5|Hotstar|Disney|Complete|Dual Audio|Hindi|English|ORG)\b/i
    ];
    for (var i = 0; i < cutPatterns.length; i++) {
        var m = cutPatterns[i].exec(title);
        if (m && m.index < cutAt) cutAt = m.index;
    }
    var name = title.slice(0, cutAt).replace(/[\s\-:\(\[]+$/g, "").trim() || title;
    return {
        title: title,
        name: name,
        year: year,
        season: season,
        episode: episode,
        dateIso: dateIsoFromText(title)
    };
}

function matchesWantedTitle(parsed, meta, allowMoviePrefix) {
    var norm = normalizeTitle(parsed.name);
    if (!norm) return false;
    var titles = meta.titles || [];
    for (var i = 0; i < titles.length; i++) {
        var wanted = normalizeTitle(titles[i]);
        if (!wanted) continue;
        if (wanted === norm) return true;
        // TMDB often keeps only the short title ("Dhurandhar") while the site
        // appends a subtitle ("Dhurandhar The Revenge"). Accept that only for
        // movies, with a near year and no numeric sequel suffix.
        if (allowMoviePrefix && meta.year && parsed.year && Math.abs(meta.year - parsed.year) <= 1) {
            if (norm.indexOf(wanted + " ") === 0) {
                var extra = norm.slice(wanted.length + 1).split(" ");
                if (extra.length >= 1 && extra.length <= 3 && !/^\d+$/.test(extra[0])) return true;
            }
        }
    }
    return false;
}

function postHasCategory(post, ids) {
    var cats = (post && post.categories) || [];
    for (var i = 0; i < cats.length; i++) {
        if (ids.indexOf(toInt(cats[i], -1)) >= 0) return true;
    }
    return false;
}

function candidateFromRow(row, meta, allowMoviePrefix) {
    var rawTitle = row && row.title && (row.title.rendered || row.title);
    var parsed = parsePostTitle(rawTitle);
    if (!matchesWantedTitle(parsed, meta, allowMoviePrefix)) return null;
    return {
        id: toInt(row.id, 0),
        link: String(row.link || ""),
        categories: row.categories || [],
        parsed: parsed,
        title: parsed.title,
        name: parsed.name,
        year: parsed.year,
        season: parsed.season,
        episode: parsed.episode,
        dateIso: parsed.dateIso,
        quality: qualityFromText(parsed.title)
    };
}

// ---------------------------------------------------------------------------
// Movie / show candidate search
// ---------------------------------------------------------------------------

function movieScore(candidate, meta) {
    var c = candidate;
    var score = 100;
    if (meta.year && c.year) {
        if (c.year === meta.year) score += 50;
        else if (Math.abs(c.year - meta.year) <= 1) score += 10;
        else return -1;
    }
    if (c.season != null) return -1; // a series post is not the movie
    if (postHasCategory({ categories: c.categories }, SERIES_CATEGORIES)) return -1;
    if (/\bhindi\b/i.test(c.title)) score += 25;
    if (/\borg\b/i.test(c.title)) score += 10;
    if (/\bdual audio\b/i.test(c.title)) score -= 15;
    if (/\bbollywood\b/i.test(c.title)) score += 15;
    if (c.categories.indexOf(3) >= 0) score += 20; // Bollywood Movies
    if (c.categories.indexOf(7) >= 0) score -= 5; // Dual Audio Movies
    if (c.quality) score += c.quality.rank * 2;
    return score;
}

async function findMovieCandidates(meta) {
    var queries = [];
    var main = meta.titles[0] || "";
    if (main) queries.push(meta.year ? main + " " + meta.year : main);
    for (var t = 1; t < meta.titles.length && queries.length < MAX_SEARCH_TITLES; t++) {
        queries.push(meta.year ? meta.titles[t] + " " + meta.year : meta.titles[t]);
    }
    var seen = {};
    var candidates = [];
    for (var qi = 0; qi < queries.length; qi++) {
        var rows;
        try {
            rows = await ssrSearch(queries[qi]);
        } catch (e) {
            continue;
        }
        for (var r = 0; r < rows.length; r++) {
            var id = toInt(rows[r].id, 0);
            if (!id || seen[id]) continue;
            seen[id] = true;
            var c = candidateFromRow(rows[r], meta, true);
            if (!c) continue;
            c.score = movieScore(c, meta);
            if (c.score >= 0) candidates.push(c);
        }
        if (candidates.length) break;
    }
    candidates.sort(function (a, b) {
        return b.score - a.score;
    });
    return candidates;
}

function showScore(candidate, meta, season, episode) {
    var c = candidate;
    var score = 100;
    var verified = false;
    if (c.season != null) {
        if (c.season !== season) return -1;
        score += 60;
        verified = true;
    }
    if (c.episode != null) {
        if (c.episode !== episode) return -1;
        score += 80;
        verified = true;
    }
    if (c.dateIso) {
        if (meta.airDate) {
            if (c.dateIso !== meta.airDate) return -1;
            score += 80;
            verified = true;
        } else {
            score += 20;
        }
    }
    if (!verified) return -1; // never guess an episode or season from a bare title
    if (meta.year && c.year) {
        if (c.year === meta.year) score += 30;
        else if (Math.abs(c.year - meta.year) <= 1) score += 5;
        else if (c.season == null) return -1;
    }
    if (c.quality) score += c.quality.rank * 2;
    if (/\bcomplete\b/i.test(c.title)) score += 5;
    return score;
}

async function findShowCandidates(meta, season, episode) {
    var queries = [];
    var seasonTag = "S" + pad2(season);
    var main = meta.titles[0] || "";
    if (main) queries.push(main + " " + seasonTag);
    for (var t = 1; t < meta.titles.length && queries.length < MAX_SEARCH_TITLES; t++) {
        queries.push(meta.titles[t] + " " + seasonTag);
    }
    if (main) queries.push(main);
    var seen = {};
    var candidates = [];
    for (var qi = 0; qi < queries.length; qi++) {
        var rows;
        try {
            rows = await ssrSearch(queries[qi]);
        } catch (e) {
            continue;
        }
        for (var r = 0; r < rows.length; r++) {
            var id = toInt(rows[r].id, 0);
            if (!id || seen[id]) continue;
            seen[id] = true;
            var c = candidateFromRow(rows[r], meta, false);
            if (!c) continue;
            c.score = showScore(c, meta, season, episode);
            if (c.score >= 0) candidates.push(c);
        }
        if (candidates.length) break;
    }
    candidates.sort(function (a, b) {
        return b.score - a.score;
    });
    return candidates;
}

// ---------------------------------------------------------------------------
// Post content parsing
// ---------------------------------------------------------------------------

function isMirrorUrl(url) {
    return /^https?:\/\/(?:[^\/]*\.)?(?:linkszilla\.[a-z]+|direct-cloud\.[a-z]+|hubcloud\.[a-z]+|gdflix\.[a-z]+|pixeldrain\.(?:com|dev))\//i.test(
        String(url || "")
    );
}

function isDirectMirrorUrl(url) {
    return /^https?:\/\/(?:[^\/]*\.)?(?:hubcloud\.[a-z]+|gdflix\.[a-z]+|pixeldrain\.(?:com|dev))\//i.test(
        String(url || "")
    );
}

function parseContent(contentHtml) {
    var html = String(contentHtml || "");
    var anchors = [];
    var episodes = {};
    var byDate = {};
    var sectionCount = 0;
    var currentEp = null;
    var currentDate = "";
    var re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>|<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    var m;
    while ((m = re.exec(html))) {
        if (m[2] != null) {
            var heading = stripTags(m[2]);
            var ep = episodeFromText(heading);
            var date = dateIsoFromText(heading);
            if (ep != null) {
                currentEp = ep;
                currentDate = date || "";
                if (!episodes[ep]) episodes[ep] = { episode: ep, date: currentDate, anchors: [] };
                else if (!episodes[ep].date && currentDate) episodes[ep].date = currentDate;
                sectionCount++;
            } else if (date) {
                currentEp = null;
                currentDate = date;
                if (!byDate[date]) byDate[date] = { date: date, anchors: [] };
                sectionCount++;
            } else {
                currentEp = null;
                currentDate = "";
            }
            continue;
        }
        var url = decodeEntities(m[3] || "").trim();
        var label = stripTags(m[4]);
        if (!isMirrorUrl(url)) continue;
        var anchor = {
            url: url,
            label: label,
            quality: qualityFromText(label) || qualityFromText(url),
            size: sizeFromText(label),
            episode: null
        };
        var labelEp = episodeFromText(label);
        var epKey = currentEp != null ? currentEp : labelEp;
        if (epKey != null) {
            anchor.episode = epKey;
            if (!episodes[epKey]) episodes[epKey] = { episode: epKey, date: currentDate, anchors: [] };
            if (currentEp == null && currentDate && !episodes[epKey].date) episodes[epKey].date = currentDate;
            episodes[epKey].anchors.push(anchor);
        } else if (currentDate) {
            if (!byDate[currentDate]) byDate[currentDate] = { date: currentDate, anchors: [] };
            byDate[currentDate].anchors.push(anchor);
        }
        anchors.push(anchor);
    }
    return {
        anchors: anchors,
        episodes: episodes,
        byDate: byDate,
        hasStructure: sectionCount > 0
    };
}

function dedupeAnchors(list) {
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (!a || !a.url || seen[a.url]) continue;
        seen[a.url] = true;
        out.push(a);
    }
    return out;
}

function episodeAnchors(parsed, episode, airDate) {
    if (parsed.episodes[episode] && parsed.episodes[episode].anchors.length) {
        return dedupeAnchors(parsed.episodes[episode].anchors);
    }
    if (airDate) {
        if (parsed.byDate[airDate] && parsed.byDate[airDate].anchors.length) {
            return dedupeAnchors(parsed.byDate[airDate].anchors);
        }
        var keys = Object.keys(parsed.episodes);
        for (var i = 0; i < keys.length; i++) {
            var bucket = parsed.episodes[keys[i]];
            if (bucket && bucket.date === airDate && bucket.anchors.length) {
                return dedupeAnchors(bucket.anchors);
            }
        }
    }
    return [];
}

function pickTargets(anchors, episode, airDate, candidate) {
    var parsed = parseContent(anchors);
    var list;
    if (parsed.hasStructure || Object.keys(parsed.episodes).length || Object.keys(parsed.byDate).length) {
        list = episodeAnchors(parsed, episode, airDate);
    } else {
        // A single-episode post carries no episode headings; accept its links
        // only when its title already proved it is this episode.
        var explicit = candidate.episode != null && candidate.episode === episode;
        var dated = candidate.dateIso && airDate && candidate.dateIso === airDate;
        list = explicit || dated ? dedupeAnchors(parsed.anchors) : [];
    }
    var sorted = list.slice().sort(function (a, b) {
        var ra = a.quality ? a.quality.rank : -1;
        var rb = b.quality ? b.quality.rank : -1;
        return rb - ra;
    });
    var high = sorted.filter(function (a) {
        return a.quality && a.quality.rank >= 3;
    });
    var picked = [];
    if (high.length) {
        var seenQuality = {};
        for (var i = 0; i < high.length; i++) {
            var label = high[i].quality.label;
            if (seenQuality[label]) continue;
            seenQuality[label] = true;
            picked.push(high[i]);
            if (picked.length >= 2) break;
        }
    } else if (sorted.length) {
        var bestRank = sorted[0].quality ? sorted[0].quality.rank : -1;
        for (var j = 0; j < sorted.length && picked.length < 2; j++) {
            var rank = sorted[j].quality ? sorted[j].quality.rank : -1;
            if (rank !== bestRank) break;
            picked.push(sorted[j]);
        }
    }
    if (picked.length < 2) {
        for (var k = 0; k < sorted.length && picked.length < 2; k++) {
            if (picked.indexOf(sorted[k]) < 0) picked.push(sorted[k]);
        }
    }
    return picked;
}

function pickMovieTargets(anchors) {
    var parsed = parseContent(anchors);
    var sorted = dedupeAnchors(parsed.anchors).sort(function (a, b) {
        var ra = a.quality ? a.quality.rank : -1;
        var rb = b.quality ? b.quality.rank : -1;
        return rb - ra;
    });
    var high = sorted.filter(function (a) {
        return a.quality && a.quality.rank >= 3;
    });
    var picked = [];
    if (high.length) {
        var seenQuality = {};
        for (var i = 0; i < high.length; i++) {
            var label = high[i].quality.label;
            if (seenQuality[label]) continue;
            seenQuality[label] = true;
            picked.push(high[i]);
            if (picked.length >= 2) break;
        }
    } else if (sorted.length) {
        var bestRank = sorted[0].quality ? sorted[0].quality.rank : -1;
        for (var j = 0; j < sorted.length && picked.length < 2; j++) {
            var rank = sorted[j].quality ? sorted[j].quality.rank : -1;
            if (rank !== bestRank) break;
            picked.push(sorted[j]);
        }
    }
    if (picked.length < 2) {
        for (var k = 0; k < sorted.length && picked.length < 2; k++) {
            if (picked.indexOf(sorted[k]) < 0) picked.push(sorted[k]);
        }
    }
    return picked;
}

// ---------------------------------------------------------------------------
// Mirror resolution
// ---------------------------------------------------------------------------

function extractLinks(html) {
    var out = [];
    var re = /href=["']([^"']+)["']/gi;
    var m;
    while ((m = re.exec(String(html || "")))) {
        var url = decodeEntities(m[1]).trim();
        if (/^https?:\/\//i.test(url)) out.push(url);
    }
    return out;
}

function directPixeldrain(url) {
    var m = /^(https?:\/\/(?:[^\/]*\.)?pixeldrain\.(?:com|dev))\/u\/([A-Za-z0-9_-]+)/i.exec(url);
    return m ? m[1] + "/api/file/" + m[2] : "";
}

function directFromHubHtml(html) {
    var text = decodeEntities(html).replace(/\\\//g, "/").replace(/\\u0026/g, "&");
    var m = text.match(/https?:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^"'\s<>\\]+/i);
    if (m) return m[0].replace(/[),;]+$/, "");
    m = text.match(/https?:\/\/[^"'\s<>\\]*\.r2\.dev\/[^"'\s<>\\]+/i);
    if (m) return m[0].replace(/[),;]+$/, "");
    m = text.match(/https?:\/\/(?:[^\/"'\s<>\\]*\.)?pixeldrain\.(?:com|dev)\/u\/[A-Za-z0-9_-]+/i);
    if (m) return directPixeldrain(m[0]);
    return "";
}

async function resolveHubcloud(url) {
    var html = await getText(url, { "User-Agent": UA, Referer: "https://hubcloud.mov/" }, "HubCloud");
    var found = directFromHubHtml(html);
    if (found) return found;
    var links = extractLinks(html);
    for (var i = 0; i < links.length; i++) {
        var href = links[i];
        if (/hubcloud\.php|gamerxyt/i.test(href)) {
            var page = await getText(href, { "User-Agent": UA, Referer: url }, "HubCloud file");
            found = directFromHubHtml(page);
            if (found) return found;
        } else if (/pixeldrain\.(?:com|dev)\/u\//i.test(href)) {
            return directPixeldrain(href);
        }
    }
    return "";
}

async function resolveGdflix(url) {
    var m = /\/file\/([A-Za-z0-9]+)/.exec(url);
    if (!m) return "";
    var host = (url.match(/^https?:\/\/([^\/]+)/i) || [])[1];
    if (!host) return "";
    var body = "action=instant&key=" + GD_KEY + "&action_token=";
    var text = await postForm(
        "https://" + host + "/mfile/" + m[1],
        body,
        {
            "User-Agent": UA,
            Referer: "https://" + host + "/file/" + m[1],
            "x-token": host,
            "Content-Type": "application/x-www-form-urlencoded"
        },
        "GDFlix"
    );
    var json;
    try {
        json = JSON.parse(text);
    } catch (e) {
        return "";
    }
    var out = json && json.url ? decodeEntities(String(json.url)) : "";
    return /^https?:\/\//i.test(out) ? out : "";
}

function mirrorPriority(url) {
    if (/hubcloud\.[a-z]+\/(?:drive|file)\//i.test(url)) return 1;
    if (/pixeldrain\.(?:com|dev)\/u\//i.test(url)) return 2;
    if (/gdflix\.[a-z]+\/file\//i.test(url)) return 3;
    if (/direct-cloud\.[a-z]+\/d\//i.test(url)) return 4;
    return 0;
}

async function resolveTargetUrl(url) {
    var mirrors = [];
    if (isDirectMirrorUrl(url)) {
        mirrors.push(url);
    } else {
        // linkszilla / direct-cloud view pages list the actual file hosts.
        var page = await getText(url, { "User-Agent": UA, Referer: SSR_BASE + "/" }, "links page");
        var links = extractLinks(page);
        for (var i = 0; i < links.length; i++) {
            if (mirrorPriority(links[i]) > 0) mirrors.push(links[i]);
        }
    }
    mirrors.sort(function (a, b) {
        return mirrorPriority(a) - mirrorPriority(b);
    });
    var seen = {};
    for (var j = 0; j < mirrors.length; j++) {
        var mirror = mirrors[j];
        if (seen[mirror]) continue;
        seen[mirror] = true;
        try {
            var resolved = "";
            if (/hubcloud\.[a-z]+\//i.test(mirror)) resolved = await resolveHubcloud(mirror);
            else if (/pixeldrain\.(?:com|dev)\/u\//i.test(mirror)) resolved = directPixeldrain(mirror);
            else if (/gdflix\.[a-z]+\/file\//i.test(mirror)) resolved = await resolveGdflix(mirror);
            if (resolved) return resolved;
        } catch (e) {
            console.error("[ssrmovies] mirror failed: " + (e && e.message));
        }
    }
    throw new Error("no playable mirror in " + url);
}

function buildStream(target, resolvedUrl, titleLabel) {
    var q = target.quality ? target.quality.label : "Auto";
    var size = target.size ? " • " + target.size : "";
    var suffix = titleLabel ? " • " + titleLabel : "";
    return {
        name: "SSR Movies • " + q + size + suffix,
        title: (titleLabel ? titleLabel + " • " : "") + q + size,
        url: resolvedUrl,
        quality: q,
        size: target.size || undefined,
        language: "Hindi",
        type: "mp4",
        provider: "ssrmovies",
        headers: { "User-Agent": UA },
        behaviorHints: { notWebReady: false }
    };
}

async function resolveTargets(targets, titleLabel, maxStreams, allowedQualities) {
    var out = [];
    var seenQuality = {};
    var seenUrl = {};
    for (var i = 0; i < targets.length && out.length < maxStreams; i++) {
        var target = targets[i];
        var q = target.quality ? target.quality.label : "Auto";
        if (allowedQualities && allowedQualities.indexOf(q) < 0) continue;
        if (seenQuality[q]) continue;
        try {
            var resolved = await resolveTargetUrl(target.url);
            if (!resolved || seenUrl[resolved]) continue;
            seenUrl[resolved] = true;
            seenQuality[q] = true;
            out.push(buildStream(target, resolved, titleLabel));
        } catch (e) {
            console.error("[ssrmovies] target failed: " + (e && e.message));
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function episodeLabel(season, episode) {
    return "S" + pad2(season) + "E" + pad2(episode);
}

async function getStreams(tmdbId, mediaType, season, episode) {
    var results = [];
    try {
        var type = String(mediaType || "").toLowerCase();
        var wantedSeason = toInt(season, 1);
        var wantedEpisode = toInt(episode, 1);
        var isMovie =
            type === "movie" ||
            (type === "anime" && !(isPositiveInt(season) || isPositiveInt(episode)));
        var meta = await getMetadata(tmdbId, isMovie, wantedSeason, wantedEpisode);
        if (!meta || !meta.titles.length) {
            console.log("[ssrmovies] no metadata for " + mediaType + " " + tmdbId);
            return results;
        }

        if (isMovie) {
            var movies = await findMovieCandidates(meta);
            if (!movies.length) {
                console.log("[ssrmovies] no post for movie " + meta.titles[0]);
                return results;
            }
            var topMovies = movies.slice(0, 2);
            var moviePosts = await ssrPosts(topMovies.map(function (c) {
                return c.id;
            }));
            var movieById = {};
            for (var mp = 0; mp < moviePosts.length; mp++) movieById[toInt(moviePosts[mp].id, 0)] = moviePosts[mp];
            for (var mi = 0; mi < topMovies.length; mi++) {
                var mPost = movieById[topMovies[mi].id];
                if (!mPost || !mPost.content) continue;
                var targets = pickMovieTargets(mPost.content.rendered || mPost.content);
                if (!targets.length) continue;
                var label =
                    (meta.showTitle || meta.titles[0]) + (meta.year ? " (" + meta.year + ")" : "");
                var streams = await resolveTargets(targets, label, 2, null);
                if (streams.length) return streams;
            }
            return results;
        }

        var shows = await findShowCandidates(meta, wantedSeason, wantedEpisode);
        if (!shows.length) {
            console.log(
                "[ssrmovies] no post for " + meta.titles[0] + " " + episodeLabel(wantedSeason, wantedEpisode)
            );
            return results;
        }
        var topShows = shows.slice(0, MAX_CONTENT_POSTS);
        var showPosts = await ssrPosts(topShows.map(function (c) {
            return c.id;
        }));
        var showById = {};
        for (var sp = 0; sp < showPosts.length; sp++) showById[toInt(showPosts[sp].id, 0)] = showPosts[sp];
        var showLabel = (meta.showTitle || meta.titles[0]) + " " + episodeLabel(wantedSeason, wantedEpisode);
        for (var si = 0; si < topShows.length; si++) {
            var candidate = topShows[si];
            var sPost = showById[candidate.id];
            if (!sPost || !sPost.content) continue;
            var sTargets = pickTargets(
                sPost.content.rendered || sPost.content,
                wantedEpisode,
                meta.airDate,
                candidate
            );
            if (!sTargets.length) continue;
            var sStreams = await resolveTargets(sTargets, showLabel, 2, null);
            if (sStreams.length) return sStreams;
        }
    } catch (e) {
        console.error("[ssrmovies] getStreams error: " + ((e && e.message) || e));
    }
    return results;
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = { getStreams: getStreams };
}
