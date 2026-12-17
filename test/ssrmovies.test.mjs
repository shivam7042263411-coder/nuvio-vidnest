import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { getStreams } = require("../providers/ssrmovies.js");

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function html(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

function mockFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, options });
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

test("picks only the requested episode from a multi-episode reality show post", async () => {
  const post = {
    id: 131584,
    title: { rendered: "Bigg Boss 2026 S20 1080p 720p 480p WEB-DL x264 [Ep 102 ADDED]" },
    link: "https://site7.ssrmovies.page/bigg-boss-2026-s20/",
    categories: [2],
    content: {
      rendered: `
        <h3>Episode 102 – 16th December 2026</h3>
        <a href="https://secure.linkszilla.top/view/ep102-1080">Watch &amp; Download in 1080p - 1.2GB</a>
        <a href="https://secure.linkszilla.top/view/ep102-720">Watch &amp; Download in 720p - 738MB</a>
        <h3>Episode 103 – 17th December 2026</h3>
        <a href="https://secure.linkszilla.top/view/ep103-1080">Watch &amp; Download in 1080p - 1.2GB</a>
      `
    }
  };

  const mock = mockFetch([
    {
      match: "/3/tv/11436?",
      response: () =>
        json({
          name: "Bigg Boss",
          original_name: "Bigg Boss",
          seasons: [{ season_number: 20, air_date: "2026-09-06" }]
        })
    },
    { match: "/3/tv/11436/alternative_titles", response: () => json({ results: [] }) },
    {
      match: "/3/tv/11436/season/20",
      response: () =>
        json({
          air_date: "2026-09-06",
          episodes: [{ episode_number: 102, air_date: "2026-12-16" }]
        })
    },
    { match: "/wp-json/wp/v2/posts?search=", response: () => json([post]) },
    { match: "/wp-json/wp/v2/posts?include=131584", response: () => json([post]) },
    {
      match: "secure.linkszilla.top/view/ep102-1080",
      response: () =>
        html(
          '<a href="https://hubcloud.mov/drive/abc123">HubCloud</a>' +
            '<a href="https://new12.gdflix.io/file/xyz789">GDFlix</a>'
        )
    },
    {
      match: "secure.linkszilla.top/view/ep102-720",
      response: () => html('<a href="https://pixeldrain.com/u/abc123">Pixeldrain</a>')
    },
    {
      match: "hubcloud.mov/drive/abc123",
      response: () =>
        html('<a href="https://gamerxyt.com/hubcloud.php?host=hubcloud&amp;id=abc123&amp;token=t">Download</a>')
    },
    {
      match: "gamerxyt.com/hubcloud.php",
      response: () =>
        html(
          'const link = "https://701ab.r2.cloudflarestorage.com/hub/Bigg%20Boss.mkv?sig=abc&amp;x=1";'
        )
    }
  ]);

  try {
    const streams = await getStreams("tmdb:11436", "series", 20, 102);
    assert.deepEqual(
      streams.map((s) => s.quality),
      ["1080p", "720p"]
    );
    assert.equal(
      streams[0].url,
      "https://701ab.r2.cloudflarestorage.com/hub/Bigg%20Boss.mkv?sig=abc&x=1"
    );
    assert.equal(streams[1].url, "https://pixeldrain.com/api/file/abc123");
    assert.equal(streams[0].name, "SSR Movies • 1080p • 1.2GB • Bigg Boss S20E102");
    assert.equal(streams[0].provider, "ssrmovies");
    assert.equal(streams[0].headers["User-Agent"].includes("Chrome/"), true);
    assert.ok(
      !mock.calls.some((call) => call.url.includes("ep103")),
      "links from a different episode must never be opened"
    );
  } finally {
    mock.restore();
  }
});

