import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { getStreams } = require("../providers/vidly.js");

const SEAL_KEY = "vY7#qL2!mZ9@wK4$";

// Vidly seals the stream list with a base64url payload and a small XOR stream
// cipher. XOR is symmetric, so this is the same transform the provider undoes.
function seal(value) {
  const nonce = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const data = Uint8Array.from(Buffer.from(JSON.stringify(value), "utf8"));
  const schedule = [];
  for (let k = 0; k < 4; k++) {
    let h = (0x811c9dc5 ^ Math.imul(0x9e3779b9, k)) >>> 0;
    for (let i = 0; i < SEAL_KEY.length; i++) h = Math.imul(h ^ SEAL_KEY.charCodeAt(i), 0x1000193) >>> 0;
    for (let i = 0; i < nonce.length; i++) h = Math.imul(h ^ nonce[i], 0x1000193) >>> 0;
    schedule.push(h >>> 0);
  }
  let [n, p, l, a] = schedule;
  let r = 0;
  for (let i = 0; i < data.length; i++) {
    if ((i & 3) === 0) {
      l >>>= 0;
      a >>>= 0;
      let sum = (n + p) | 0;
      n = p ^ (p >>> 9);
      p = (l + (l << 3)) | 0;
      l = (((l << 21) | (l >>> 11)) + (sum = (sum + (a = (a + 1) | 0)) | 0)) | 0;
      r = sum >>> 0;
    }
    data[i] ^= (r >>> ((i & 3) * 8)) & 255;
  }
  const all = Buffer.concat([Buffer.from(nonce), Buffer.from(data)]);
  return "v1." + all.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const html = (body) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const master = (height) =>
  new Response(
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2094419,RESOLUTION=1920x" + height + "\nindex.m3u8\n",
    { status: 200 }
  );

const masterWithAudio = (height, languages) => {
  const media = languages
    .map(
      (language, index) =>
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="' +
        language +
        '",LANGUAGE="' +
        language +
        '",DEFAULT=' +
        (index === 0 ? "YES" : "NO") +
        ',AUTOSELECT=YES,URI="audio_' +
        language +
        '.m3u8"'
    )
    .join("\n");
  return new Response(
    "#EXTM3U\n" +
      media +
      "\n#EXT-X-STREAM-INF:BANDWIDTH=2094419,RESOLUTION=1920x" +
      height +
      ',AUDIO="audio"\nindex.m3u8\n',
    { status: 200 }
  );
};

const MOVIE_URL = "https://img.rousav.tech/media/84ba08366bab854da1bf/index.m3u8";
const ANIME_URL = "https://hikari.streamrip.fun/p/XFibzUCgdfTnMdyY6EfstIf0mglCzOplRbki54hmNd0fYb26ph6InGt-utMS_UjHSNUP7bmrRQC2DPMaO8axsmDuX1uRznC_3uB-ruetwrrld5tgOq1TBq9MIcWS6FqxPn5zEeb1xQ5PzNR4WU1c5mM818wUnLKG5ehKlCglFfAa25UzxuioVS3HjwSIQyj0wLcxDUoTso524coZgEKpRl0Yq3mvu_ooyFM6KjQvwUViN7SC9DxfkTuhG_Sy_KjXRQCCqknZudxiN8JnhkscNDy3TesY0msB8VQKu8WOfPx6hb1SYLBQ9ZMSqx7aAYSweWvA4kSA8noBs80iUWHXIEG3Lw7T73WfONqzkvjj7wXhvbI3kuhZ8e8h4qRb-lTpbupowTcmA8mTcs5jR6sBXYdWYCY27qxY8OL3JFlA1QkB0bQdCEwOKMNcPG3dzf7trZusrWbbNZ8SLk0f-yYYngUgLwkXPNKY99QJmv4-VisAe_-XUDdnq_DQJmau7yv_xhpVq1V-TSzwvhr9DXkp18-hdWX0suNz-xN8ounac5-Ec6-WhzyUCSgh0a_8ThrenFz4qA65nXPtJkP_IlFmCrPaBw";

function payload(streams) {
  return { provider: { id: "singularity", label: "Edge" }, servers: [], streams };
}

function page(value) {
  return html('<html><script>self.__next_f.push([1,"{\\"sealed\\":\\"' + seal(value) + '\\"}"])</script></html>');
}

function mockFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, headers: options.headers || {} });
    const route = routes.find((entry) => target.includes(entry.match));
    if (!route) throw new Error("unexpected request: " + target);
    return typeof route.response === "function" ? route.response(target) : route.response;
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    }
  };
}

