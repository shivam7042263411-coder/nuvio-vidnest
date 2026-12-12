import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { getStreams } = require("../providers/megaplay.js");

// MegaPlay encrypts its sources payload with a fixed AES-256-CBC key/iv.
function encSources(value) {
  const key = Buffer.alloc(32);
  key.write("i?LMTAx0Q6,:}50U");
  const iv = Buffer.alloc(16);
  iv.write("W0;27ToaUpl_P%'c");
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const out = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return out.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function html(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2094419,RESOLUTION=1920x1080,CODECS=\"avc1.640032\"\nindex-f1-v1-a1.m3u8\n";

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
    restore() { globalThis.fetch = original; }
  };
}

const page = (id) => html(`<!doctype html><div id="megaplay-player" data-id="${id}" data-realid="1"></div>`);
const sources = (file, tracks = []) => json({ tracks, enc: encSources({ file }) });

test("exposes getStreams", () => {
  assert.equal(typeof getStreams, "function");
});

test("keys a kitsu episode through ARM and returns the HLS stream", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ myanimelist: 21, themoviedb: 37854 }) },
    { match: "/stream/mal/21/1000/sub", response: () => page(38373) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/hash/master.m3u8", [{ file: "https://cdn.subs/eng-2.vtt", label: "English", kind: "captions" }, { file: "https://cdn.subs/por-3.vtt", label: "Portuguese", kind: "captions" }]) },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("kitsu:12:1000", "tv", 1, 1000);
    assert.equal(streams.length, 1);
    const [stream] = streams;
    assert.equal(stream.url, "https://cdn.example/anime/hash/master.m3u8");
    assert.equal(stream.quality, "1080p");
    assert.equal(stream.type, "hls");
    assert.equal(stream.provider, "MegaPlay");
    assert.equal(stream.language, "Japanese");
    assert.equal(stream.headers.Referer, "https://megaplay.buzz/");
    assert.deepEqual(stream.subtitles.map((s) => s.language), ["en"]);
    assert.equal(stream.subtitles[0].headers.Referer, "https://megaplay.buzz/");
    const armCall = mock.calls.find((call) => call.url.includes("arm.haglund.dev"));
    assert.ok(armCall && armCall.url.includes("source=kitsu") && armCall.url.includes("id=12"));
  } finally {
    mock.restore();
  }
});

test("trusts the episode number in the video id over a fake season", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ myanimelist: 20 }) },
    { match: "/stream/mal/20/45/sub", response: () => page(104333) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/x/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("kitsu:11:45", "tv", 2, 5);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/20/45/sub")));
  } finally {
    mock.restore();
  }
});

test("maps a TMDB anime ID when Nuvio passes season=null and an absolute episode", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip/mappings?themoviedb_id=46260", response: () => json({ mappings: { mal_id: 20 } }) },
    { match: "/stream/mal/20/100/sub", response: () => page(104333) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/absolute/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams(46260, "tv", null, 100);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://cdn.example/anime/absolute/master.m3u8");
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/20/100/sub")));
  } finally {
    mock.restore();
  }
});

test("uses a MyAnimeList id directly, without ARM", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/12/sub", response: () => page(4000) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/y/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("mal:21:12", "tv", 1, 12);
    assert.equal(streams.length, 1);
    assert.ok(!mock.calls.some((call) => call.url.includes("arm.haglund.dev")));
  } finally {
    mock.restore();
  }
});

test("defaults an anime film to episode 1 when the id carries no number", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/40456/1/sub", response: () => page(32163) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/z/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("mal:40456", "movie");
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/40456/1/sub")));
  } finally {
    mock.restore();
  }
});

test("returns nothing for a non-anime TMDB id without a request", async () => {
  const mock = mockFetch([]);
  try {
    assert.deepEqual(await getStreams(550, "movie"), []);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("returns nothing when MegaPlay has no file for the episode", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/9999/sub", response: () => html("<title>Error - MegaPlay</title>") }
  ]);

  try {
    assert.deepEqual(await getStreams("mal:21:9999", "tv", 1, 9999), []);
    assert.ok(!mock.calls.some((call) => call.url.includes("getSources")));
  } finally {
    mock.restore();
  }
});

