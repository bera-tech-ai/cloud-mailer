# Cinemax Web

Full Cinemax in the browser — https://cinemax-save.vercel.app

Movies and series with **full playback and downloads** (not just trailers),
live football: Sports > Today is one flat chronological list of ALL matches
(every country/league — Spain, Portugal, Turkey, Saudi… — with
country • league on each card, like Betika), a separate Countries
accordion browse, date navigation, standings, match
centre (events/lineups/stats/H2H), match streams, sports TV channels and
Kenyan live TV. Premium dark, mobile-first design with bottom navigation,
flat match cards, country/league filters and skeleton loading. The free Android app (latest **v1.3.30**, always served
from `releases/latest`) is promoted in the header, hero and footer.

## Data sources

- **Primary: Bera API** (`https://api.beratech.loc.cc`) Movies + Sports.
  `server.js` proxies same-origin `/api/bera?path=/api/movies/...` and
  `/api/sports/...`, injecting the premium admin key from env
  `BERA_API_KEY` server-side — the browser never sees it. Movie
  play/download bytes pass through `/api/stream?path=/api/movies/play|download/...`
  (Range forwarded for downloads). Without `BERA_API_KEY`, the Bera API
  try-it test key (50 requests/day) is used.
- **Sports fallback catalogue:** if the Bera key is rejected, Sports Today
  uses `/api/sports-fallback/categories` (same grouped shape, 56 countries /
  90 leagues) plus fallback standings/news, so all of today's matches
  still list; it switches back to Bera API automatically when the key works.
- **Fallback: Cinemax API** (`https://moviebox-pi-six.vercel.app`), proxied
  at `/api/v1/*` with env `CX_API_KEY`. The frontend falls back to it
  automatically if Bera API rejects the key, so full playback keeps
  working, and switches back to Bera API as soon as the key works.
  `/api/source` reports the configured mode.
- Share landing pages `/title/<subjectId>` and `/drama/<seriesId>/<episode>`
  keep their Open Graph cards and `cinemax://` deep links (detail fetched
  from Bera API first, Cinemax API fallback).
- `/proxy?url=` is a media proxy restricted to the provider CDNs
  (hakunaymatata/aoneroom) for HLS/MP4 playback fallback.
- Admin login (`admin.html`) authenticates against the Cinemax API and
  checks `is_admin`.

## Run

```
BERA_API_KEY=<premium admin key> CX_API_KEY=<cinemax admin key> node server.js
```

Listens on `0.0.0.0:$PORT` (default 3000). Deployed on Vercel
(`cinemax-save` project, `api/index.js` serverless entry); keys live only
in deployment env vars — never in this repo.

## Honest limits

- Match streams appear at kick-off and are never guaranteed for a
  specific match; live channels are the fallback.
- The provider movie CDN rate-limits datacenter IPs, so legacy playback
  streams direct from the viewer's connection first, proxy second.
- Bera API play bytes are MPEG-TS (played via mpegts.js); full-episode
  downloads may hit serverless time limits — Range resume is supported.