test("exposes getStreams", () => {
  assert.equal(typeof getStreams, "function");
});

test("returns the movie HLS stream with Vidly's referer", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p", subtitles: [] }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(550, "movie");
    assert.equal(streams.length, 1);
    const [stream] = streams;
    // The muxed master lists one variant, so the provider hands that variant
    // over: its row quality is then exactly what plays.
    assert.equal(stream.url, "https://img.rousav.tech/media/84ba08366bab854da1bf/index.m3u8");
    assert.equal(stream.quality, "1080p");
    assert.equal(stream.type, "hls");
    assert.equal(stream.provider, "Vidly");
    assert.equal(stream.language, "English / Hindi");
    assert.equal(stream.headers.Referer, "https://vidly.pro/");
    assert.equal(stream.headers["User-Agent"].includes("Mozilla/5.0"), true);
    const pageCall = mock.calls.find((call) => call.url.includes("/movie/550"));
    assert.equal(pageCall.headers["User-Agent"].includes("Mozilla/5.0"), true);
  } finally {
    mock.restore();
  }
});

test("lists only the English and Hindi audio the master carries", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => masterWithAudio(1080, ["eng", "spa", "hin", "tam"]) }
  ]);

  try {
    const [stream] = await getStreams(550, "movie");
    assert.equal(stream.language, "English / Hindi");
  } finally {
    mock.restore();
  }
});

test("a Hindi-only master is listed as Hindi, not English", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => masterWithAudio(1080, ["hin"]) }
  ]);

  try {
    const [stream] = await getStreams(550, "movie");
    assert.equal(stream.language, "Hindi");
  } finally {
    mock.restore();
  }
});

test("labels the stream from the master playlist", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "HD" }])) },
    { match: "img.rousav.tech", response: () => master(2160) }
  ]);

  try {
    const [stream] = await getStreams(550, "movie");
    assert.equal(stream.quality, "4K");
  } finally {
    mock.restore();
  }
});

// Vidly's muxed masters list the lowest variant first, and a player that keeps
// the first variant plays 480p under a row that says 1080p. Serve the top
// variant playlist so the row's quality is the played quality.
test("serves the top variant when a muxed master lists 480p first", async () => {
  const muxed =
    "#EXTM3U\n" +
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480\n480/index.m3u8\n" +
    "#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\n1080/index.m3u8\n";
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => new Response(muxed, { status: 200 }) }
  ]);

  try {
    const [stream] = await getStreams(550, "movie");
    assert.equal(stream.quality, "1080p");
    assert.equal(stream.url, "https://img.rousav.tech/media/84ba08366bab854da1bf/1080/index.m3u8");
  } finally {
    mock.restore();
  }
});