test("returns nothing when the payload carries no encrypted sources", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/1/sub", response: () => page(1) },
    { match: "/stream/getSources", response: () => json({ tracks: [] }) }
  ]);

  try {
    assert.deepEqual(await getStreams("mal:21:1", "tv", 1, 1), []);
  } finally {
    mock.restore();
  }
});

test("drops a stream whose master is not HLS", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => json({ myanimelist: 21, themoviedb: 37854 }) },
    { match: "/stream/mal/21/1000/sub", response: () => page(38373) },
    {
      match: "/stream/getSources",
      response: () => sources("https://cdn.example/anime/hash/master.m3u8")
    },
    { match: "master.m3u8", response: () => html("<html>blocked</html>") }
  ]);

  try {
    assert.deepEqual(await getStreams("kitsu:12:1000", "tv", 1, 1000), []);
  } finally {
    mock.restore();
  }
});

test("fails over to the alternate server when the primary host is down", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/1000/sub", response: () => page(38373) },
    {
      match: "/stream/getSources",
      response: (target) =>
        target.includes("s=tcdn")
          ? sources("https://megap.shiora.top/hash/master.m3u8")
          : sources("https://fetch.nexabloom.top/anime/hash/master.m3u8")
    },
    { match: "fetch.nexabloom.top", response: () => new Response("", { status: 404 }) },
    { match: "megap.shiora.top", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("mal:21:1000", "tv", 1, 1000);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://megap.shiora.top/hash/master.m3u8");
    assert.equal(streams[0].quality, "1080p");
  } finally {
    mock.restore();
  }
});

test("fails over to the check_domain fallback host when both hosts are down", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/1000/sub", response: () => page(38373) },
    {
      match: "/stream/getSources",
      response: (target) =>
        target.includes("s=tcdn")
          ? json({ tracks: [] })
          : sources("https://fetch.nexabloom.top/anime/hash/master.m3u8")
    },
    { match: "check_domain.json", response: () => json({ fallback: "xdw5v.qeltrix.top" }) },
    { match: "fetch.nexabloom.top", response: () => new Response("", { status: 404 }) },
    { match: "xdw5v.qeltrix.top", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("mal:21:1000", "tv", 1, 1000);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://xdw5v.qeltrix.top/anime/hash/master.m3u8");
    assert.equal(streams[0].quality, "1080p");
  } finally {
    mock.restore();
  }
});

