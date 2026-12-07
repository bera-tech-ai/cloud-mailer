# Cinemax Save

Free movie, music and sports downloader website — the OmniSave design, powered by the
[Cinemax API](https://moviebox-pi-six.vercel.app). Free for every visitor: no accounts,
no sign-up, no API keys for visitors.

## How it works

- The site is a static single page (`webroot/`) in the OmniSave dark-teal design:
  hero + big search bar, 3 steps, Trending Searches, category cards, app + API cards,
  quality explainer, FAQ, footer — with all 33 Cinemax API endpoints wired
  (movies incl. download, sports incl. channels, live TV, music incl. download,
  novels, news, shorts).
- `server.js` (zero dependencies) serves the site and proxies same-origin
  `/api/v1/*` to the Cinemax API, injecting the server-side admin key
  (`CX_API_KEY` env var) as the `x-api-key` header. The browser never sees
  the key. Only `/api/v1/*` paths are forwarded.
- Admin login (`admin.html`) authenticates live against the API's
  `/api/auth/login` and checks `is_admin`; it shows key plan (Owner),
  requests used today and total requests served. No user accounts anywhere.

## Run

```
CX_API_KEY=<admin key> API_BASE=https://moviebox-pi-six.vercel.app node server.js
```

Listens on `0.0.0.0:$PORT` (default 3000). Deployed on BeraHost; the key lives
only in the deployment's env vars — never in this repo.

## Honest limits

- Movie downloads are 360p/480p + subtitles (what the API returns).
- No paste-a-link YouTube/Instagram/TikTok downloaders (no API endpoint).
- Movie files are handed over as direct download links only — the provider's
  file host refuses browser playback. Live sports and live TV do play in the
  browser.
