import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";

const { getSubtitles, parseId, parseSubtitleTracks, languageCode, MANIFEST, handleRequest } = await import(
  "../reanime-subs/core.js"
);
const { createServer } = await import("../reanime-subs/index.js");
const { normalizeAss, rescaleAss, mergeAss, isDialogueStyle } = await import("../reanime-subs/normalize.js");
const { embedAssFont, FONT_NAME } = await import("../reanime-subs/font.js");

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

// A special that only ships .srt, like Undead Unluck's Winter-hen.
const SRT_TRACKS = [
  { url: "https://fetch2.subtites4you.com/subtitles/s/s_eng_3.srt", language: "English (Forced)", format: "srt", isDefault: false },
  { url: "https://fetch2.subtites4you.com/subtitles/s/s_eng_4.srt", language: "English (Track 4 (ENG))", format: "srt", isDefault: true },
  { url: "https://fetch2.subtites4you.com/subtitles/s/s_eng_5.srt", language: "English (Dubtitle)", format: "srt", isDefault: false },
  { url: "https://fetch2.subtites4you.com/subtitles/s/s_por_6.srt", language: "Portuguese (Track 6)", format: "srt", isDefault: false }
];

const SRT_SAMPLE = [
  "1",
  "00:00:01,000 --> 00:00:02,500",
  "{\\an8}<i>Hello there</i>",
  "",
  "2",
  "00:00:03,000 --> 00:00:04,000",
  "General Kenobi",
  ""
].join("\n");

test("parses every id shape Nuvio sends", () => {
  assert.deepEqual(parseId("kitsu:11:45"), { source: "kitsu", value: "11", season: 0, episode: 45, seasonGiven: false });
  assert.deepEqual(parseId("mal:21:1161"), { source: "mal", value: "21", season: 0, episode: 1161, seasonGiven: false });
  assert.deepEqual(parseId("anilist:176496:1"), { source: "anilist", value: "176496", season: 0, episode: 1, seasonGiven: false });
  assert.deepEqual(parseId("tmdb:127532:2:1"), { source: "tmdb", value: "127532", season: 2, episode: 1, seasonGiven: true });
  assert.deepEqual(parseId("tvdb:389597:2:1"), { source: "tvdb", value: "389597", season: 2, episode: 1, seasonGiven: true });
  assert.deepEqual(parseId("tt21209876:2:1"), { source: "imdb", value: "tt21209876", season: 2, episode: 1, seasonGiven: true });
  // A TMDB special is season 0, distinct from an id with no season at all.
  assert.equal(parseId("tmdb:127532:0:1").seasonGiven, true);
  assert.equal(parseId("tmdb:127532").seasonGiven, false);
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

test("lists a signs-only English track when it is all Reanime has", async () => {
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
    assert.equal(subtitles[0].label, "Reanime · English (Signs & Songs)");
  } finally {
    mock.restore();
  }
});

test("falls back to the default English .srt when an episode has no .ass", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/srt?v=1" }] })
    },
    { match: "flixcloud.cc/e/srt", response: () => embed(SRT_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "mal:5:1", "https://addon.test");
    assert.equal(subtitles.length, 2);
    assert.equal(subtitles[0].label, "Reanime · English (Track 4 (ENG))");
    assert.ok(subtitles[0].url.endsWith(".ass"));
    const encoded = subtitles[0].url.slice("https://addon.test/sub/".length, -".ass".length);
    assert.equal(decodeURIComponent(encoded), SRT_TRACKS[1].url.replace(/\.srt$/i, ""));
    assert.equal(subtitles[1].label, "Reanime · English (Dubtitle)");
    assert.ok(subtitles[1].url.endsWith(".ass"));
  } finally {
    mock.restore();
  }
});

test("resolves a kitsu episode, merging signs/forced into the full tracks", async () => {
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
    assert.equal(subtitles.length, 2);
    assert.deepEqual(subtitles.map((track) => track.label), [
      "Reanime · English (Dialogue)",
      "Reanime · English (Dubtitle(AI))"
    ]);
    assert.equal(subtitles[0].url, ASS_TRACKS[1].url);
    assert.equal(subtitles[0].lang, "en");
    assert.ok(/\.ass$/.test(subtitles[0].url));
    assert.equal(subtitles[1].label, "Reanime · English (Dubtitle(AI))");
    assert.ok(/\.srt$/.test(subtitles[1].url));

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
    assert.equal(subtitles.length, 2);
    assert.ok(!mock.calls.some((call) => call.url.includes("api.ani.zip")));
  } finally {
    mock.restore();
  }
});

test("walks the Kitsu sequel chain for a TMDB season above 1", async () => {
  const mock = mockFetch([
    {
      match: "api.ani.zip",
      response: (target) =>
        target.includes("kitsu_id=49085")
          ? json({ mappings: { anilist_id: 176496, mal_id: 58567, kitsu_id: 49085 }, episodes: {} })
          : json({ mappings: { anilist_id: 151807, mal_id: 52299, kitsu_id: 46415 }, episodes: {} })
    },
    {
      match: "kitsu.io/api/edge/media-relationships",
      response: () =>
        json({
          included: [{ type: "anime", id: "49085", attributes: { subtype: "TV", canonicalTitle: "Season 2" } }]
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
    assert.equal(subtitles.length, 2);
    assert.ok(mock.calls.some((call) => call.url.includes("/api/flix/176496/1?mal=58567")));
    assert.ok(mock.calls.some((call) => call.url.includes("filter%5Brole%5D=sequel")));
  } finally {
    mock.restore();
  }
});

test("maps a TMDB season through the season table instead of a shared TMDB id", async () => {
  const seasonTable = [
    { anidb_id: 12351, themoviedb_id: { tv: 73223 }, season: { tmdb: 0, tvdb: 0 } },
    { anidb_id: 12665, themoviedb_id: { tv: 73223 }, season: { tmdb: 1, tvdb: 1 } },
    { anidb_id: 19433, themoviedb_id: { tv: 73223 }, season: { tmdb: 2, tvdb: 2 } }
  ];
  const mock = mockFetch([
    { match: "anime-lists-reduced.json", response: () => json(seasonTable) },
    {
      match: "api.ani.zip",
      response: (target) =>
        target.includes("anidb_id=19433")
          ? json({
              mappings: { anilist_id: 195604, mal_id: 61967, kitsu_id: 50024 },
              episodes: {},
              titles: { en: "Black Clover Second Season" }
            })
          : json({ mappings: { anilist_id: 87528, mal_id: 33950, kitsu_id: 12625 }, episodes: {} })
    },
    {
      match: "reanime.cz/api/flix/195604/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/bc?v=1" }] })
    },
    { match: "flixcloud.cc/e/bc", response: () => embed(ASS_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "tmdb:73223:2:1", "https://addon.test");
    assert.equal(subtitles.length, 2);
    assert.deepEqual(subtitles.map((track) => track.label), [
      "Reanime · English (Dialogue)",
      "Reanime · English (Dubtitle(AI))"
    ]);
    assert.ok(mock.calls.some((call) => call.url.includes("api.ani.zip/mappings?anidb_id=19433")));
    assert.ok(!mock.calls.some((call) => call.url.includes("themoviedb_id=73223")));
    assert.ok(!mock.calls.some((call) => call.url.includes("media-relationships")));
    assert.ok(mock.calls.some((call) => call.url.includes("reanime.cz/api/flix/195604/1?mal=61967")));
  } finally {
    mock.restore();
  }
});

test("an unresolvable season returns nothing instead of season 1's tracks", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 151807, mal_id: 52299, kitsu_id: 46415 } }) },
    { match: "kitsu.io/api/edge/media-relationships", response: () => json({ included: [] }) }
  ]);

  try {
    assert.deepEqual(await getSubtitles("series", "tmdb:127532:3:1"), []);
    assert.ok(!mock.calls.some((call) => call.url.includes("reanime.cz/api/flix/")));
  } finally {
    mock.restore();
  }
});

