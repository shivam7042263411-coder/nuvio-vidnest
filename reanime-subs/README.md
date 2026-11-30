# Reanime.cz Subtitles

ASS/SSA subtitles from [Reanime.cz](https://reanime.cz) for anime episodes, delivered to Nuvio as a Stremio subtitle addon.

## Why an addon and not a provider

Nuvio's JS plugin API is video-only: every `getStreams` result needs a video `url`, and an entry without one is dropped. Nuvio's subtitle-only path is the Stremio addon protocol (`/subtitles/{type}/{id}.json`), which it reads through `SubtitleRepository`. This folder is that addon.

## Install with no device running

Deploy the folder to a free serverless host. The code is a standard `fetch` handler, so it runs on Cloudflare Workers and Deno Deploy unchanged.

### Cloudflare Workers (recommended, free, permanent URL)

1. The repo is already on GitHub (`shivam7042263411-coder/nuvio-vidnest`).
2. Cloudflare dashboard → **Workers & Pages** → **Create** → **Workers** → **Connect to Git**.
3. Select the `nuvio-vidnest` repo.
4. Set **Root directory** to `reanime-subs`.
5. Leave the build command empty; set the deploy command to `npx wrangler deploy`.
6. Deploy. The URL is `https://reanime-subs.<your-subdomain>.workers.dev`.

Then add this in Nuvio → Addons:

```
https://reanime-subs.<your-subdomain>.workers.dev/manifest.json
```

`wrangler.toml` is already in this folder, so no extra config is needed.

### Deno Deploy (alternative)

1. [dash.deno.com](https://dash.deno.com) → **New Project** → **Deploy from GitHub**.
2. Pick the repo and set the entrypoint to `reanime-subs/worker.js`.
3. Deploy and add `https://<project>.deno.dev/manifest.json` in Nuvio.

## Run locally

```bash
node reanime-subs/index.js          # http://localhost:7000/manifest.json
PORT=8080 node reanime-subs/index.js
```

Node 18+ is required (global `fetch`). No dependencies.

On a TV box pointing at your computer, use the computer's LAN IP, e.g. `http://192.168.1.20:7000/manifest.json`. Note macOS reserves port 7000 for AirPlay; use `PORT=7077` if it is taken.

## What it does

1. Reads the id Nuvio passes: `kitsu:11:45`, `mal:21:1161`, `anilist:176496:1`, `anidb:…`, `tmdb:127532:2:1`, `tvdb:…`, `tt21209876:2:1`.
2. Maps it to an AniList id with [ani.zip](https://api.ani.zip) (ARM as fallback), because Reanime's player endpoint is keyed by AniList id.
3. Asks Reanime: `GET /api/flix/<anilistId>/<episode>?mal=<malId>` and follows each `flixcloud.cc/e/<aid>` embed.
4. Returns only English `.ass`/`.ssa` **full-dialogue** tracks, with Reanime's `default:true` track first. Reanime also lists `.srt`/`.sup`, other languages, and signs-only/forced/honorific tracks; those are dropped because a player that auto-picks one shows only OP/ED text at odd moments — which reads as "out of sync".
5. Serves each file through `/sub/<encoded>.ass`, which rewrites its geometry so every stream looks identical (see below).

TMDB shows put every anime season behind one show id, while Reanime keys each season separately, so a season above 1 is walked through AniList's SEQUEL relations.

## Fixed size, position, font and style

Releases bake their own resolution, font, size and per-line `\pos` into each `.ass`, so without help the same episode renders at a different height, size and typeface on every stream. `normalize.js` rewrites **dialogue** to one fixed look, measured against `PlayResY` so it is resolution independent:

| Setting | Value at 1080p | Meaning |
|---|---|---|
| Position | `MarginV 60` | bottom-anchored, same as SubsPlease |
| Size | `Fontsize 80` | SubsPlease is ~72; nudged up for TV viewing |
| Font | `Roboto` | the Android TV system font Nuvio's mpv path uses |
| Style | white, black outline 3, bold | consistent across releases |

Per-line font, colour, border and shadow tags are stripped from dialogue so the fixed look wins; emphasis (`\b` / `\i`), karaoke timing and fades are kept. Signs, OP/ED and on-screen text are left untouched — they are pinned to picture elements. Drawings (`\p`) are also skipped.

**Font caveat:** the source files do not embed their fonts (they name `Gandhi Sans`, `IM FELL English`, …), so any name the TV does not have silently falls back to the player's default. `Roboto` is the only name guaranteed to resolve on Android TV. To use a custom font reliably, import it in Nuvio's subtitle font settings and turn `Customize ASS/SSA styling` on — but that override also takes back position control.

To change any of it, edit these two objects at the top of `normalize.js` and redeploy:

```js
export const GEOMETRY = {
  fontRatio: 80 / 1080,   // bigger number = bigger text
  marginRatio: 60 / 1080  // bigger number = higher up the screen
};

export const DIALOGUE_STYLE = {
  Fontname: "Roboto",
  Bold: "-1",             // "-1" bold, "0" normal
  Italic: "0",
  PrimaryColour: "&H00FFFFFF",   // white text
  OutlineColour: "&H00000000",   // black outline
  BackColour: "&H80000000",      // shadow
  BorderStyle: "1",
  Outline: "3",           // border thickness
  Shadow: "0",
  Spacing: "0"
};
```

Set any key to `null` to keep whatever the release shipped for that field.

## Files

- `core.js` — protocol logic and the fetch handler
- `normalize.js` — fixed dialogue geometry (position/size), signs untouched
- `index.js` — Node adapter (`node:http`)
- `worker.js` — Cloudflare Workers / Deno Deploy entry
- `wrangler.toml` — Cloudflare config

## Limits

- Reanime must carry the title. Nothing is returned for a show it does not host.
- Only English tracks are returned. Reanime marks the canonical full track `default:true`; it is listed first.
- A small constant offset can still appear when Reanime's subtitle release differs from the video release you play (TV vs BluRay, different encode). Several English entries are returned when Reanime has them, so try the next one — the mismatched release is the cause, not the addon.
- A multi-season show that AniList does not chain by SEQUEL relations may resolve to the wrong season.