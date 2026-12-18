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
2. Maps it to an AniList id with [ani.zip](https://api.ani.zip) (ARM as fallback), because Reanime's player endpoint is keyed by AniList id. TMDB show seasons use the anime-lists season table first, then ani.zip by AniDB id.
3. Asks Reanime: `GET /api/flix/<anilistId>/<episode>?mal=<malId>` and follows each `flixcloud.cc/e/<aid>` embed.
4. Returns every working English `.ass`/`.ssa` track, full-dialogue tracks first (Reanime's `default:true` track ahead of the rest), then standalone partial ASS/SSA tracks and full English `.srt` tracks converted to ASS with the same fixed style. Matching signs/songs/forced/honorific companion tracks are merged into their release's full track (duplicate cues are skipped) so one track carries dialogue + signs + honorifics; a partial track is only listed alone when no full track can take it. Files that return 404/410 on every subtitle host are dropped so selecting a track always finds subtitles. `.sup`, other languages, and non-dialogue `.srt` tracks are not served.
5. Serves each file through `/sub/<encoded>.ass` (Reanime) or `/subdl/<id>.ass` (SubDL), which rewrite its geometry so every stream looks identical (see below).

TMDB shows put every anime season behind one show id, while Reanime keys each season separately. TMDB requests map show + season through the anime-lists season table to an AniDB id, then ani.zip to AniList — ani.zip's TMDB lookup can otherwise pick a sibling entry sharing that id (Black Clover's TMDB id points at its OVA). When the table has no unique row, seasons above 1 are walked through Kitsu's sequel relations (AniList blocks Workers' egress with a 403). If the season cannot be resolved, nothing is returned rather than season 1's subtitles, which would play at the wrong episode.

## Fixed size, position, font and style

Releases bake their own resolution, font, size and per-line `\pos` into each `.ass`, so without help the same episode renders at a different height, size and typeface on every stream. `normalize.js` rewrites **dialogue** to one fixed look, measured against `PlayResY` so it is resolution independent:

| Setting | Value at 1080p | Meaning |
|---|---|---|
| Position | `MarginV 60` | bottom-anchored, same as the releases |
| Size | `Fontsize 80` | the releases use 72–78; nudged up for TV viewing |
| Font | `Gandhi Sans` (embedded) | the face the releases are styled in |
| Style | white, black outline 4, bold, no shadow | same as the releases |

Per-line font, colour, border and shadow tags are stripped from dialogue so the fixed look wins; emphasis (`\b` / `\i`), karaoke timing and fades are kept. Signs, OP/ED and on-screen text are left untouched — they are pinned to picture elements. Drawings (`\p`) are also skipped.

**The font ships with the track.** The source files only *name* `Gandhi Sans`; they do not carry it, so a device without it silently substituted another face. `font.js` embeds the real OTF in the `[Fonts]` section of every normalized file, in the same encoding Aegisub uses, so dialogue renders identically on a TV, a phone and a desktop. It adds ~140 KB to each track once, and the response is cached for 24h. The font licence allows redistribution and embedding. mpv/libass use embedded fonts by default (`--use-embedded-fonts`), and Nuvio leaves `sub-ass-override` at `no`, so nothing overrides the embedded style.

Nuvio's `Customize ASS/SSA styling` must stay **off** — turning it on forces its own font, size and margins over the embedded style.

To change any of it, edit these two objects at the top of `normalize.js` and redeploy:

```js
export const GEOMETRY = {
  fontRatio: 80 / 1080,   // bigger number = bigger text
  marginRatio: 60 / 1080  // bigger number = higher up the screen
};

export const DIALOGUE_STYLE = {
  Fontname: "Gandhi Sans",
  Bold: "-1",             // "-1" bold, "0" normal
  Italic: "0",
  PrimaryColour: "&H00FFFFFF",   // white text
  OutlineColour: "&H00000000",   // black outline
  BackColour: "&H80000000",      // shadow colour (unused: Shadow is 0)
  BorderStyle: "1",
  Outline: "4",           // border thickness
  Shadow: "0",
  Spacing: "0"
};
```

Set any key to `null` to keep whatever the release shipped for that field. `Fontname` must stay `Gandhi Sans` while the embedded face is the only one shipped; any other name falls back to the device default, which is the old inconsistency.

## Using the fixer with other .ass sources