test("maps a TMDB special (season 0) to its own AniList entry", async () => {
  const mock = mockFetch([
    {
      match: "api.ani.zip",
      response: (target) => {
        if (target.includes("kitsu_id=49085")) {
          return json({
            mappings: { anilist_id: 179930, mal_id: 59435, kitsu_id: 49085 },
            episodes: { 1: { seasonNumber: 0, episodeNumber: 1, title: { en: "TV Special" } } }
          });
        }
        return json({ mappings: { anilist_id: 154116, mal_id: 52741, kitsu_id: 46415 }, episodes: {} });
      }
    },
    {
      match: "kitsu.io/api/edge/media-relationships",
      response: () =>
        json({
          included: [{ type: "anime", id: "49085", attributes: { subtype: "special", canonicalTitle: "Winter-hen" } }]
        })
    },
    {
      match: "reanime.cz/api/flix/179930/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/special?v=1" }] })
    },
    { match: "flixcloud.cc/e/special", response: () => embed(SRT_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "tmdb:209077:0:1", "https://addon.test");
    assert.equal(subtitles.length, 2);
    assert.equal(subtitles[0].label, "Reanime · English (Track 4 (ENG))");
    assert.ok(subtitles[0].url.endsWith(".ass"));
    assert.equal(subtitles[1].label, "Reanime · English (Dubtitle)");
    assert.ok(subtitles[1].url.endsWith(".ass"));
    assert.ok(mock.calls.some((call) => call.url.includes("/api/flix/179930/1?mal=59435")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/api/flix/154116/")));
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
    assert.equal(JSON.parse(response.body).subtitles.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    mock.restore();
  }
});

const ASS_SAMPLE = [
  "[Script Info]",
  "PlayResX: 1920",
  "PlayResY: 1080",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
  "Style: OP - ENG,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1",
  "Style: ED_Eng,Arial,32,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an5\\pos(960,999)\\fs72\\fnBebas Neue\\c&H00FF00&\\b1}Hello there",
  "Dialogue: 0,0:00:01.00,0:00:02.00,OP - ENG,,0,0,0,,{\\an8\\pos(960,100)}Title",
  "Dialogue: 0,0:00:03.00,0:00:04.00,ED_Eng,,0,0,0,,{\\pos(480,200)}Ending"
].join("\n");

test("normalizes dialogue to a fixed size and bottom position, leaving signs alone", () => {
  const out = normalizeAss(ASS_SAMPLE);

  const defaultStyle = out.split("\n").find((line) => line.startsWith("Style: Default,"));
  // Gandhi Sans, 80px, white on a 4px black outline, bold, bottom-anchored.
  assert.equal(
    defaultStyle,
    "Style: Default,Gandhi Sans,80,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,0,2,0,0,60,1"
  );

  const opStyle = out.split("\n").find((line) => line.startsWith("Style: OP - ENG,"));
  assert.match(opStyle, /^Style: OP - ENG,Arial,72,/);
  assert.match(opStyle, /,8,10,10,10,1$/);

  const dialogue = out.split("\n").find((line) => line.includes("Hello there"));
  assert.ok(!dialogue.includes("\\pos"), "dialogue position tag removed");
  assert.ok(!dialogue.includes("\\an"), "dialogue alignment tag removed");
  assert.ok(!dialogue.includes("\\fs"), "dialogue font-size tag removed");
  assert.ok(!dialogue.includes("\\fn"), "dialogue font-family tag removed");
  assert.ok(!dialogue.includes("\\c&H"), "dialogue colour tag removed");
  assert.ok(dialogue.includes("\\b1"), "dialogue emphasis is preserved");

  const sign = out.split("\n").find((line) => line.includes("Title"));
  assert.ok(sign.includes("\\an8\\pos(960,100)"), "sign line keeps its own position");

  const edStyle = out.split("\n").find((line) => line.startsWith("Style: ED_Eng,"));
  assert.match(edStyle, /^Style: ED_Eng,Arial,32,/, "ED_Eng is treated as a sign, not dialogue");
  const edLine = out.split("\n").find((line) => line.includes("Ending"));
  assert.ok(edLine.includes("\\pos(480,200)"), "ED line keeps its own position");
});

test("hand-written style names: glued and misspelled signs stay signs", () => {
  // A real release (Undead Unluck) names its styles like this.
  assert.equal(isDialogueStyle("UU Subs"), true);
  assert.equal(isDialogueStyle("UU Subs Top"), true);
  assert.equal(isDialogueStyle("Default - Alt"), true);
  assert.equal(isDialogueStyle("UUSigns Only 0"), false, "camelCase-joined signs");
  assert.equal(isDialogueStyle("UU Tittle Top"), false, "one typo in the name");
  assert.equal(isDialogueStyle("OP - ENG"), false);
  assert.equal(isDialogueStyle("ED_Eng"), false);

  const file = [
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: UU Subs,Gandhi Sans,75,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,0",
    "Style: UUSigns Only 0,Roboto Medium,50,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,45,0",
    "Style: UU Tittle Top,Gandhi Sans,75,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,135,0",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,UU Subs,,0,0,0,,Hello there",
    "Dialogue: 0,0:00:03.00,0:00:04.00,UUSigns Only 0,,0,0,0,,{\\pos(962,842)}AUGUST 1, 2020",
    "Dialogue: 0,0:00:05.00,0:00:06.00,UU Tittle Top,,0,0,0,,{\\pos(960,150)}Episode 1"
  ].join("\n");

  const out = normalizeAss(file);
  assert.match(out.split("\n").find((l) => l.startsWith("Style: UU Subs,")), /^Style: UU Subs,Gandhi Sans,80,/, "dialogue normalized");
  assert.match(out.split("\n").find((l) => l.startsWith("Style: UUSigns Only 0,")), /^Style: UUSigns Only 0,Roboto Medium,50,/, "glued sign style left alone");
  assert.match(out.split("\n").find((l) => l.startsWith("Style: UU Tittle Top,")), /^Style: UU Tittle Top,Gandhi Sans,75,/, "misspelled sign style left alone");
  assert.ok(out.includes("{\\pos(962,842)}AUGUST 1, 2020"), "sign line keeps its position");
  assert.ok(out.includes("{\\pos(960,150)}Episode 1"), "title card keeps its position");
  assert.ok(!out.split("\n").find((l) => l.includes("Hello there")).includes("\\pos"), "dialogue line still loses its position");
});

test("style fields follow the file's Format order, not fixed columns", () => {
  const reordered = [
    "[V4+ Styles]",
    "Format: Name, Fontsize, Fontname, MarginV, Alignment",
    "Style: Default,70,Bebas,40,5",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi"
  ].join("\n");

  const fields = normalizeAss(reordered).split("\n").find((l) => l.startsWith("Style: ")).split(",");
  assert.deepEqual(fields, ["Style: Default", "80", "Gandhi Sans", "60", "2"]);
});

test("rescales a 640x360 script onto the 1920x1080 canvas so players that ignore PlayRes match", () => {
  const small = [
    "[Script Info]",
    "PlayResX: 640",
    "PlayResY: 360",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Roboto Medium,27,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,1,0,1,2,1,2,10,10,20,0",
    "Style: Signs,Arial,12,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,1,0,8,30,30,18,0",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,20,,{\\an8\\pos(320,180)\\fs12\\fsp2\\bord2\\shad1\\xshad2\\yshad1\\blur2\\t(0,500,\\fs10)}Hi",
    "Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\pos(418,120}malformed",
    "Dialogue: 0,0:00:03.00,0:00:04.00,Signs,,30,30,18,,{\\p1\\pos(100,200)\\clip(10,20,30,40)}m 0 0 l 10 0 10 20 0 20{\\p0}",
    "Dialogue: 0,0:00:04.00,0:00:05.00,Signs,,0,0,0,,{\\move(0,360,640,100)\\clip(m 0 0 l 8 0 8 4 0 4)}move"
  ].join("\n");

  const out = rescaleAss(small);
  const lines = out.split("\n");
  assert.ok(lines.includes("PlayResX: 1920"));
  assert.ok(lines.includes("PlayResY: 1080"));
  assert.match(lines.find((l) => l.startsWith("Style: Default,")), /^Style: Default,Roboto Medium,81,/, "font size scaled");
  assert.match(lines.find((l) => l.startsWith("Style: Default,")), /,100,100,3,0,1,6,3,2,30,30,60,0$/);
  assert.match(lines.find((l) => l.startsWith("Style: Signs,")), /,Arial,36,/, "sign font size scaled");
  assert.match(lines.find((l) => l.startsWith("Style: Signs,")), /,1,3,0,8,90,90,54,0$/);

  const first = lines.find((l) => l.includes("Hi"));
  assert.ok(first.includes("\\pos(960,540)"), "position scaled");
  assert.ok(first.includes("\\fs36\\fsp6\\bord6\\shad3\\xshad6\\yshad3\\blur6"), "override metrics scaled");
  assert.ok(first.includes("\\t(0,500,\\fs30)"), "animated override metric scaled");
  assert.ok(first.startsWith("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,60,"), "event margin scaled");

  const malformed = lines.find((l) => l.includes("malformed"));
  assert.ok(malformed.includes("\\pos(1254,360"), "malformed pos scaled");

  const drawing = lines.find((l) => l.includes("\\p1\\pos"));
  assert.ok(drawing.includes("\\pos(300,600)"), "drawing position scaled");
  assert.ok(drawing.includes("\\clip(30,60,90,120)"), "drawing clip rect scaled");
  assert.ok(drawing.includes("m 0 0 l 30 0 30 60 0 60"), "drawing vector scaled");
  assert.ok(drawing.startsWith("Dialogue: 0,0:00:03.00,0:00:04.00,Signs,,90,90,54,"), "sign margins scaled");

  const moved = lines.find((l) => l.includes("move"));
  assert.ok(moved.includes("\\move(0,1080,1920,300)"), "move path scaled");
  assert.ok(moved.includes("\\clip(m 0 0 l 24 0 24 12 0 12)"), "vector clip scaled");

  const final = normalizeAss(out).split("\n");
  assert.match(final.find((l) => l.startsWith("Style: Default,")), /^Style: Default,Gandhi Sans,80,.*,0,0,60,0$/);
  const dialogue = final.find((l) => l.includes("Hi"));
  assert.ok(!/\\pos|\\fs|\\fsp|\\bord|\\shad|\\xshad|\\yshad|\\blur|\\an/.test(dialogue));
  assert.match(final.find((l) => l.startsWith("Style: Signs,")), /,Arial,36,/, "signs stay untouched by normalize");
});

// libass reads the [Fonts] blob as base64 with the 6-bit alphabet shifted to
// ASCII 33..96 and no line-length prefix (ass.c decode_chars). Decoding it here
// proves the embedded face is a real font of the family the styles name.
function decodeEmbeddedFont(text) {
  const section = text.split("\n[Fonts]\n")[1] || "";
  // Drop the "fontname:" line, then concatenate the data lines the way libass does.
  const body = section.split("\n").slice(1).join("").replace(/\s/g, "");
  const out = [];
  for (let i = 0; i < body.length; i += 4) {
    const group = body.slice(i, i + 4);
    let value = 0;
    for (let k = 0; k < group.length; k++) value |= (group.charCodeAt(k) - 33) << (6 * (3 - k));
    out.push((value >> 16) & 0xff);
    if (group.length >= 3) out.push((value >> 8) & 0xff);
    if (group.length >= 4) out.push(value & 0xff);
  }
  return Buffer.from(out);
}

test("embeds the dialogue font so the fixed style renders on any device", () => {
  const text = embedAssFont("x");
  assert.ok(text.startsWith("x\n[Fonts]\nfontname: " + FONT_NAME + "\n"));

  const font = decodeEmbeddedFont(text);
  assert.equal(font.subarray(0, 4).toString("latin1"), "OTTO", "embedded data is an OpenType/CFF font");
  assert.equal(font.length, 106728, "the whole font is embedded, not a fragment");
  assert.ok(
    font.includes(Buffer.from("Gandhi Sans", "utf16le").swap16()),
    "the embedded face's family name matches the style's Fontname"
  );
});

test("reanime urls are served through the /sub proxy when an origin is known", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 176496, mal_id: 58567 } }) },
    {
      match: "reanime.cz/api/flix/176496/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/xyz?v=1" }] })
    },
    { match: "flixcloud.cc/e/xyz", response: () => embed(ASS_TRACKS) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "kitsu:48671:1", "https://addon.test");
    assert.equal(subtitles.length, 2);
    for (const track of subtitles) {
      assert.ok(track.url.startsWith("https://addon.test/sub/"));
      assert.ok(new URL(track.url).pathname.endsWith(".ass"));
    }
    const first = new URL(subtitles[0].url);
    assert.equal(decodeURIComponent(first.pathname.slice("/sub/".length, -".ass".length)), ASS_TRACKS[1].url);
    assert.deepEqual(first.searchParams.getAll("merge"), [ASS_TRACKS[0].url, ASS_TRACKS[2].url]);
    const second = new URL(subtitles[1].url);
    assert.equal(
      decodeURIComponent(second.pathname.slice("/sub/".length, -".ass".length)),
      ASS_TRACKS[4].url.replace(/\.srt$/i, "")
    );
    assert.deepEqual(second.searchParams.getAll("merge"), [ASS_TRACKS[0].url, ASS_TRACKS[2].url]);
  } finally {
    mock.restore();
  }
});

