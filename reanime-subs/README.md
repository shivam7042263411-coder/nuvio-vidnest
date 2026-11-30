# Reanime.cz Subtitles

ASS/SSA subtitles from [Reanime.cz](https://reanime.cz) for anime episodes, delivered to Nuvio as a Stremio subtitle addon.

## Why an addon and not a provider

Nuvio's JS plugin API is video-only: every `getStreams` result needs a video `url`, and an entry without one is dropped. Nuvio's subtitle-only path is the Stremio addon protocol (`/subtitles/{type}/{id}.json`), which it reads through `SubtitleRepository`. This folder is that addon.

## Run

```bash
node reanime-subs/index.js          # http://localhost:7000/manifest.json
PORT=8080 node reanime-subs/index.js
```

Node 18+ is required (global `fetch`). No dependencies.

## Install in Nuvio

Add `http://<host>:7000/manifest.json` as an addon. On a TV box pointing at your computer, use the computer's LAN IP, e.g. `http://192.168.1.20:7000/manifest.json`. To use it away from home, deploy the folder to any Node host (Render, Railway, Fly.io, a VPS).

## What it does

1. Reads the id Nuvio passes: `kitsu:11:45`, `mal:21:1161`, `anilist:176496:1`, `anidb:…`, `tmdb:127532:2:1`, `tvdb:…`, `tt21209876:2:1`.
2. Maps it to an AniList id with [ani.zip](https://api.ani.zip) (ARM as fallback), because Reanime's player endpoint is keyed by AniList id.
3. Asks Reanime: `GET /api/flix/<anilistId>/<episode>?mal=<malId>` and follows each `flixcloud.cc/e/<aid>` embed.
4. Returns only `.ass`/`.ssa` tracks. Reanime also lists `.srt` and `.sup`; those are dropped.

TMDB shows put every anime season behind one show id, while Reanime keys each season separately, so a season above 1 is walked through AniList's SEQUEL relations.

## Limits

- Reanime must carry the title. Nothing is returned for a show it does not host.
- Only English tracks are common on Reanime; other languages appear when the source file has them (detected from the track label).
- A multi-season show that AniList does not chain by SEQUEL relations may resolve to the wrong season.