test("builds the TV path with season and episode", async () => {
  const mock = mockFetch([
    { match: "/tv/1396/2/5", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(1396, "tv", 2, 5);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/tv/1396/2/5")));
  } finally {
    mock.restore();
  }
});

test("treats series and show ids as TV", async () => {
  for (const mediaType of ["series", "show"]) {
    const mock = mockFetch([
      { match: "/tv/1396/1/1", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
      { match: "img.rousav.tech", response: () => master(1080) }
    ]);

    try {
      const streams = await getStreams(1396, mediaType, 1, 1);
      assert.equal(streams.length, 1, mediaType);
      assert.ok(mock.calls.some((call) => call.url.includes("/tv/1396/1/1")), mediaType);
      assert.ok(!mock.calls.some((call) => call.url.includes("/movie/")), mediaType);
    } finally {
      mock.restore();
    }
  }
});

test("resolves an imdb id through TMDB find", async () => {
  const mock = mockFetch([
    { match: "external_source=imdb_id", response: () => json({ tv_results: [], movie_results: [{ id: 550 }] }) },
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams("tt0137523", "movie");
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("external_source=imdb_id")));
  } finally {
    mock.restore();
  }
});

test("keys a kitsu episode through ARM to the anime route", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ anilist: 20, myanimelist: 20, themoviedb: 46260 }) },
    // Naruto is Japanese, so the TMDB language lookup keeps it Japanese.
    { match: "/3/tv/46260", response: () => json({ original_language: "ja" }) },
    {
      match: "/anime/20/100/sub",
      response: () =>
        page(
          payload([
            {
              url: ANIME_URL,
              type: "hls",
              quality: "HD",
              subtitles: [
                { url: "https://hikari.streamrip.fun/v/english", lang: "english", label: "English" },
                { url: "https://hikari.streamrip.fun/v/hindi", lang: "hindi", label: "Hindi" },
                { url: "https://hikari.streamrip.fun/v/ptbr", lang: "pt-BR", label: "Portuguese (Brazil)" }
              ]
            }
          ])
        )
    },
    { match: "hikari.streamrip.fun", response: () => master(800) }
  ]);

  try {
    const streams = await getStreams("kitsu:11:100", "anime", null, 100);
    assert.equal(streams.length, 1);
    const [stream] = streams;
    assert.equal(stream.url, "https://hikari.streamrip.fun/p/index.m3u8");
    assert.equal(stream.quality, "1080p");
    assert.equal(stream.language, "Japanese");
    assert.deepEqual(stream.subtitles.map((s) => s.language), ["en", "hi"]);
    assert.ok(stream.subtitles.every((s) => s.url.includes("/v/english") || s.url.includes("/v/hindi")));
    assert.equal(stream.subtitles[0].headers.Referer, "https://vidly.pro/");
    assert.ok(mock.calls.some((call) => call.url.includes("source=kitsu") && call.url.includes("id=11")));
    assert.ok(mock.calls.some((call) => call.url.includes("/3/tv/46260")));
    assert.ok(!mock.calls.some((call) => call.url.includes("vidly.pro/tv/")));
  } finally {
    mock.restore();
  }
});

test("maps a TMDB anime season/episode onto the absolute episode", async () => {
  const mock = mockFetch([
    {
      match: "api.ani.zip/mappings",
      response: () => json({ mappings: { anilist_id: 20, mal_id: 20 } })
    },
    {
      match: "api.themoviedb.org/3/tv/46260",
      response: () => json({ seasons: [{ season_number: 1, episode_count: 24 }, { season_number: 2, episode_count: 24 }] })
    },
    { match: "/anime/20/25/sub", response: () => page(payload([{ url: ANIME_URL, type: "hls" }])) },
    { match: "hikari.streamrip.fun", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(46260, "anime", 2, 1);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/20/25/sub")));
  } finally {
    mock.restore();
  }
});

test("uses the absolute episode when Nuvio passes season=null", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip/mappings", response: () => json({ mappings: { anilist_id: 20, mal_id: 20 } }) },
    { match: "/anime/20/100/sub", response: () => page(payload([{ url: ANIME_URL, type: "hls" }])) },
    { match: "hikari.streamrip.fun", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(46260, "anime", null, 100);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/20/100/sub")));
  } finally {
    mock.restore();
  }
});

test("uses the MAL route when ARM has no AniList id", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({}) },
    { match: "/anime/mal/20/1/sub", response: () => page(payload([{ url: ANIME_URL, type: "hls" }])) },
    { match: "hikari.streamrip.fun", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams("mal:20:1", "anime", null, 1);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/mal/20/1/sub")));
  } finally {
    mock.restore();
  }
});

test("an anime film uses the movie route", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(550, "anime");
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/movie/550")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/anime/")));
  } finally {
    mock.restore();
  }
});

test("falls back to the TMDB show route when the anime mapping is missing", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ themoviedb: 46260 }) },
    { match: "api.ani.zip/mappings", response: () => json({ mappings: {} }) },
    { match: "/tv/46260/1/1", response: () => page(payload([{ url: MOVIE_URL, type: "hls" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams("kitsu:11:1", "anime", null, 1);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/tv/46260/1/1")));
  } finally {
    mock.restore();
  }
});

test("falls back to the TMDB show route when the anime page fails", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ anilist: 20, myanimelist: 20, themoviedb: 46260 }) },
    { match: "/anime/20/100/sub", response: () => new Response("nope", { status: 404 }) },
    { match: "/tv/46260/1/100", response: () => page(payload([{ url: MOVIE_URL, type: "hls" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams("kitsu:11:100", "anime", null, 100);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/tv/46260/1/100")));
  } finally {
    mock.restore();
  }
});

test("returns nothing when the page has no sealed payload", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => html("<html><body>no sources</body></html>") }
  ]);

  try {
    assert.deepEqual(await getStreams(550, "movie"), []);
  } finally {
    mock.restore();
  }
});