test("mergeAss appends signs once, keeps them pinned, and skips honorific duplicates", () => {
  const header = [
    "[Script Info]",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Gandhi Sans,80,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,0,2,0,0,60,1",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ].join("\n");
  const base = header + [
    "",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,60,,Hello there",
    "Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,60,,World"
  ].join("\n");
  const signs = [
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,40,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1",
    "Style: Signs,Arial,50,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello there",
    "Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\pos(960,100)}New sign",
    "Dialogue: 0,0:00:04.00,0:00:05.00,Signs,,0,0,0,,{\\pos(960,120)}Sign style"
  ].join("\n");
  const honorific = [
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,60,,World-san"
  ].join("\n");

  const out = mergeAss(base, [signs, honorific]);
  assert.equal(out.split("Hello there").length - 1, 1, "duplicate sign is not added twice");
  assert.ok(out.includes("{\\pos(960,100)}New sign"));
  assert.ok(out.includes("Style: Signs,Arial,50,"), "sign style is kept");
  assert.ok(out.includes("Style: Signs Default,Arial,40,"), "companion dialogue-looking style is made sign-classified");
  assert.ok(out.includes(",Signs Default,,0,0,0,,{\\pos(960,100)}New sign"));
  assert.ok(!out.includes("World-san"), "alternate dialogue at the same time is skipped");

  const normalized = normalizeAss(out);
  assert.ok(normalized.includes("{\\pos(960,100)}New sign"), "merged sign keeps its pinned position");
  assert.ok(normalized.includes("{\\pos(960,120)}Sign style"));
  assert.equal(normalized.split("Hello there").length - 1, 1);
});

test("pairs signs and honorific tracks with the matching release only", async () => {
  const tracks = [
    {
      url: "https://fetch2.subtites4you.com/subtitles/p/p_eng_1.ass",
      language: "English (English [MTBB])",
      format: "ass",
      isDefault: true
    },
    {
      url: "https://fetch2.subtites4you.com/subtitles/p/p_eng_2.ass",
      language: "English (English [Other])",
      format: "ass",
      isDefault: true
    },
    {
      url: "https://fetch2.subtites4you.com/subtitles/p/p_eng_3.ass",
      language: "English (English Forced [MTBB])",
      format: "ass",
      isDefault: false
    },
    {
      url: "https://fetch2.subtites4you.com/subtitles/p/p_eng_4.ass",
      language: "English (Signs & Songs [Other])",
      format: "ass",
      isDefault: false
    },
    {
      url: "https://fetch2.subtites4you.com/subtitles/p/p_enm_5.ass",
      language: "Language (enm) (Honorifics [MTBB])",
      format: "ass",
      isDefault: false
    }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/pair?v=1" }] })
    },
    { match: "flixcloud.cc/e/pair", response: () => embed(tracks) },
    { match: "fetch2.subtites4you.com", response: () => new Response("", { status: 200 }) }
  ]);
  try {
    const subtitles = await getSubtitles("series", "mal:5:1", "https://addon.test");
    assert.equal(subtitles.length, 2);
    assert.deepEqual(subtitles.map((track) => track.label), [
      "Reanime · English (English [MTBB])",
      "Reanime · English (English [Other])"
    ]);
    assert.deepEqual(new URL(subtitles[0].url).searchParams.getAll("merge"), [tracks[2].url, tracks[4].url]);
    assert.deepEqual(new URL(subtitles[1].url).searchParams.getAll("merge"), [tracks[3].url]);
  } finally {
    mock.restore();
  }
});