test("matches a movie whose site title adds a subtitle, and falls through failed 4K", async () => {
  const post = {
    id: 127449,
    title: { rendered: "Dhurandhar The Revenge 2026 NF Hindi (ORG 5.1) 4K 1080p 720p 480p WEB-DL x264 ESubs" },
    link: "https://site7.ssrmovies.page/dhurandhar-the-revenge-2026-nf-hindi-org-5-1/",
    categories: [3],
    content: {
      rendered: `
        <a href="https://secure.linkszilla.top/view/m4k">Download in 4K (x264) Ultra HD - 11.8GB</a>
        <a href="https://secure.linkszilla.top/view/m1080">Watch &amp; Download in 1080p - 4.4GB</a>
      `
    }
  };

  const mock = mockFetch([
    {
      match: "/3/movie/1291608?",
      response: () =>
        json({ title: "Dhurandhar", original_title: "Dhurandhar", release_date: "2025-12-05" })
    },
    { match: "/3/movie/1291608/alternative_titles", response: () => json({ titles: [] }) },
    { match: "/wp-json/wp/v2/posts?search=", response: () => json([post]) },
    { match: "/wp-json/wp/v2/posts?include=127449", response: () => json([post]) },
    {
      match: "secure.linkszilla.top/view/m4k",
      response: () => html('<a href="https://dl.direct-cloud.top/d/only4k">Direct Cloud</a>')
    },
    {
      match: "secure.linkszilla.top/view/m1080",
      response: () => html('<a href="https://new12.gdflix.io/file/AbC123">GDFlix</a>')
    },
    {
      match: "new12.gdflix.io/mfile/AbC123",
      response: () => json({ url: "https://video-downloads.googleusercontent.com/dhurandhar-1080" })
    }
  ]);

  try {
    const streams = await getStreams(1291608, "movie");
    assert.equal(streams.length, 1);
    assert.equal(streams[0].quality, "1080p");
    assert.equal(streams[0].url, "https://video-downloads.googleusercontent.com/dhurandhar-1080");
    assert.equal(streams[0].name, "SSR Movies • 1080p • 4.4GB • Dhurandhar (2025)");
    assert.ok(
      mock.calls.some((call) => call.url.includes("search=Dhurandhar%202025")),
      "the short TMDB title plus year must find the subtitle-titled post"
    );
  } finally {
    mock.restore();
  }
});

test("matches the dated single-episode post for the requested air date", async () => {
  const post = {
    id: 106325,
    title: { rendered: "Khatron Ke Khiladi S14 21st September 2024 720p 480p WEB-DL x264" },
    link: "https://site7.ssrmovies.page/khatron-ke-khiladi-s14-21st-september-2024-720p-480p-web-dl-x264/",
    categories: [2],
    content: {
      rendered: `
        <a href="https://secure.linkszilla.top/view/kkk14-720">Watch &amp; Download in 720p - 776MB</a>
      `
    }
  };

  const mock = mockFetch([
    {
      match: "/3/tv/85518?",
      response: () =>
        json({
          name: "Fear Factor: Khatron Ke Khiladi",
          original_name: "Fear Factor: Khatron Ke Khiladi",
          seasons: [{ season_number: 14, air_date: "2024-07-27" }]
        })
    },
    { match: "/3/tv/85518/alternative_titles", response: () => json({ results: [] }) },
    {
      match: "/3/tv/85518/season/14",
      response: () =>
        json({
          air_date: "2024-07-27",
          episodes: [{ episode_number: 16, air_date: "2024-09-21" }]
        })
    },
    { match: "/wp-json/wp/v2/posts?search=", response: () => json([post]) },
    { match: "/wp-json/wp/v2/posts?include=106325", response: () => json([post]) },
    {
      match: "secure.linkszilla.top/view/kkk14-720",
      response: () => html('<a href="https://pixeldrain.com/u/kkk14">Pixeldrain</a>')
    }
  ]);

  try {
    const streams = await getStreams(85518, "tv", 14, 16);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].quality, "720p");
    assert.equal(streams[0].url, "https://pixeldrain.com/api/file/kkk14");
  } finally {
    mock.restore();
  }
});

test("rejects posts for a different season, air date or episode", async () => {
  const wrongDatePost = {
    id: 106324,
    title: { rendered: "Khatron Ke Khiladi S14 20th September 2024 720p 480p WEB-DL x264" },
    link: "https://site7.ssrmovies.page/kkk-wrong-date/",
    categories: [2],
    content: { rendered: '<a href="https://secure.linkszilla.top/view/wrong-date">720p</a>' }
  };
  const wrongSeasonPost = {
    id: 130305,
    title: { rendered: "Khatron Ke Khiladi 2026 S15 1080p 720p 480p WEB-DL x264 [Ep 20 ADDED]" },
    link: "https://site7.ssrmovies.page/khatron-ke-khiladi-2026-s15/",
    categories: [2],
    content: { rendered: '<a href="https://secure.linkszilla.top/view/wrong-season">1080p</a>' }
  };

  const mock = mockFetch([
    {
      match: "/3/tv/85518?",
      response: () =>
        json({
          name: "Fear Factor: Khatron Ke Khiladi",
          original_name: "Fear Factor: Khatron Ke Khiladi",
          seasons: [{ season_number: 14, air_date: "2024-07-27" }]
        })
    },
    { match: "/3/tv/85518/alternative_titles", response: () => json({ results: [] }) },
    {
      match: "/3/tv/85518/season/14",
      response: () =>
        json({
          air_date: "2024-07-27",
          episodes: [{ episode_number: 16, air_date: "2024-09-21" }]
        })
    },
    {
      match: "/wp-json/wp/v2/posts?search=",
      response: () => json([wrongDatePost, wrongSeasonPost])
    }
  ]);

  try {
    const streams = await getStreams(85518, "tv", 14, 16);
    assert.deepEqual(streams, []);
    assert.ok(
      !mock.calls.some((call) => call.url.includes("linkszilla")),
      "a wrong date or season must not open any download links"
    );
  } finally {
    mock.restore();
  }
});
