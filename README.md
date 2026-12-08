# Cinemax Save

Search-first front door for the Cinemax catalogue — the OmniSave design,
powered by the [Cinemax API](https://moviebox-pi-six.vercel.app). Free for
every visitor: no accounts, no sign-up, no API keys for visitors.

## How it works

- The site is a static single page (`webroot/`) in the OmniSave dark-teal design:
  hero + big search bar, 3 steps, Trending Searches, category cards, app + API cards,
  explainer, FAQ, footer — with all 33 Cinemax API endpoints wired
  (movies, sports incl. channels, live TV, music, novels, news, shorts).
- **Search only.** Visitors search and browse the catalogue. Trailers play
  in the browser (the API's `trailerUrl`, an MP4 on the provider CDN — it
  fetches fine, unlike the movie files). Everything else — streaming a full
  movie or episode, downloading a movie, a song, or a sports/live-TV stream —
  points the visitor to download the free Cinemax Android app
  (`releases/download/ui-v13/app-release.apk`).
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

- Movie files are handed to the app only — the provider's file host refuses
  browser downloads (it only accepts MovieBox's own referers). The Cinemax
  Android app downloads them fine on a phone.
- No paste-a-link YouTube/Instagram/TikTok downloaders (no API endpoint).