test("the /sub route merges companion signs into the served subtitle", async () => {
  const baseUrl = "https://fetch2.subtites4you.com/subtitles/m/m_eng_3.ass";
  const signsUrl = "https://fetch2.subtites4you.com/subtitles/m/m_eng_4.ass";
  const tracks = [
    { url: baseUrl, language: "English (Dialogue)", format: "ass", isDefault: true },
    { url: signsUrl, language: "English (Signs & Songs)", format: "ass", isDefault: false }
  ];
  const base = [
    "[Script Info]",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,10,,Base line"
  ].join("\n");
  const signs = [
    "[Script Info]",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Signs,Arial,50,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:03.00,0:00:04.00,Signs,,0,0,0,,{\\pos(960,100)}Merged sign"
  ].join("\n");
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/m?v=1" }] })
    },
    { match: "flixcloud.cc/e/m", response: () => embed(tracks) },
    { match: "m_eng_3.ass", response: () => new Response(base, { status: 200 }) },
    { match: "m_eng_4.ass", response: () => new Response(signs, { status: 200 }) }
  ]);
  try {
    const subtitles = await getSubtitles("series", "mal:5:1", "https://addon.test");
    assert.equal(subtitles.length, 1);
    const response = await handleRequest(new Request(subtitles[0].url));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Base line"));
    assert.ok(body.includes("{\\pos(960,100)}Merged sign"));
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"), "base dialogue gets fixed style");
    assert.ok(body.includes("Style: Signs,Arial,50,"), "merged sign style stays");
  } finally {
    mock.restore();
  }
});