`/sub/` is not Reanime-specific — it fetches any `.ass`/`.ssa`/`.srt` URL, rewrites the dialogue style and embeds the font. Any provider (yours or a third party's) can use it as a shared styler:

```
https://<this-worker>/sub/<encodeURIComponent("https://their.cdn/ep1.ass")>.ass
```

Query strings survive (`.../ep1.ass?token=abc` works), and `.ssa` is handled the same way. Two things to know:

- **The source host must be allowed.** `SUBTITLE_HOSTS` in `core.js` lists them (subdomains are covered). Add the host, redeploy, done — this is the only edit needed per provider.
- **Reanime's subtitle host can lag its CDN.** The embed has advertised `lostdreamland.cc` while the files were only on the `fetchN.subtites4you.com` mirrors; `/sub/` retries the same path on `fetch2`, `fetch1`, and `fetch3` before failing, so a host swap does not take the tracks down.
- **ASS, SSA and SRT.** ASS/SSA keep their signs and are restyled. SRT is converted to ASS first (inline `<i>`/`<b>` become ASS tags, position tags are dropped) so it gets the same fixed dialogue look. `.sup` and image formats are not converted.

If a provider's track is already styled differently per release, this is what makes it look the same as the rest.

## Playing with a different video source

A subtitle file is timed to one video. Three things differ between releases, and
only two of them can be corrected arithmetically:

| What differs | Symptom | Fix |
|---|---|---|
| Release/encoder, same cut | every line is early or late by the same amount | `?shift=<seconds>` |
| Framerate (25 vs 23.976) | starts fine, drifts further apart as the episode runs | `?rate=<factor>` |
| Different cut (recap, missing preview, TV vs BD) | cues fit in one scene and not the next | none — use the subs that match the video |

Both parameters go on the `/sub/` URL and are applied before the file is sent:

```
/sub/<encoded>.ass?shift=1.5          # everything 1.5s later
/sub/<encoded>.ass?shift=-0.8         # everything 0.8s earlier
/sub/<encoded>.ass?rate=1.0427        # stretch a 23.976 fps track onto a 25 fps print
/sub/<encoded>.ass?rate=1.0427&shift=0.4
```

`rate` is the ratio of the video's timeline to the file's (25 / 23.976 = 1.0427
for PAL-speedup anime, or 23.976 / 25 = 0.959 for the reverse). Any player that
lets you type a subtitle URL can use this, and the streaming plugin can append it
to the URL it builds. Nothing is guessed: without the parameters the file is
returned exactly as timed.

If the mismatch is a different cut, no offset can fix it — that is what the
player's own delay control and, in the end, matched subs are for.

## Sources and labels

Every track is labelled with where it came from:

```
Reanime · English (Dialogue@Kaizoku)
Reanime · English (Full Subtitles [9volt])
Reanime · English (English Full Subs (Disney Restyled))
SubDL · English (Jujutsu Kaisen - 01 [1080p])
```

The part after `·` is the source's own track name, which usually names the group
that timed it (`Kaizoku`, `9volt`, `EMBER`) or the platform it was restyled from.
That matters in practice: a Disney-restyled track is timed to the English dub,
a group track to the Japanese audio.

Reanime tracks come first: they are the ones matched to Reanime's own video, so
the player still auto-picks the track that lines up. SubDL tracks are user
uploads from other releases and are listed after them.

### SubDL

Enabled by setting the `SUBDL_API_KEY` secret (free key from `subdl.com`). It is
never committed or sent to the player: searches happen inside the Worker and the
key stays in the request to SubDL.

```
npx wrangler secret put SUBDL_API_KEY
```

Only uploads whose name states `.ass`/`.ssa` are listed; `.srt` and unnamed
`.zip` rows are skipped. That is a deliberate trade-off: `dl.subdl.com` allows
about 50 downloads per 8 hours, so an upload is never downloaded just to find
out what is inside. Season packs are skipped as well — unpacking "the first
file" could be a different episode. The finished track is cached at the edge
for 24 h, so replaying an episode does not spend another download. When the
host does answer `429`, its `retry-after` is remembered and SubDL tracks are
hidden until then instead of being listed and failing.

`/subdl/<id>.ass` then downloads that upload, unpacks its first `.ass`/`.ssa`,
and runs it through the same normalizer and font embedder as everything else.
Both routes refuse a body that is not an ASS script (an HTML error page, a
stale link), so the player is never handed a track that renders nothing. A
dialogue-only upload with no `[Script Info]`/styles is repaired by supplying
just those two sections; everything else is left as authored.

Without the secret the source contributes nothing — no key, no extra request.

Other archives were checked, not assumed:

| Candidate | Result |
|---|---|
| OpenSubtitles | API key searches, but `/download` and `/login` return `403 "You cannot consume this service"`; legacy `dl.opensubtitles.org` serves a bot challenge |
| AniList GraphQL (titles) | `403` from Worker IPs |
| Kitsunekko (Japanese `.ass`) | serves a challenge to Worker IPs |
| Jimaku (Japanese) | `401` without an API key |
| Consumet / Anify / amvstr (anime APIs) | gone (451 / dead / spam domain) |
| AnimeTosho | lists torrents, hosts no subtitle files |
| jsDelivr mirror of Kitsunekko | `403` (repository too large) |
| AnimePahe, HiAnime, AnimeKai | `.vtt` inside the stream, or behind a challenge |

To add another source, write a resolver that returns `{ url, lang, label }`,
prefix the label with the source name, and route its downloads through a Worker
path like `/subdl/` so the key never reaches the player.

## Files

- `core.js` — protocol logic, the fetch handler, the Reanime/SubDL sources and the subtitle-host allowlist
- `normalize.js` — fixed dialogue geometry (position/size), signs untouched
- `font.js` — the embedded dialogue font (Gandhi Sans)
- `index.js` — Node adapter (`node:http`)
- `worker.js` — Cloudflare Workers / Deno Deploy entry
- `wrangler.toml` — Cloudflare config

## Limits

- Reanime must carry the title. Nothing is returned for a show it does not host.
- Only English tracks are returned. Reanime marks the canonical full track `default:true`; full-dialogue `.ass`/`.ssa` tracks are listed first, with matching signs/forced/honorific companions merged into them. Standalone partial tracks appear only when no full track can absorb them, and full English `.srt` tracks are converted to ASS.
- SubDL uploads are `.ass`/`.ssa` only. Every matching upload for the episode is listed (up to the host's download quota when served).
- SubDL rows named only `.zip` are not listed: checking them would cost one of the ~50 downloads per 8 hours that the host allows.
- A small constant offset can still appear when Reanime's subtitle release differs from the video release you play (TV vs BluRay, different encode). Several English entries are returned when Reanime has them, so try the next one — the mismatched release is the cause, not the addon.
- A multi-season show whose season is missing from the anime-lists table and is not chained by Kitsu sequel relations returns no tracks rather than another season's subtitles.