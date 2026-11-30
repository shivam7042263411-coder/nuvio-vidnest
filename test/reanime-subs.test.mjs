import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const { getSubtitles, parseId, parseSubtitleTracks, languageCode, MANIFEST } = await import(
  "../reanime-subs/core.js"
);
const { createServer } = await import("../reanime-subs/index.js");

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function html(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

function mockFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, options: options });
    const route = routes.find((entry) => target.includes(entry.match));
    if (!route) throw new Error("unexpected request: " + target);
    return typeof route.response === "function" ? route.response(target, options) : route.response;
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    }
  };
}

const embed = (tracks) =>
  html(
    '<script>data:[null,null,{type:"data",data:{subtitles:[' +
      tracks
        .map(
          (track) =>
            '{url:"' + track.url + '",language:"' + track.language + '",format:"' + track.format + '",default:' +
            (track.isDefault ? "true" : "false") + "}"
        )
        .join(",") +
      "]}}]</script>"
  );

const ASS_TRACKS = [
  { url: "https://fetch2.subtites4you.com/subtitles/abc/abc_eng_3.ass", language: "English (Signs & Songs)", format: "ass", isDefault: false },
  { url: "https://fetch2.subtites4you.com/subtitles/abc/abc_eng_4.ass", language: "English (Dialogue)", format: "ass", isDefault: true },
  { url: "https://fetch2.subtites4you.com/subtitles/abc/abc_eng_5.ass", language: "English Forced [MTBB]", format: "ass", isDefault: false },
  { url: "https://fetch2.subtites4you.com/subtitles/abc/abc_por_6.ass", language: "Portuguese (Portuguese (BR))", format: "ass", isDefault: false },
  { url: "https://fetch2.subtites4you.com/subtitles/abc/abc.srt", language: "English (Dubtitle(AI))", format: "srt", isDefault: false }
];

test("parses every id shape Nuvio sends", () => {
  assert.deepEqual(parseId("kitsu:11:45"), { source: "kitsu", value: "11", season: 0, episode: 45 });
  assert.deepEqual(parseId("mal:21:1161"), { source: "mal", value: "21", season: 0, episode: 1161 });
  assert.deepEqual(parseId("anilist:176496:1"), { source: "anilist", value: "176496", season: 0, episode: 1 });
  assert.deepEqual(parseId("tmdb:127532:2:1"), { source: "tmdb", value: "127532", season: 2, episode: 1 });
  assert.deepEqual(parseId("tvdb:389597:2:1"), { source: "tvdb", value: "389597", season: 2, episode: 1 });
  assert.deepEqual(parseId("tt21209876:2:1"), { source: "imdb", value: "tt21209876", season: 2, episode: 1 });
  assert.equal(parseId("not-an-id"), null);
});

test("reads the embed's plain-text subtitle tracks", () => {
  const tracks = parseSubtitleTracks(
    '<script>{url:"https://x/a.ass",language:"English (Dialogue)",format:"ass",default:true}</script>'
  );
  assert.deepEqual(tracks, [
    { url: "https://x/a.ass", language: "English (Dialogue)", format: "ass", isDefault: true }
  ]);
});

test("maps a label to a language code and defaults to English", () => {
  assert.equal(languageCode("English (Full Subtitles)"), "en");
  assert.equal(languageCode("Japanese"), "ja");
  assert.equal(languageCode(""), "en");
});

test("falls back to a signs-only English track when it is all Reanime has", async () => {
  const only = [
    { url: "https://fetch2.subtites4you.com/subtitles/z/z_eng_1.ass", language: "English (Signs & Songs)", format: "ass", isDefault: false }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/z?v=1" }] })
    },
    { match: "flixcloud.cc/e/z", response: () => embed(only) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "mal:5:1");
    assert.equal(subtitles.length, 1);
    assert.equal(subtitles[0].label, "English (Signs & Songs)");
  } finally {
    mock.restore();
  }
});

test("resolves a kitsu episode and returns only the English full-dialogue track", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 176496, mal_id: 58567 } }) },
    {
      match: "reanime.cz/api/flix/176496/1",
      response: () =>
        json({
          success: true,
          servers: [
            { dataLink: "https://flixcloud.cc/e/sra3yrvo3y8p?v=1" },
            { dataLink: "https://flixcloud.cc/e/sra3yrvo3y8p?v=2" }
          ]
        })
    },
    { match: "flixcloud.cc/e/sra3yrvo3y8p?v=1", response: () => embed(ASS_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "kitsu:48671:1");
    assert.equal(subtitles.length, 1);
    assert.equal(subtitles[0].url, ASS_TRACKS[1].url);
    assert.equal(subtitles[0].lang, "en");
    assert.equal(subtitles[0].label, "English (Dialogue)");
    assert.ok(/\.ass$/.test(subtitles[0].url));

    const flix = mock.calls.find((call) => call.url.includes("/api/flix/"));
    assert.ok(flix.url.includes("/api/flix/176496/1?mal=58567"));
    const ani = mock.calls.find((call) => call.url.includes("api.ani.zip"));
    assert.ok(ani.url.includes("kitsu_id=48671"));
    // v=1 and v=2 share one aid, so the embed is fetched once.
    assert.equal(mock.calls.filter((call) => call.url.includes("flixcloud.cc/e/")).length, 1);
  } finally {
    mock.restore();
  }
});

test("uses an AniList id directly, without a mapping hop", async () => {
  const mock = mockFetch([
    {
      match: "reanime.cz/api/flix/21/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/abc?v=1" }] })
    },
    { match: "flixcloud.cc/e/abc", response: () => embed(ASS_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("anime", "anilist:21:1");
    assert.equal(subtitles.length, 1);
    assert.ok(!mock.calls.some((call) => call.url.includes("api.ani.zip")));
  } finally {
    mock.restore();
  }
});

test("walks the AniList sequel chain for a TMDB season above 1", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 151807, mal_id: 52299 } }) },
    {
      match: "graphql.anilist.co",
      response: () =>
        json({
          data: {
            Media: {
              relations: {
                edges: [{ relationType: "SEQUEL", node: { id: 176496, type: "ANIME", format: "TV" } }]
              }
            }
          }
        })
    },
    {
      match: "reanime.cz/api/flix/176496/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/xyz?v=1" }] })
    },
    { match: "flixcloud.cc/e/xyz", response: () => embed(ASS_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "tmdb:127532:2:1");
    assert.equal(subtitles.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/api/flix/176496/1?mal=52299")));
  } finally {
    mock.restore();
  }
});

test("returns nothing when Reanime has no servers for the episode", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 21, mal_id: 21 } }) },
    { match: "reanime.cz/api/flix/21/9999", response: () => json({ success: true, servers: [] }) }
  ]);

  try {
    assert.deepEqual(await getSubtitles("series", "mal:21:9999"), []);
    assert.ok(!mock.calls.some((call) => call.url.includes("flixcloud.cc/e/")));
  } finally {
    mock.restore();
  }
});

test("serves the manifest and the subtitle route", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 176496, mal_id: 58567 } }) },
    {
      match: "reanime.cz/api/flix/176496/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/xyz?v=1" }] })
    },
    { match: "flixcloud.cc/e/xyz", response: () => embed(ASS_TRACKS) }
  ]);
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const get = (path) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve({ status: response.statusCode, body }));
        })
        .on("error", reject);
    });

  try {
    const manifest = await get("/manifest.json");
    assert.equal(manifest.status, 200);
    assert.equal(JSON.parse(manifest.body).id, MANIFEST.id);

    const response = await get("/subtitles/series/kitsu%3A48671%3A1.json");
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).subtitles.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    mock.restore();
  }
});