test("the /sub route proxies and normalizes an upstream .ass", async () => {
  const upstream = "https://fetch2.subtites4you.com/subtitles/x/x_eng_1.ass";
  const mock = mockFetch([{ match: upstream, response: () => new Response(ASS_SAMPLE, { status: 200 }) }]);

  try {
    const path = "/sub/" + encodeURIComponent(upstream) + ".ass";
    const response = await handleRequest(new Request("https://addon.test" + path));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"));
    assert.ok(body.includes("Hello there"));
    assert.ok(!body.includes("\\pos(960,999)"));
    assert.ok(body.includes("\n[Fonts]\nfontname: " + FONT_NAME + "\n"), "the font ships with the track");
    assert.equal(decodeEmbeddedFont(body).length, 106728);
  } finally {
    mock.restore();
  }
});

test("the /sub route converts an upstream .srt and still applies the fixed style", async () => {
  const upstream = "https://fetch2.subtites4you.com/subtitles/s/s_eng_4.srt";
  const mock = mockFetch([{ match: upstream, response: () => new Response(SRT_SAMPLE, { status: 200 }) }]);

  try {
    const path = "/sub/" + encodeURIComponent(upstream) + ".ass";
    const response = await handleRequest(new Request("https://addon.test" + path + "?shift=2"));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("[Script Info]"));
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"));
    assert.ok(body.includes("Dialogue: 0,0:00:03.00,0:00:04.50,Default,,0,0,60,,{\\i1}Hello there{\\i0}"));
    assert.ok(body.includes("Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,60,,General Kenobi"));
    assert.ok(!body.includes("\\an8"), "an SRT position tag must not pin a line");
    assert.ok(body.includes("\n[Fonts]\nfontname: " + FONT_NAME + "\n"), "the font ships with the track");
  } finally {
    mock.restore();
  }
});

test("the /sub route keeps a provider's query string intact", async () => {
  // Signed/expiring subtitle URLs carry a query string; the .ass extension the
  // addon appends must be stripped without touching it.
  const upstream = "https://fetch2.subtites4you.com/subtitles/x/x_eng_1.ass?sig=abc123&exp=9";
  const mock = mockFetch([{ match: upstream, response: () => new Response(ASS_SAMPLE, { status: 200 }) }]);

  try {
    const path = "/sub/" + encodeURIComponent(upstream) + ".ass";
    const response = await handleRequest(new Request("https://addon.test" + path));
    assert.equal(response.status, 200);
    assert.equal(mock.calls[0].url, upstream);
    assert.ok((await response.text()).includes("Style: Default,Gandhi Sans,80,"));
  } finally {
    mock.restore();
  }
});

test("the /sub route retimes a file for a video it was not authored against", async () => {
  const upstream = "https://fetch2.subtites4you.com/subtitles/r/r_eng_1.ass";
  const mock = mockFetch([{ match: upstream, response: () => new Response(ASS_SAMPLE, { status: 200 }) }]);
  const times = (body) =>
    body
      .split("\n")
      .filter((line) => line.startsWith("Dialogue:"))
      .map((line) => line.split(",").slice(1, 3).join(" -> "));

  try {
    const base = "/sub/" + encodeURIComponent(upstream) + ".ass";

    // untouched: the cue keeps the timing the release shipped
    const plain = await (await handleRequest(new Request("https://addon.test" + base))).text();
    assert.deepEqual(times(plain).slice(0, 1), ["0:00:01.00 -> 0:00:02.00"]);

    // +2s shift, and a 2x timeline: this is how a constant offset or a
    // framerate difference is taken out of a track.
    const moved = await (await handleRequest(new Request("https://addon.test" + base + "?shift=2&rate=2"))).text();
    assert.deepEqual(times(moved).slice(0, 1), ["0:00:04.00 -> 0:00:06.00"]);
    assert.ok(moved.includes("Style: Default,Gandhi Sans,80,"), "still styled and labelled as usual");
    assert.ok(moved.includes("\n[Fonts]\n"), "font still embedded");

    // a backwards shift must never produce a negative timestamp
    const back = await (await handleRequest(new Request("https://addon.test" + base + "?shift=-30"))).text();
    assert.deepEqual(times(back).slice(0, 1), ["0:00:00.00 -> 0:00:00.00"]);

    // junk is ignored rather than breaking the track
    const junk = await (await handleRequest(new Request("https://addon.test" + base + "?shift=abc&rate=nope"))).text();
    assert.deepEqual(times(junk).slice(0, 1), ["0:00:01.00 -> 0:00:02.00"]);
  } finally {
    mock.restore();
  }
});

// A real ZIP, so the Worker's own unpacking is what gets exercised.
function zipOf(name, content) {
  const data = Buffer.from(content, "utf8");
  const deflated = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(deflated.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = 30 + nameBuf.length + deflated.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBuf, deflated, central, nameBuf, eocd]);
}

