# Spec: Reanime subs addon — source hardening & extra source

## Objective
Harden the Reanime subtitle addon so subtitles are correct, complete, and safe across all anime, and add a second subtitle source (SubtitleCat) because Reanime alone is "weak on sources."

## Capability map

| Module id | Responsibility | Depends on |
|---|---|---|
| honorifics-fix | Filter `honorifics` (plural) + remove signs-only fallback; strict English full-dialogue only | — |
| subtitlecat-source | New SubtitleCat source: HTML search → release page → English `.srt` → convert via existing `srtToAss` | /sub/ host allowlist |
| sub-edge-cache | Cache `/sub/` normalized+styled responses at edge 24 h keyed by upstream+shift+rate | — |
| hls-proxy-close | Restrict `/hls/pl?u=` to flixcloud hosts (close open proxy) | — |
| health-info | `/health` returns version, sources configured, SubDL key present (boolean) | — |

Build order: honorifics-fix → subtitlecat-source → sub-edge-cache → hls-proxy-close → health-info. Independent modules can be tested separately.

## Success criteria (testable)
- `PARTIAL_TRACK` and `reanime.js SUBTITLE_SIGN` match `honorifics` (plural) as well as `honorific`; the addon returns `[]` when only signs exist (the plugin keeps its labelled signs-only fallback).
- SubtitleCat: listing returns `SubtitleCat · English (<release>)` tracks ending `.ass` (served via `/sub/`); a show with only non-English releases returns `[]`.
- `/sub/<encoded>.ass?shift=&rate=` response is edge-cached: repeat request returns cached body without refetching upstream (verified via mock `caches.default`).
- `/hls/pl?u=https://evil.example/playlist.m3u8` returns 400; flixcloud URLs still work.
- `/health` returns `{ ok, addon, version, sources: { reanime, subdl, subtitlecat }, subdlConfigured: boolean }`.
- `node --test` green (130+ tests), `node --check` clean.

## Boundaries
- Always: run `node --check` and `node --test` before commit; keep English full-dialogue only; never commit secrets.
- Ask first: adding npm dependencies, changing `wrangler.toml`, changing cache TTLs.
- Never: fall back to a previous season's subtitles; serve signs/forced/honorific as a full track (the plugin's last-resort signs track stays clearly labelled); expose SubDL API key in responses.

## Open questions
- None: SubtitleCat order is after SubDL (Reanime → SubDL → SubtitleCat) to keep .ass native tracks first.
