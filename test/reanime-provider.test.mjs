import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function response(body, isJson) {
  return {
    ok: true,
    status: 200,
    text: async () => body,
    json: async () => (isJson ? body : JSON.parse(body))
  };
}

test("Reanime never falls back to another show's watch page for an episode", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = globalThis.TMDB_API_KEY;
  const calls = [];
  const searchHtml = [
    '<a href="/anime/black-clover-bad-season-2">bad</a>',
    '<a href="/anime/black-clover-season-2-pj578y">good</a>'
  ].join("");
  const wrongPage =
    'data:{anime:{anilist_id:111,mal_id:222,themoviedb_id:99999,external_seasons:{tmdb:2,tvdb:2},episodes_total:0}}';
  const goodPage =
    'data:{anime:{anilist_id:195604,mal_id:61967,themoviedb_id:73223,external_seasons:{tmdb:2,tvdb:2},episodes_total:0}}';

  globalThis.TMDB_API_KEY = "test-key";
  globalThis.fetch = async (url, options) => {
    const href = String(url);
    calls.push(href);
    if (href.includes("api.themoviedb.org/3/tv/73223?")) {
      return response({
        name: "Black Clover",
        original_name: "ブラッククローバー",
        original_language: "ja",
        seasons: [{ season_number: 1, episode_count: 170 }, { season_number: 2, episode_count: 26 }]
      }, true);
    }
    if (href.includes("api.themoviedb.org/3/tv/73223/alternative_titles")) return response({ results: [] }, true);
    if (href.includes("reanime.cz/search?q=")) return response(searchHtml, false);
    if (href.includes("reanime.cz/watch/black-clover-bad-season-2")) return response(wrongPage, false);
    if (href.includes("reanime.cz/watch/black-clover-season-2-pj578y")) return response(goodPage, false);
    if (href.includes("reanime.cz/api/flix/111/9")) {
      return response({ success: true, servers: [{ serverName: "HD-1", dataType: "sub", dataLink: "https://flixcloud.cc/e/wrong?v=1" }] }, true);
    }
    if (href.includes("reanime.cz/api/flix/195604/9")) {
      return response({ success: true, servers: [{ serverName: "HD-1", dataType: "sub", dataLink: "https://flixcloud.cc/e/good?v=1" }] }, true);
    }
    if (href === "https://flixcloud.cc/e/good?v=1" || href === "https://flixcloud.cc/e/wrong?v=1") {
      const name = href.includes("/e/good") ? "good" : "wrong";
      return response('data: [null,null,{type:"data",data:{url:"' + name + '",subtitles:[]}}]', false);
    }
    if (href.includes("enc-dec.app/api/dec-flixcloud?type=token")) {
      const body = JSON.parse(options.body);
      const name = String(body.data.url);
      return response({ status: 200, result: { token: "tok-" + name, context: { w_payload: "wp-" + name, name } } }, true);
    }
    if (href.includes("flixcloud.cc/api/m3u8/")) return response({ ok: true }, true);
    if (href.includes("enc-dec.app/api/dec-flixcloud?type=stream")) {
      const body = JSON.parse(options.body);
      const name = body.data.context.name;
      return response({ status: 200, result: { stream: "https://master/" + name, context: { w_payload: "wp-" + name } } }, true);
    }
    if (href.includes("enc-dec.app/api/parse-flixcloud")) {
      const name = href.includes("good") ? "good" : "wrong";
      const playlist = [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="jpn",NAME="Native",DEFAULT=YES,AUTOSELECT=YES,URI="https://' + name + 'audio.example/audio.m3u8"',
        "#EXT-X-STREAM-INF:BANDWIDTH=5184,RESOLUTION=1920x1080,AUDIO=\"audio\"",
        "https://" + name + "stream.example/video.m3u8"
      ].join("\n");
      return response(playlist, false);
    }
    throw new Error("unexpected fetch: " + href);
  };

  try {
    const reanime = require("../providers/reanime.js");
    const streams = await reanime.getStreams(73223, "tv", 2, 9);
    assert.equal(streams.length, 1);
    assert.ok(streams[0].url.includes("goodstream.example"), "must play Black Clover's own source");
    assert.ok(!streams[0].url.includes("wrongstream.example"));
    assert.ok(!calls.some((href) => href.includes("/api/flix/111/")));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete globalThis.TMDB_API_KEY;
    else globalThis.TMDB_API_KEY = originalKey;
  }
});