test("SubDL tracks are listed and labelled, after the matched Reanime one", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) },
    {
      match: "api.subdl.com",
      response: () =>
        json({
          status: true,
          subtitles: [
            {
              name: "Jujutsu.Kaisen.S01E01.en.ass",
              release_name: "Jujutsu Kaisen - 01 [1080p]",
              language: "EN",
              url: "/subtitle/111-222.zip?api_key=leaked",
              season: 1,
              episode: 1,
              episode_from: 1,
              episode_end: 1
            },
            { name: "Jujutsu.Kaisen.S01E01.en.srt", language: "EN", episode: 1, episode_from: 1, episode_end: 1, url: "/subtitle/333-444.zip" }
          ]
        })
    },
    // the real archive holds the .ass
    { match: "dl.subdl.com/subtitle/111-222.zip", response: () => new Response(zipOf("Jujutsu.Kaisen.S01E01.en.ass", ASS_SAMPLE), { status: 200 }) },
    // this one is srt-only, so it must not be listed
    { match: "dl.subdl.com/subtitle/333-444.zip", response: () => new Response(zipOf("Jujutsu.Kaisen.S01E01.en.srt", "1\n00:00:01,000 --> 00:00:02,000\nHi"), { status: 200 }) }
  ]);

  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    assert.equal(subs.length, 3, "Reanime returns 2 merged tracks + 1 SubDL");
    assert.equal(subs[0].label, "Reanime · English (Dialogue)");
    assert.equal(subs[1].label, "Reanime · English (Dubtitle(AI))");
    assert.equal(subs[2].label, "SubDL · English (Jujutsu Kaisen - 01 [1080p])");
    assert.equal(subs[2].url, "https://addon.test/subdl/111-222.ass");
    assert.ok(!subs[2].url.includes("api_key"), "the key never reaches the player");

    const asked = mock.calls.find((call) => call.url.includes("api.subdl.com"));
    assert.ok(asked.url.includes("type=tv") && asked.url.includes("episode_number=1") && asked.url.includes("season_number=1"));

    assert.ok(
      !mock.calls.some((call) => call.url.includes("dl.subdl.com")),
      "a row that names the .ass is trusted; no archive is downloaded to check it"
    );
  } finally {
    mock.restore();
  }
});

test("more than three SubDL .ass rows are all listed", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    name: "J.K.E01." + (i + 1) + ".en.ass",
    release_name: "Jujutsu Kaisen - 01 [" + (i + 1) + "080p]",
    episode: 1,
    episode_from: 1,
    episode_end: 1,
    url: "/subtitle/" + (i + 10) + "-" + (i + 20) + ".zip"
  }));
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) },
    { match: "api.subdl.com", response: () => json({ subtitles: rows }) },
    { match: "lostdreamland.cc", response: () => new Response("", { status: 404 }) },
    {
      match: "fetch2.subtites4you.com/subtitles/abc/",
      response: () => new Response("", { status: 200 })
    }
  ]);
  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    const subdl = subs.filter((track) => track.label.startsWith("SubDL · "));
    assert.equal(subdl.length, 5);
    assert.equal(subdl[0].url, "https://addon.test/subdl/10-20.ass");
    assert.equal(subdl[4].url, "https://addon.test/subdl/14-24.ass");
  } finally {
    mock.restore();
  }
});

test("no SubDL key means no SubDL track and no extra request", async () => {
  const mock = mockFetch([
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) }
  ]);
  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", {});
    assert.equal(subs.length, 2);
    assert.ok(!mock.calls.some((call) => call.url.includes("subdl")));
  } finally {
    mock.restore();
  }
});

test("SubDL batches are not mistaken for the requested episode", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) },
    {
      match: "api.subdl.com",
      response: () =>
        json({
          subtitles: [
            // a season-2 file SubDL maps onto episode 1 — must be skipped
            { name: "J.K.S01E53.en.zip", release_name: "JUJUTSU.KAISEN.S01E53.CR.WEB-DL", episode: 1, episode_from: 1, episode_end: 53, url: "/subtitle/1-1.zip" },
            // a whole season — skipped
            { name: "J.K.S01.en.zip", release_name: "Jujutsu.Kaisen.S01", episode: 0, episode_from: 0, episode_end: 0, full_season: true, url: "/subtitle/2-2.zip" },
            // the actual episode, shipped as .srt — not an .ass/.ssa, so dropped
            { name: "J.K.E01.en.srt", release_name: "Jujutsu Kaisen - 01", episode: 1, episode_from: 1, episode_end: 1, url: "/subtitle/3-3.zip" }
          ]
        })
    },
    { match: "dl.subdl.com/subtitle/3-3.zip", response: () => new Response(zipOf("J.K.E01.en.srt", "1\n00:00:01,000 --> 00:00:02,000\nHi"), { status: 200 }) }
  ]);
  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    assert.equal(subs.length, 2, "only Reanime is left: batches and srt-only uploads are skipped");
  } finally {
    mock.restore();
  }
});

test("a dialogue-only .ass (no header) gets the fixed style instead of failing", async () => {
  const partial = [
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello there"
  ].join("\n");
  const mock = mockFetch([
    { match: "dl.subdl.com/subtitle/7-7.zip", response: () => new Response(zipOf("x.en.ass", partial), { status: 200 }) }
  ]);
  try {
    const response = await handleRequest(new Request("https://addon.test/subdl/7-7.ass"), { SUBDL_API_KEY: "k" });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"), "a style is supplied when the upload has none");
    assert.ok(body.includes("Hello there"));
    assert.ok(body.includes("[Script Info]") && body.includes("[Fonts]"));
  } finally {
    mock.restore();
  }
});

test("an srt-only zip is not served, and a dead upload is not listed", async () => {
  const mock = mockFetch([
    { match: "dl.subdl.com/subtitle/9-9.zip", response: () => new Response(zipOf("x.en.srt", "1\n00:00:01,000 --> 00:00:02,000\nHi"), { status: 200 }) }
  ]);
  try {
    const response = await handleRequest(new Request("https://addon.test/subdl/9-9.ass"), { SUBDL_API_KEY: "k" });
    assert.equal(response.status, 502, "no .ass inside, nothing to serve");
  } finally {
    mock.restore();
  }
});

test("a .zip-named row is not listed: verifying it would cost a download", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) },
    {
      match: "api.subdl.com",
      response: () =>
        json({
          subtitles: [
            { name: "J.K.E01.en.zip", release_name: "Jujutsu Kaisen - 01", episode: 1, episode_from: 1, episode_end: 1, url: "/subtitle/5-5.zip" }
          ]
        })
    }
  ]);
  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    assert.equal(subs.length, 2, "only Reanime is left");
    assert.ok(!mock.calls.some((call) => call.url.includes("dl.subdl.com")), "nothing was downloaded to find out");
  } finally {
    mock.restore();
  }
});