// Regression: Nuvio's QuickJS sandbox has no setTimeout, so a provider that
// calls it returns nothing there (TV) while working on other devices.
test("works in the Nuvio sandbox, which has no setTimeout", async () => {
  const mock = mockFetch([
    { match: "/stream/mal/21/1/sub", response: () => page(1) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/q/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);
  const savedSetTimeout = globalThis.setTimeout;
  delete globalThis.setTimeout;

  try {
    const streams = await getStreams("mal:21:1", "tv", 1, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://cdn.example/anime/q/master.m3u8");
  } finally {
    globalThis.setTimeout = savedSetTimeout;
    mock.restore();
  }
});

test("maps a TMDB series id through ani.zip for a TMDB catalogue", async () => {
  const mock = mockFetch([
    { match: "api.ani.zip/mappings", response: () => json({ mappings: { mal_id: 54492 } }) },
    { match: "/stream/mal/54492/1/sub", response: () => page(5000) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/t/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("tmdb:220542:1:1", "tv", 1, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, "https://cdn.example/anime/t/master.m3u8");
    assert.ok(mock.calls.some((c) => c.url.includes("api.ani.zip") && c.url.includes("themoviedb_id=220542")));
    assert.ok(!mock.calls.some((c) => c.url.includes("arm.haglund.dev")));
  } finally {
    mock.restore();
  }
});

test("falls back to ani.zip when ARM is down", async () => {
  const mock = mockFetch([
    { match: "arm.haglund.dev", response: () => new Response("down", { status: 503 }) },
    { match: "api.ani.zip/mappings", response: () => json({ mappings: { mal_id: 21 } }) },
    { match: "/stream/mal/21/1/sub", response: () => page(1) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/f/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams("kitsu:12:1", "tv", 1, 1);
    assert.equal(streams.length, 1);
    assert.ok(mock.calls.some((c) => c.url.includes("api.ani.zip") && c.url.includes("kitsu_id=12")));
  } finally {
    mock.restore();
  }
});

test("resolves a TVDB id and an IMDb id through ani.zip", async () => {
  for (const [rawId, param] of [["tvdb:431162", "thetvdb_id=431162"], ["imdb:tt26743760:1:1", "imdb_id=tt26743760"]]) {
    const mock = mockFetch([
      { match: "api.ani.zip/mappings", response: () => json({ mappings: { mal_id: 54492 } }) },
      { match: "/stream/mal/54492/1/sub", response: () => page(5000) },
      { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/x/master.m3u8") },
      { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
    ]);
    try {
      const rows = await getStreams(rawId, "tv", 1, 1);
      assert.equal(rows.length, 1, rawId);
      assert.ok(mock.calls.some((c) => c.url.includes(param)), rawId + " should query " + param);
    } finally {
      mock.restore();
    }
  }
});

// Nuvio TV runs providers in QuickJS, which has no crypto.subtle, TextEncoder
// or TextDecoder but does load crypto-js globally first. The AES-CBC fallback
// must decrypt there: if it only used WebCrypto, every anime scrape worked in
// Node and returned nothing on the TV.
test("decrypts sources with crypto-js where WebCrypto is missing", async () => {
  const toBuffer = (wordArray) => {
    const out = Buffer.alloc(wordArray.sigBytes);
    for (let i = 0; i < wordArray.sigBytes; i++) {
      out[i] = (wordArray.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
    }
    return out;
  };
  const fromBuffer = (buffer) => {
    const words = [];
    for (let i = 0; i < buffer.length; i++) {
      words[i >>> 2] = (words[i >>> 2] || 0) | (buffer[i] << (24 - (i % 4) * 8));
    }
    return { words, sigBytes: buffer.length };
  };
  const WordArray = { create: (words, sigBytes) => ({ words: words || [], sigBytes: sigBytes || 0 }) };
  const CryptoJS = {
    lib: { WordArray, CipherParams: { create: (params) => params } },
    mode: { CBC: "CBC" },
    pad: { Pkcs7: "Pkcs7" },
    AES: {
      decrypt(params, key, config) {
        const decipher = createDecipheriv("aes-256-cbc", toBuffer(key), toBuffer(config.iv));
        return fromBuffer(Buffer.concat([decipher.update(toBuffer(params.ciphertext)), decipher.final()]));
      }
    }
  };

  const context = vm.createContext({
    CryptoJS,
    module: { exports: {} },
    atob: (value) => Buffer.from(String(value), "base64").toString("binary"),
    fetch: async (url) => {
      const target = String(url);
      if (target.includes("arm.haglund.dev")) return json({ myanimelist: 21 });
      if (target.includes("/stream/mal/21/1/sub")) return page(777);
      if (target.includes("/stream/getSources")) return sources("https://cdn.example/anime/tv/master.m3u8");
      if (target.includes("master.m3u8")) return new Response(master, { status: 200 });
      throw new Error("unexpected request: " + target);
    }
  });
  vm.runInContext(readFileSync(require.resolve("../providers/megaplay.js"), "utf8"), context);

  // Prove the sandbox really lacks the APIs the fallback replaces.
  assert.equal(vm.runInContext("typeof crypto", context), "undefined");
  assert.equal(vm.runInContext("typeof TextEncoder", context), "undefined");

  const streams = await context.module.exports.getStreams("kitsu:12:1", "tv", 1, 1);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, "https://cdn.example/anime/tv/master.m3u8");
  assert.equal(streams[0].quality, "1080p");
});

// A TMDB season-0 special is its own MAL entry, while the parent show's MAL id
// would return episode 1 of the series. Resolve the special and play it.
test("plays a TMDB season-0 special through its own MAL entry", async () => {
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
                  { relationType: "SEQUEL", node: { id: 179930, format: "SPECIAL", episodes: 1, startDate: { year: 2025, month: 12, day: 26 } } }
                ]
              }
            }
          }
        })
    },
    { match: "arm.haglund.dev", response: () => json({ myanimelist: 59435 }) },
    { match: "/stream/mal/59435/1/sub", response: () => page(171665) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/winter/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams(209077, "tv", 0, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].quality, "1080p");
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/59435/1/sub")));
    assert.ok(!mock.calls.some((call) => call.url.includes("/stream/mal/52741/")));
  } finally {
    mock.restore();
  }
});

test("a season-0 special with no matching anime entry stays empty", async () => {
  const mock = mockFetch([
    { match: "themoviedb_id=209077", response: () => json({ mappings: {} }) }
  ]);

  try {
    assert.deepEqual(await getStreams(209077, "tv", 0, 1), []);
    assert.ok(!mock.calls.some((call) => call.url.includes("/stream/mal/")));
  } finally {
    mock.restore();
  }
});

// Lord of the Mysteries is a Chinese anime (donghua): TMDB original_language
// is "zh", so MegaPlay labels its audio "English" (the dub) and keeps English
// subtitles instead of forcing Japanese.
test("labels a Chinese anime as English with English subtitles", async () => {
  const mock = mockFetch([
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    { match: "themoviedb_id=232230", response: () => json({ mappings: { mal_id: 49818 } }) },
    { match: "/stream/mal/49818/1/dub", response: () => page(171665) },
    {
      match: "/stream/getSources",
      response: () =>
        sources("https://cdn.example/anime/winter/master.m3u8", [
          { file: "https://cdn.subs/eng.vtt", label: "English", kind: "captions" }
        ])
    },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams(232230, "anime", 1, 1);
    assert.equal(streams.length, 1);
    const [stream] = streams;
    assert.equal(stream.language, "English");
    assert.deepEqual(stream.subtitles.map((s) => s.language), ["en"]);
    assert.ok(mock.calls.some((call) => call.url.includes("/3/tv/232230")));
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/49818/1/dub")));
  } finally {
    mock.restore();
  }
});

// Catalogues that carry a donghua as a plain TV show never set the anime media
// type, but it still needs the English dub rather than the original audio.
test("plays the English dub for a donghua opened as a TV show", async () => {
  const mock = mockFetch([
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    { match: "themoviedb_id=232230", response: () => json({ mappings: { mal_id: 49818 } }) },
    { match: "/stream/mal/49818/1/dub", response: () => page(171665) },
    { match: "/stream/getSources", response: () => sources("https://cdn.example/anime/winter/master.m3u8") },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams(232230, "tv", 1, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].language, "English");
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/49818/1/dub")));
  } finally {
    mock.restore();
  }
});

// A Chinese anime without a dub for the episode still plays its subbed
// original audio instead of returning an empty row.
test("falls back to the sub stream when a Chinese anime has no dub", async () => {
  const mock = mockFetch([
    { match: "/3/tv/232230", response: () => json({ original_language: "zh" }) },
    { match: "themoviedb_id=232230", response: () => json({ mappings: { mal_id: 49818 } }) },
    { match: "/stream/mal/49818/1/dub", response: () => html("<html>no player</html>") },
    { match: "/stream/mal/49818/1/sub", response: () => page(171665) },
    {
      match: "/stream/getSources",
      response: () =>
        sources("https://cdn.example/anime/winter/master.m3u8", [
          { file: "https://cdn.subs/eng.vtt", label: "English", kind: "captions" }
        ])
    },
    { match: "master.m3u8", response: () => new Response(master, { status: 200 }) }
  ]);

  try {
    const streams = await getStreams(232230, "anime", 1, 1);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].language, "Original");
    assert.match(streams[0].name, /\(Sub\)/);
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/49818/1/dub")));
    assert.ok(mock.calls.some((call) => call.url.includes("/stream/mal/49818/1/sub")));
  } finally {
    mock.restore();
  }
});