test("returns nothing for an invalid id", async () => {
  const mock = mockFetch([]);
  try {
    assert.deepEqual(await getStreams("abc", "movie"), []);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

// The TV sandbox has no timers and no TextEncoder/TextDecoder; the sealed
// payload is decoded in-process with atob and a byte-by-byte UTF-8 decoder.
test("works in the Nuvio sandbox, which has no timers or TextDecoder", async () => {
  const routes = [
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => master(1080) }
  ];
  const saved = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder
  };
  const mock = mockFetch(routes);
  delete globalThis.setTimeout;
  delete globalThis.setInterval;
  delete globalThis.TextEncoder;
  delete globalThis.TextDecoder;

  try {
    const streams = await getStreams(550, "movie");
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://img.rousav.tech/media/84ba08366bab854da1bf/index.m3u8");
  } finally {
    globalThis.setTimeout = saved.setTimeout;
    globalThis.setInterval = saved.setInterval;
    globalThis.TextEncoder = saved.TextEncoder;
    globalThis.TextDecoder = saved.TextDecoder;
    mock.restore();
  }
});

test("works without the player resolving a master playlist", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => new Response("down", { status: 503 }) }
  ]);

  try {
    const [stream] = await getStreams(550, "movie");
    assert.equal(stream.quality, "1080p");
  } finally {
    mock.restore();
  }
});

// Vidly lists 480p/720p rows for some titles; only 1080p and 4K are wanted.
test("hides a stream whose only quality is below 1080p", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "720p" }])) },
    { match: "img.rousav.tech", response: () => new Response("down", { status: 503 }) }
  ]);

  try {
    assert.deepEqual(await getStreams(550, "movie"), []);
  } finally {
    mock.restore();
  }
});

// A CDN block page is not HLS; handing it to the player leaves it stuck on
// "starting stream".
test("hides a source whose master is an HTML page", async () => {
  const mock = mockFetch([
    { match: "/movie/550", response: () => page(payload([{ url: MOVIE_URL, type: "hls", quality: "1080p" }])) },
    { match: "img.rousav.tech", response: () => new Response("<html>blocked</html>", { status: 200 }) }
  ]);

  try {
    assert.deepEqual(await getStreams(550, "movie"), []);
  } finally {
    mock.restore();
  }
});

// TMDB keeps a special in the parent show's season 0, but AniList gives the
// special its own entry. The provider must resolve that entry; the parent's
// anime id would play episode 1 of the main show instead.
test("maps a TMDB season-0 special to its own AniList entry", async () => {
  const mock = mockFetch([
    { match: "themoviedb_id=209077", response: () => json({ mappings: { anilist_id: 154116 } }) },
    // Undead Unluck is Japanese, so the TMDB language lookup keeps it Japanese.
    { match: "/3/tv/209077", response: () => json({ original_language: "ja" }) },
    {
      match: "graphql.anilist.co",
      response: () =>
        json({
          data: {
            Media: {
              relations: {
                edges: [
                  {
                    relationType: "SEQUEL",
                    node: { id: 179930, format: "SPECIAL", episodes: 1, startDate: { year: 2025, month: 12, day: 26 } }
                  }
                ]
              }
            }
          }
        })
    },
    { match: "/anime/179930/1/sub", response: () => page(payload([{ url: ANIME_URL, type: "hls", quality: "1080p" }])) },
    { match: "hikari.streamrip.fun", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(209077, "anime", 0, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].language, "Japanese");
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/179930/1/sub")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/anime/154116/")));
    assert.ok(mock.calls.some((call) => call.url.includes("/3/tv/209077")));
    assert.ok(!mock.calls.some((call) => call.url.includes("vidly.pro/tv/209077")));
  } finally {
    mock.restore();
  }
});

test("a season-0 special with no anime entry returns nothing, not episode 1", async () => {
  const mock = mockFetch([{ match: "themoviedb_id=209077", response: () => json({ mappings: {} }) }]);

  try {
    assert.deepEqual(await getStreams(209077, "tv", 0, 1), []);
    assert.ok(!mock.calls.some((call) => call.url.includes("/tv/209077")));
  } finally {
    mock.restore();
  }
});