test("a SubDL row that names the .srt is dropped without any download", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) },
    {
      match: "api.subdl.com",
      response: () =>
        json({
          subtitles: [
            { name: "J.K.E01.en.srt", release_name: "Jujutsu Kaisen - 01", episode: 1, episode_from: 1, episode_end: 1, url: "/subtitle/6-6.zip" }
          ]
        })
    }
  ]);
  try {
    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    assert.equal(subs.length, 2);
    assert.ok(!mock.calls.some((call) => call.url.includes("dl.subdl.com")));
  } finally {
    mock.restore();
  }
});

test("the /subdl route unpacks the zipped .ass and styles it", async () => {
  const zip = zipOf("Jujutsu.Kaisen.S01E01.en.ass", ASS_SAMPLE);
  const mock = mockFetch([
    { match: "dl.subdl.com/subtitle/111-222.zip", response: () => new Response(zip, { status: 200 }) }
  ]);

  try {
    const response = await handleRequest(
      new Request("https://addon.test/subdl/111-222.ass"),
      { SUBDL_API_KEY: "secret-key" }
    );
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"), "normalized like every other track");
    assert.ok(body.includes("Hello there"));
    assert.ok(body.includes("\n[Fonts]\n"), "font still embedded");
    assert.ok(mock.calls[0].url.includes("api_key=secret-key"), "the key comes from the environment");
  } finally {
    mock.restore();
  }
});

test("a 429 from SubDL hides its tracks until the window resets", async () => {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = store.get(String(key));
        return hit ? new Response(hit) : undefined;
      },
      async put(key, response) {
        store.set(String(key), await response.text());
      }
    }
  };
  const mock = mockFetch([
    { match: "dl.subdl.com", response: () => new Response("", { status: 429, headers: { "retry-after": "120" } }) },
    { match: "api.ani.zip", response: () => json({ titles: { en: "Jujutsu Kaisen" } }) },
    {
      match: "reanime.cz/api/flix/113415/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/jjk?v=1" }] })
    },
    { match: "flixcloud.cc/e/jjk", response: () => embed(ASS_TRACKS) }
  ]);
  try {
    const served = await handleRequest(new Request("https://addon.test/subdl/5-5.ass"), { SUBDL_API_KEY: "k" });
    assert.equal(served.status, 502);

    const subs = await getSubtitles("series", "anilist:113415:1", "https://addon.test", { SUBDL_API_KEY: "k" });
    assert.equal(subs.length, 2, "no SubDL track is offered while the quota is spent");
    assert.ok(!mock.calls.some((call) => call.url.includes("api.subdl.com")), "the search is skipped too");
  } finally {
    mock.restore();
    delete globalThis.caches;
  }
});

test("the /subdl route refuses junk ids and runs without a key", async () => {
  const mock = mockFetch([]);
  try {
    const bad = await handleRequest(new Request("https://addon.test/subdl/..%2Fetc.ass"), { SUBDL_API_KEY: "k" });
    assert.equal(bad.status, 400);
    const noKey = await handleRequest(new Request("https://addon.test/subdl/111-222.ass"), {});
    assert.equal(noKey.status, 404);
  } finally {
    mock.restore();
  }
});

test("the /sub route falls back to the CDN when the advertised host 404s", async () => {
  const mock = mockFetch([
    { match: "lostdreamland.cc", response: () => new Response('{"error":"Item not found"}', { status: 404 }) },
    { match: "fetch2.subtites4you.com", response: () => new Response(ASS_SAMPLE, { status: 200 }) }
  ]);
  try {
    const response = await handleRequest(
      new Request("https://addon.test/sub/" + encodeURIComponent("https://lostdreamland.cc/subtitles/abc/eng_3.ass") + ".ass")
    );
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"));
    assert.ok(body.includes("Hello there"));
  } finally {
    mock.restore();
  }
});

test("the /sub route falls back to an alternate fetch mirror when fetch2 is missing", async () => {
  const tracks = [
    {
      url: "https://lostdreamland.cc/subtitles/bc/bc_eng_4.ass",
      language: "English (Track 4 (ENG))",
      format: "ass",
      isDefault: true
    }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 195604, mal_id: 61967 } }) },
    {
      match: "reanime.cz/api/flix/195604/5",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/bc5?v=1" }] })
    },
    { match: "flixcloud.cc/e/bc5", response: () => embed(tracks) },
    { match: "lostdreamland.cc", response: () => new Response('{"error":"Item not found"}', { status: 404 }) },
    { match: "fetch2.subtites4you.com", response: () => new Response("", { status: 404 }) },
    { match: "fetch1.subtites4you.com", response: () => new Response(ASS_SAMPLE, { status: 200 }) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "anilist:195604:5", "https://addon.test");
    assert.equal(subtitles.length, 1);
    assert.equal(subtitles[0].label, "Reanime · English (Track 4 (ENG))");

    const response = await handleRequest(new Request(subtitles[0].url));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Hello there"));
    assert.ok(
      mock.calls.some((call) => call.url === "https://fetch1.subtites4you.com/subtitles/bc/bc_eng_4.ass"),
      "alternate mirror was tried"
    );
  } finally {
    mock.restore();
  }
});

test("the /sub route appends .srt on the fallback host when the clean URL has no extension", async () => {
  const mock = mockFetch([
    { match: "lostdreamland.cc", response: () => new Response('{"error":"Item not found"}', { status: 404 }) },
    {
      match: "fetch2.subtites4you.com/subtitles/abc/abc_eng_5.srt",
      response: () => new Response(SRT_SAMPLE, { status: 200 })
    }
  ]);
  try {
    const response = await handleRequest(
      new Request("https://addon.test/sub/" + encodeURIComponent("https://lostdreamland.cc/subtitles/abc/abc_eng_5") + ".ass")
    );
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes("Style: Default,Gandhi Sans,80,"));
    assert.ok(body.includes("General Kenobi"));
    assert.ok(
      mock.calls.some((call) => call.url === "https://fetch2.subtites4you.com/subtitles/abc/abc_eng_5.srt"),
      "fallback requested the .srt file"
    );
  } finally {
    mock.restore();
  }
});