test("pairs a season-0 special among several by air date", async () => {
  const mock = mockFetch([
    { match: "themoviedb_id=209077", response: () => json({ mappings: { anilist_id: 154116 } }) },
    {
      match: "graphql.anilist.co",
      response: () =>
        json({
          data: {
            Media: {
              relations: {
                edges: [
                  { node: { id: 1111, format: "OVA", episodes: 2, startDate: { year: 2024, month: 1, day: 1 } } },
                  { node: { id: 179930, format: "SPECIAL", episodes: 1, startDate: { year: 2025, month: 12, day: 26 } } }
                ]
              }
            }
          }
        })
    },
    { match: "/season/0/episode/1", response: () => json({ air_date: "2025-12-26" }) },
    { match: "/anime/179930/1/sub", response: () => page(payload([{ url: ANIME_URL, type: "hls", quality: "1080p" }])) },
    { match: "hikari.streamrip.fun", response: () => master(1080) }
  ]);

  try {
    const streams = await getStreams(209077, "anime", 0, 1);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/179930/1/sub")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/anime/1111/")));
  } finally {
    mock.restore();
  }
});

// Lord of the Mysteries is a Chinese anime (donghua): TMDB original_language
// is "zh", so Vidly must offer its English dub instead of forcing Japanese,
// while still serving English subtitles.
test("offers English dub and English subtitles for a Chinese anime", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ anilist: 88888, myanimelist: 88888, themoviedb: 232230 }) },
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    {
      match: "/anime/88888/1/dub",
      response: () =>
        page(
          payload([
            {
              url: ANIME_URL,
              type: "hls",
              quality: "1080p",
              subtitles: [{ url: "https://hikari.streamrip.fun/v/english", lang: "english", label: "English" }]
            }
          ])
        )
    },
    { match: "hikari.streamrip.fun", response: () => masterWithAudio(1080, ["English", "Chinese"]) }
  ]);

  try {
    const streams = await getStreams("kitsu:99999:1", "anime", null, 1);
    assert.equal(streams.length, 1);
    const [stream] = streams;
    assert.equal(stream.language, "English");
    assert.deepEqual(stream.subtitles.map((s) => s.language), ["en"]);
    assert.ok(mock.calls.some((call) => call.url.includes("/3/tv/232230")));
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/88888/1/dub")));
  } finally {
    mock.restore();
  }
});

// Chinese anime without a dub for the episode must still play its subbed
// original audio rather than returning an empty row.
test("falls back to the sub route when a Chinese anime has no dub", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ anilist: 88888, myanimelist: 88888, themoviedb: 232230 }) },
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    { match: "/anime/88888/1/dub", response: () => html("<html>no payload</html>") },
    {
      match: "/anime/88888/1/sub",
      response: () => page(payload([{ url: ANIME_URL, type: "hls", quality: "1080p", subtitles: [] }]))
    },
    { match: "hikari.streamrip.fun", response: () => masterWithAudio(1080, ["English", "Chinese"]) }
  ]);

  try {
    const streams = await getStreams("kitsu:99999:1", "anime", null, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].language, "English");
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/88888/1/dub")));
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/88888/1/sub")));
  } finally {
    mock.restore();
  }
});

// Catalogues that carry a donghua as a plain TV show never set the anime media
// type, but it still needs the English dub: Vidly's tv route has no dub and
// carries only some episodes.
test("plays the English dub for a donghua opened as a TV show", async () => {
  const mock = mockFetch([
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    { match: "themoviedb_id=232230", response: () => json({ mappings: { anilist_id: 88888 } }) },
    {
      match: "/anime/88888/2/dub",
      response: () => page(payload([{ url: ANIME_URL, type: "hls", quality: "1080p", subtitles: [] }]))
    },
    { match: "hikari.streamrip.fun", response: () => masterWithAudio(1080, ["English", "Chinese"]) }
  ]);

  try {
    const streams = await getStreams(232230, "tv", 1, 2);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].language, "English");
    assert.ok(mock.calls.some((call) => call.url.includes("/anime/88888/2/dub")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/tv/232230/1/2")));
  } finally {
    mock.restore();
  }
});