test("only tracks whose file still exists are listed", async () => {
  const tracks = [
    {
      url: "https://lostdreamland.cc/subtitles/dead/dead_eng_4.ass",
      language: "English (Dead Track)",
      format: "ass",
      isDefault: true
    },
    {
      url: "https://fetch2.subtites4you.com/subtitles/live/live_eng_5.ass",
      language: "English (Live Track)",
      format: "ass",
      isDefault: false
    }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/dead?v=1" }] })
    },
    { match: "flixcloud.cc/e/dead", response: () => embed(tracks) },
    { match: "lostdreamland.cc", response: () => new Response("", { status: 404 }) },
    { match: "fetch2.subtites4you.com/subtitles/dead/", response: () => new Response("", { status: 404 }) },
    { match: "fetch1.subtites4you.com/subtitles/dead/", response: () => new Response("", { status: 404 }) },
    { match: "fetch3.subtites4you.com/subtitles/dead/", response: () => new Response("", { status: 404 }) },
    { match: "fetch2.subtites4you.com/subtitles/live/", response: () => new Response("", { status: 200 }) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "mal:5:1");
    assert.equal(subtitles.length, 1);
    assert.equal(subtitles[0].label, "Reanime · English (Live Track)");
    assert.equal(subtitles[0].url, tracks[1].url);
    assert.ok(
      mock.calls.some((call) => call.url === tracks[0].url && call.options.method === "HEAD"),
      "dead track was probed before being dropped"
    );
  } finally {
    mock.restore();
  }
});

test("a track whose mirrors time out stays listed when the advertised host 404s", async () => {
  const tracks = [
    {
      url: "https://lostdreamland.cc/subtitles/flaky/flaky_eng_4.ass",
      language: "English (Track 4 (ENG))",
      format: "ass",
      isDefault: true
    }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/flaky?v=1" }] })
    },
    { match: "flixcloud.cc/e/flaky", response: () => embed(tracks) },
    { match: "lostdreamland.cc", response: () => new Response("", { status: 404 }) },
    { match: "fetch2.subtites4you.com", response: () => new Response("", { status: 404 }) },
    {
      match: "fetch1.subtites4you.com",
      response: () => {
        throw new Error("network down");
      }
    }
  ]);

  try {
    const subtitles = await getSubtitles("series", "mal:5:1");
    assert.equal(subtitles.length, 1);
    assert.equal(subtitles[0].label, "Reanime · English (Track 4 (ENG))");
  } finally {
    mock.restore();
  }
});

test("a healthy advertised host is not probed on the mirrors", async () => {
  const tracks = [
    {
      url: "https://lostdreamland.cc/subtitles/ok/ok_eng_4.ass",
      language: "English (Track 4 (ENG))",
      format: "ass",
      isDefault: true
    }
  ];
  const mock = mockFetch([
    { match: "api.ani.zip", response: () => json({ mappings: { anilist_id: 5, mal_id: 5 } }) },
    {
      match: "reanime.cz/api/flix/5/1",
      response: () => json({ success: true, servers: [{ dataLink: "https://flixcloud.cc/e/ok?v=1" }] })
    },
    { match: "flixcloud.cc/e/ok", response: () => embed(tracks) },
    { match: "lostdreamland.cc", response: () => new Response("", { status: 200 }) }
  ]);

  try {
    const subtitles = await getSubtitles("series", "mal:5:1");
    assert.equal(subtitles.length, 1);
    assert.ok(!mock.calls.some((call) => call.url.includes("fetch2.subtites4you.com")));
  } finally {
    mock.restore();
  }
});

test("the /sub route refuses a 200 that is not an ASS script", async () => {
  const mock = mockFetch([
    { match: "fetch2.subtites4you.com", response: () => new Response("<html>not found</html>", { status: 200 }) }
  ]);
  try {
    const response = await handleRequest(
      new Request("https://addon.test/sub/" + encodeURIComponent("https://fetch2.subtites4you.com/x.ass") + ".ass")
    );
    assert.equal(response.status, 502);
  } finally {
    mock.restore();
  }
});

test("the /sub route refuses hosts other than the configured subtitle hosts", async () => {
  const mock = mockFetch([]);
  try {
    for (const host of ["evil.example", "notsubtites4you.com", "subtites4you.com.evil.example"]) {
      const path = "/sub/" + encodeURIComponent("https://" + host + "/x.ass") + ".ass";
      const response = await handleRequest(new Request("https://addon.test" + path));
      assert.equal(response.status, 400, host + " must be refused");
    }
  } finally {
    mock.restore();
  }
});

test("the /hls/master relay swaps the chosen renditions for relay urls", async () => {
  const audioUri = "https://enc-dec.app/api/parse-flixcloud?url=x%2Fnative.m3u8";
  const audio = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="jpn",NAME="Native",DEFAULT=YES,URI="' + audioUri + '"';
  const video = '#EXT-X-STREAM-INF:BANDWIDTH=5184,RESOLUTION=1920x1080,AUDIO="audio",CODECS="avc1.64001f,mp4a.40.2"';
  const variant = "https://enc-dec.app/api/parse-flixcloud?url=x%2Fvideo.m3u8";
  const query = "?m=" + encodeURIComponent(audio) + "&s=" + encodeURIComponent(video) + "&v=" + encodeURIComponent(variant);

  const response = await handleRequest(new Request("https://addon.test/hls/master" + query));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/vnd.apple.mpegurl");

  const body = await response.text();
  const lines = body.split("\n");
  assert.equal(lines[0], "#EXTM3U");
  assert.ok(lines.includes(video));
  assert.ok(body.includes('URI="https://addon.test/hls/pl?u=' + encodeURIComponent(audioUri) + '"'));
  assert.equal(lines[lines.length - 1], "https://addon.test/hls/pl?u=" + encodeURIComponent(variant));
});

test("the /hls/pl relay resolves flixcloud's relative key against its own url", async () => {
  const playlist = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01',
    "#EXT-X-VERSION:6",
    "#EXTINF:6.0,",
    "https://cdn.example/seg-0.png"
  ].join("\n");
  const inner = "https://fetch9.flixcloud.cc/_v7/abc/video.m3u8";
  const parse = "https://enc-dec.app/api/parse-flixcloud?url=" + encodeURIComponent(inner) + "&w_payload=wp";
  const mock = mockFetch([{ match: "enc-dec.app/api/parse-flixcloud", response: () => new Response(playlist, { status: 200 }) }]);

  try {
    const response = await handleRequest(new Request("https://addon.test/hls/pl?u=" + encodeURIComponent(parse)));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes('URI="https://fetch9.flixcloud.cc/_v7/abc/key.bin"'));
    assert.ok(body.includes("https://cdn.example/seg-0.png"));
  } finally {
    mock.restore();
  }
});