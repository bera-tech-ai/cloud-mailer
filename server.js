"use strict";
// Cinemax — zero-dependency server.
// - Serves the static site from webroot/ (never a folder named public/,
//   or BeraHost treats the deployment as static-only).
// - Primary data source: Bera API (https://api.beratech.loc.cc) Movies +
//   Sports, proxied same-origin at /api/bera?path=/api/movies/... with the
//   premium admin key from env BERA_API_KEY injected server-side. The
//   browser never sees the key. Without BERA_API_KEY the Bera API try-it
//   test key (50/day) is used. Movie play/download bytes pass through
//   /api/stream?path=/api/movies/play|download/... (Range for downloads).
// - Fallback data source: the Cinemax API, proxied at /api/v1/* with the
//   server-side admin key (CX_API_KEY). The frontend falls back to it
//   automatically if Bera API rejects the key, so full playback keeps
//   working; it switches back to Bera API as soon as the key works.
// - /api/admin/login + /api/admin/stats: Bera-only admin login against
//   the API's /api/auth/login (checks is_admin), session in memory.
// - /drama/<seriesId>/<episode>: share landing page for Drama episodes
//   (Open Graph preview card + cinemax:// deep link + APK download).
// - /title/<subjectId> (alias /movie/<subjectId>): same share landing
//   for movies/series, deep-linking to cinemax://movie/<subjectId>.
// - /proxy: media proxy for the provider CDNs (hakunaymatata/aoneroom),
//   so HLS sport/live-TV streams can play in the browser player.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const API_BASE = (process.env.API_BASE || "https://moviebox-pi-six.vercel.app").replace(/\/$/, "");
const CX_API_KEY = process.env.CX_API_KEY || "";
// Server-side calls go direct to the Vercel origin: the Cloudflare Worker
// proxy 502s on slow HLS playlist resolves (~11s). Public buyer domain unchanged.
const BERA_API = (process.env.BERA_API_BASE || "https://bera-api.vercel.app").replace(/\/$/, "");
const BERA_API_KEY = String(process.env.BERA_API_KEY || "").trim();
const ROOT = path.join(__dirname, "webroot");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json" };

const sessions = new Map(); // token -> { apiToken, name, expires }

function readBody(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => { buf += c; if (buf.length > 20000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(buf || "{}")); } catch { resolve({}); } });
  });
}
function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function sessionFrom(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)cx_admin=([a-f0-9]{64})/);
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s || s.expires < Date.now()) { sessions.delete(m[1]); return null; }
  return s;
}
async function apiCall(path, { method = "GET", body = null, token = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const r = await fetch(API_BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

// --- /api/v1/* proxy: server key injected, browser never sees it ---
const v1Cache = new Map(); // playback lookups are slow upstream (~14s cold); cache 30min
async function proxyV1(req, res) {
  if (!CX_API_KEY) return sendJson(res, 503, { success: false, code: 503, message: "API key is not configured on this server yet." });
  const target = API_BASE + req.url.replace(/^\/api\/v1/, "/api/v1");
  const cacheable = req.url.includes("/movies/playback");
  const hit = cacheable && v1Cache.get(target);
  if (hit && Date.now() - hit.t < 1800000) {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, max-age=600", "x-playback-cache": "hit" });
    return res.end(hit.text);
  }
  try {
    const up = await fetch(target, { headers: { "x-api-key": CX_API_KEY, Accept: "application/json" } });
    const text = await up.text();
    if (cacheable && up.ok) { v1Cache.set(target, { t: Date.now(), text }); if (v1Cache.size > 200) v1Cache.delete(v1Cache.keys().next().value); }
    res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": cacheable && up.ok ? "private, max-age=600" : "no-store" });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { success: false, code: 502, message: "The API did not answer. Please try again." });
  }
}

// --- Bera API proxy: premium admin key injected server-side ---
// /api/bera?path=/api/movies/home | /api/sports/live | ...
const BERA_ALLOWED = /^\/api\/(movies|sports|tv)(\/[A-Za-z0-9._~%/-]*)?(\?[A-Za-z0-9._~%&=+:-]*)?$/;
async function proxyBera(req, res) {
  const target = new URL(req.url, "http://x").searchParams.get("path") || "";
  if (!BERA_ALLOWED.test(target) || target.includes("..") || /\/(play|download)\//.test(target)) {
    return sendJson(res, 400, { success: false, error: "Path not allowed" });
  }
  const url = BERA_API_KEY
    ? BERA_API + target
    : "https://beratech.loc.cc/api/tryit?path=" + encodeURIComponent(target);
  try {
    const up = await fetch(url, {
      headers: { Accept: "application/json", ...(BERA_API_KEY ? { "x-api-key": BERA_API_KEY } : {}) },
      signal: AbortSignal.timeout(45000),
    });
    const text = await up.text();
    const live = /\/(live|streams|categories|fixtures|results)/.test(target);
    const tvCatalogue = target.startsWith("/api/tv") && !target.endsWith("/stream");
    res.writeHead(up.status, {
      "Content-Type": up.headers.get("content-type") || "application/json",
      "Cache-Control": up.ok ? (tvCatalogue ? "public, s-maxage=300, stale-while-revalidate=900" : live ? "private, max-age=15" : "public, s-maxage=120, stale-while-revalidate=300") : "no-store",
      "x-bera-key-mode": BERA_API_KEY ? "premium" : "test-fallback",
    });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { success: false, error: "Bera API did not answer. Please try again." });
  }
}

// --- Bera API movie play/download passthrough (bytes, Range for download) ---
async function proxyBeraStream(req, res) {
  const target = new URL(req.url, "http://x").searchParams.get("path") || "";
  if (!/^\/api\/movies\/(play|download|hls|hls-seg)\/[A-Za-z0-9._~%/-]+(\?[A-Za-z0-9._~%&=+-]*)?$/.test(target) || target.includes("..")) {
    return sendJson(res, 400, { success: false, error: "Path not allowed" });
  }
  if (!BERA_API_KEY) return sendJson(res, 503, { success: false, error: "Premium key not configured on this server yet." });
  const isDownload = target.startsWith("/api/movies/download/");
  const headers = { "x-api-key": BERA_API_KEY };
  if (req.headers.range) headers.Range = req.headers.range;
  try {
    const up = await fetch(BERA_API + target, { headers, method: req.method === "HEAD" ? "HEAD" : "GET" });
    const out = { "Cache-Control": "private, no-store", "Accept-Ranges": "bytes" };
    const dlName = (new URL(req.url, "http://x").searchParams.get("name") || "").replace(/[^\w\- .]/g, "").trim();
    if (isDownload && dlName) { out["content-disposition"] = `attachment; filename="${dlName.endsWith(".mp4") ? dlName : dlName + ".mp4"}"`; out["content-type"] = "video/mp4"; }
    if (isDownload && !up.ok) return sendJson(res, 502, { success: false, error: "Download unavailable right now. Please try again." });
    for (const h of ["content-type", "content-length", "content-range", "content-disposition"]) {
      if (up.headers.get(h)) out[h] = up.headers.get(h);
    }
    if (isDownload && dlName) { out["content-disposition"] = `attachment; filename="${dlName.endsWith(".mp4") ? dlName : dlName + ".mp4"}"`; out["content-type"] = "video/mp4"; }
    if (target.startsWith("/api/movies/hls/") && up.ok) {
      const pl = await up.text();
      // Segment URLs point at the Cloudflare seg cache (seg.beratech.loc.cc):
      // playlist (65KB) stays via this proxy with the premium key, segments
      // go browser -> CF Worker -> Bera API. Cache HIT = ~0 Vercel Fast
      // Origin; MISS = same one-hop cost as direct Bera API. contentId is a
      // deterministic hash of title/season/episode/quality/segment-count so
      // every viewer shares one cache entry per segment (Worker must key its
      // cache on contentId+index, NOT the full URL/token).
      // REVERT (pre-switch snapshot e11f167): point segments back at
      // BERA_API + ln.trim() — see cloudflare-hls-test/SNAPSHOT-pre-seg-switch.md
      // seg.beratech.loc.cc Worker still forwards to dead Vercel (402,
      // 2026-12-23) so segments default to this same-origin proxy.
      // Set SEG_BASE=https://seg.beratech.loc.cc only after Worker origin
      // is repointed to https://api.beratech.loc.cc and verified.
      const SEG_BASE = (process.env.SEG_BASE || "proxy").replace(/\/$/, "");
      const tUrl = new URL(target, "http://x");
      const subjectId = tUrl.pathname.split("/").pop();
      const segCount = (pl.match(/\.ts\s*$/gm) || []).length;
      const contentId = crypto.createHash("sha256")
        .update([subjectId, tUrl.searchParams.get("season") || "0", tUrl.searchParams.get("episode") || "0", tUrl.searchParams.get("quality") || "0", segCount].join("|"))
        .digest("hex").slice(0, 32);
      // 2026-12-27: seg Worker fetches api.beratech.loc.cc (same CF zone,
      // Worker-proxy route) -> 522 loop, player buffers 0:00. Direct API
      // segments are 200 + CORS * in ~1s, so point segments straight at
      // BERA_API. SEG_BASE=proxy keeps same-origin proxy as fallback.
      const segUrl = (u) => SEG_BASE === "proxy"
        ? "/api/stream?path=" + encodeURIComponent(u)
        : BERA_API + u;
      const rewritten = pl.split("\n").map((ln) => {
        const seg = ln.trim().match(/^https:\/\/seg\.beratech\.loc\.cc\/seg\/[a-f0-9]+\/([a-f0-9]+)\/(\d+|init)\.ts$/);
        if (seg) return `${BERA_API}/api/movies/hls-seg/${seg[1]}/${seg[2]}.ts`;
        if (ln.startsWith("/api/movies/hls-seg/")) return segUrl(ln.trim());
        return ln.replace(/URI="(?:\/api\/movies\/hls-seg\/|https:\/\/seg\.beratech\.loc\.cc\/seg\/[a-f0-9]+\/)([a-f0-9]+)\/(\d+|init)\.ts"/g, (m, t, i) => `URI="${BERA_API}/api/movies/hls-seg/${t}/${i}.ts"`);
      }).join("\n");
      out["content-type"] = "application/vnd.apple.mpegurl";
      delete out["content-length"];
      res.writeHead(up.status, out);
      return res.end(rewritten);
    }
    res.writeHead(up.status, out);
    if (!up.body || req.method === "HEAD") return res.end();
    const reader = up.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise((r) => res.once("drain", r)); }
    res.end();
  } catch (e) {
    if (!res.headersSent) sendJson(res, 502, { success: false, error: "Bera API stream failed. Please try again." });
    else res.end();
  }
}


// --- Sports fallback catalogue ---
// Primary is Bera API /api/sports/categories (see proxyBera). Only when the
// Bera key is rejected (e.g. storage outage) does the frontend call this
// same-shape grouped catalogue, so Sports > Today still lists every match
// in every country/league instead of a single-league list. It switches back
// to Bera API automatically as soon as the key works again.
const SPORT_COUNTRIES=[
   {code:'ENG',name:'England',flag:'🏴󠁧󠁢󠁥󠁮󠁧󠁿',leagues:{'eng.1':'Premier League','eng.2':'Championship','eng.3':'League One','eng.4':'League Two','eng.fa':'FA Cup','eng.league_cup':'EFL Cup','eng.w.1':"Women's Super League"}},
   {code:'ESP',name:'Spain',flag:'🇪🇸',leagues:{'esp.1':'LaLiga','esp.2':'LaLiga 2','esp.copa_del_rey':'Copa del Rey','esp.w.1':'Liga F'}},
   {code:'ITA',name:'Italy',flag:'🇮🇹',leagues:{'ita.1':'Serie A','ita.2':'Serie B','ita.coppa_italia':'Coppa Italia'}},
   {code:'GER',name:'Germany',flag:'🇩🇪',leagues:{'ger.1':'Bundesliga','ger.2':'2. Bundesliga','ger.dfb_pokal':'DFB Pokal'}},
   {code:'FRA',name:'France',flag:'🇫🇷',leagues:{'fra.1':'Ligue 1','fra.2':'Ligue 2','fra.coupe_de_france':'Coupe de France'}},
   {code:'POR',name:'Portugal',flag:'🇵🇹',leagues:{'por.1':'Primeira Liga'}},
   {code:'TUR',name:'Turkey',flag:'🇹🇷',leagues:{'tur.1':'Super Lig','tur.2':'1. Lig'}},
   {code:'KSA',name:'Saudi Arabia',flag:'🇸🇦',leagues:{'ksa.1':'Saudi Pro League'}},
   {code:'NED',name:'Netherlands',flag:'🇳🇱',leagues:{'ned.1':'Eredivisie','ned.2':'Eerste Divisie'}},
   {code:'SCO',name:'Scotland',flag:'🏴󠁧󠁢󠁳󠁣󠁴󠁿',leagues:{'sco.1':'Scottish Premiership'}},
   {code:'BEL',name:'Belgium',flag:'🇧🇪',leagues:{'bel.1':'Belgian Pro League'}},
   {code:'AUT',name:'Austria',flag:'🇦🇹',leagues:{'aut.1':'Austrian Bundesliga'}},
   {code:'SUI',name:'Switzerland',flag:'🇨🇭',leagues:{'sui.1':'Swiss Super League'}},
   {code:'DEN',name:'Denmark',flag:'🇩🇰',leagues:{'den.1':'Danish Superliga'}},
   {code:'NOR',name:'Norway',flag:'🇳🇴',leagues:{'nor.1':'Eliteserien'}},
   {code:'SWE',name:'Sweden',flag:'🇸🇪',leagues:{'swe.1':'Allsvenskan'}},
   {code:'FIN',name:'Finland',flag:'🇫🇮',leagues:{'fin.1':'Veikkausliiga'}},
   {code:'CZE',name:'Czechia',flag:'🇨🇿',leagues:{'cze.1':'Czech First League'}},
   {code:'GRE',name:'Greece',flag:'🇬🇷',leagues:{'gre.1':'Greek Super League'}},
   {code:'RUS',name:'Russia',flag:'🇷🇺',leagues:{'rus.1':'Russian Premier League'}},
   {code:'ROU',name:'Romania',flag:'🇷🇴',leagues:{'rou.1':'Liga 1'}},
   {code:'ISR',name:'Israel',flag:'🇮🇱',leagues:{'isr.1':'Israeli Premier League'}},
   {code:'IRL',name:'Ireland',flag:'🇮🇪',leagues:{'irl.1':'Irish Premier Division'}},
   {code:'WAL',name:'Wales',flag:'🏴󠁧󠁢󠁷󠁬󠁳󠁿',leagues:{'wal.1':'Welsh Premier League'}},
   {code:'NIR',name:'Northern Ireland',flag:'🇬🇧',leagues:{'nir.1':'Northern Irish Premiership'}},
   {code:'KEN',name:'Kenya',flag:'🇰🇪',leagues:{'ken.1':'Kenya Premier League'}},
   {code:'RSA',name:'South Africa',flag:'🇿🇦',leagues:{'rsa.1':'South African Premiership'}},
   {code:'NGA',name:'Nigeria',flag:'🇳🇬',leagues:{'nga.1':'Nigeria Premier League'}},
   {code:'GHA',name:'Ghana',flag:'🇬🇭',leagues:{'gha.1':'Ghana Premier League'}},
   {code:'ZAM',name:'Zambia',flag:'🇿🇲',leagues:{'zam.1':'Zambian Super League'}},
   {code:'ZIM',name:'Zimbabwe',flag:'🇿🇼',leagues:{'zim.1':'Zimbabwe Premier Soccer League'}},
   {code:'UGA',name:'Uganda',flag:'🇺🇬',leagues:{'uga.1':'Ugandan Premier League'}},
   {code:'USA',name:'USA',flag:'🇺🇸',leagues:{'usa.1':'MLS'}},
   {code:'MEX',name:'Mexico',flag:'🇲🇽',leagues:{'mex.1':'Liga MX'}},
   {code:'BRA',name:'Brazil',flag:'🇧🇷',leagues:{'bra.1':'Brasileirao'}},
   {code:'ARG',name:'Argentina',flag:'🇦🇷',leagues:{'arg.1':'Primera Division'}},
   {code:'CHI',name:'Chile',flag:'🇨🇱',leagues:{'chi.1':'Chilean Primera Division'}},
   {code:'COL',name:'Colombia',flag:'🇨🇴',leagues:{'col.1':'Colombian Primera A'}},
   {code:'PER',name:'Peru',flag:'🇵🇪',leagues:{'per.1':'Peruvian Liga 1'}},
   {code:'URU',name:'Uruguay',flag:'🇺🇾',leagues:{'uru.1':'Uruguayan Primera Division'}},
   {code:'PAR',name:'Paraguay',flag:'🇵🇾',leagues:{'par.1':'Paraguayan Primera Division'}},
   {code:'ECU',name:'Ecuador',flag:'🇪🇨',leagues:{'ecu.1':'LigaPro Ecuador'}},
   {code:'BOL',name:'Bolivia',flag:'🇧🇴',leagues:{'bol.1':'Bolivian Liga Profesional'}},
   {code:'VEN',name:'Venezuela',flag:'🇻🇪',leagues:{'ven.1':'Venezuelan Primera Division'}},
   {code:'CRC',name:'Costa Rica',flag:'🇨🇷',leagues:{'crc.1':'Costa Rican Primera Division'}},
   {code:'HON',name:'Honduras',flag:'🇭🇳',leagues:{'hon.1':'Honduran Liga Nacional'}},
   {code:'GUA',name:'Guatemala',flag:'🇬🇹',leagues:{'gua.1':'Guatemalan Liga Nacional'}},
   {code:'JAM',name:'Jamaica',flag:'🇯🇲',leagues:{'jam.1':'Jamaican Premier League'}},
   {code:'JPN',name:'Japan',flag:'🇯🇵',leagues:{'jpn.1':'J.League'}},
   {code:'CHN',name:'China',flag:'🇨🇳',leagues:{'chn.1':'Chinese Super League'}},
   {code:'AUS',name:'Australia',flag:'🇦🇺',leagues:{'aus.1':'A-League Men'}},
   {code:'IND',name:'India',flag:'🇮🇳',leagues:{'ind.1':'Indian Super League'}},
   {code:'THA',name:'Thailand',flag:'🇹🇭',leagues:{'tha.1':'Thai League 1'}},
   {code:'IDN',name:'Indonesia',flag:'🇮🇩',leagues:{'idn.1':'Indonesian Super League'}},
   {code:'MYS',name:'Malaysia',flag:'🇲🇾',leagues:{'mys.1':'Malaysian Super League'}},
   {code:'INT',name:'International',flag:'🌍',leagues:{'uefa.champions':'UEFA Champions League','uefa.europa':'UEFA Europa League','uefa.europa.conf':'UEFA Conference League','uefa.nations':'UEFA Nations League','uefa.euro':'UEFA Euro','uefa.wchampions':"UEFA Women's Champions League",'fifa.world':'FIFA World Cup','fifa.wwc':"FIFA Women's World Cup",'fifa.friendly':'International Friendly','fifa.worldq.uefa':'World Cup Qualifying UEFA','fifa.worldq.caf':'World Cup Qualifying CAF','fifa.worldq.afc':'World Cup Qualifying AFC','fifa.worldq.concacaf':'World Cup Qualifying Concacaf','fifa.worldq.conmebol':'World Cup Qualifying CONMEBOL','caf.champions':'CAF Champions League','caf.confed':'CAF Confederation Cup','caf.nations':'Africa Cup of Nations','afc.champions':'AFC Champions League Elite','concacaf.gold':'Concacaf Gold Cup','conmebol.libertadores':'Copa Libertadores','conmebol.sudamericana':'Copa Sudamericana'}}
  ];
  
const sportCache = new Map();
async function sportCached(key, ttl, fn) {
  const hit = sportCache.get(key);
  if (hit && Date.now() - hit.t < ttl) return hit.d;
  const d = await fn();
  sportCache.set(key, { t: Date.now(), d });
  return d;
}
function fbTeam(c) {
  const t = (c && c.team) || {};
  return { id: t.id || null, name: t.displayName || t.name || null, abbreviation: t.abbreviation || null,
    logo: t.logo || (t.logos && t.logos[0] && t.logos[0].href) || null,
    score: c && c.score != null ? Number(c.score) : null, winner: !!(c && c.winner) };
}
function fbEvent(e, slug, leagueName) {
  const comp = (e.competitions || [])[0] || {};
  const st = (comp.status && comp.status.type) || (e.status && e.status.type) || {};
  const cs = comp.competitors || [];
  const home = cs.find((c) => c.homeAway === "home") || cs[0];
  const away = cs.find((c) => c.homeAway === "away") || cs[1];
  return { id: e.id, name: e.name || null, date: e.date || comp.date || null,
    league: leagueName, leagueSlug: slug,
    status: { state: st.state || null, detail: st.detail || null, shortDetail: st.shortDetail || null,
      completed: !!st.completed, clock: (comp.status && comp.status.displayClock) || null },
    live: st.state === "in", finished: st.state === "post",
    minute: (comp.status && comp.status.displayClock) || null,
    home: fbTeam(home), away: fbTeam(away) };
}
async function fbScoreboard(slug, leagueName, date) {
  const q = date ? "?dates=" + String(date).replace(/-/g, "") : "";
  const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard${q}`,
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("scoreboard HTTP " + r.status);
  const d = await r.json();
  return (d.events || []).map((e) => fbEvent(e, slug, leagueName));
}
async function fbCategories(date, countryCode) {
  const list = countryCode
    ? SPORT_COUNTRIES.filter((c) => c.code === countryCode)
    : SPORT_COUNTRIES;
  const jobs = [];
  for (const c of list) for (const [slug, name] of Object.entries(c.leagues)) jobs.push({ c, slug, name });
  const byLeague = new Map();
  let i = 0;
  async function worker() {
    while (i < jobs.length) {
      const j = jobs[i++];
      try { byLeague.set(j.slug, await fbScoreboard(j.slug, j.name, date)); }
      catch { byLeague.set(j.slug, []); }
    }
  }
  await Promise.all(Array.from({ length: 30 }, worker));
  const categories = list.map((c) => {
    const leagues = Object.entries(c.leagues).map(([slug, name]) => {
      const matches = (byLeague.get(slug) || []).sort((a, b) =>
        (b.live - a.live) || String(a.date).localeCompare(String(b.date)));
      return { slug, name, count: matches.length, matches,
        standings: `/api/sports/standings?league=${slug}` };
    });
    return { code: c.code, name: c.name, flag: c.flag,
      count: leagues.reduce((a, l) => a + l.count, 0), leagues };
  });
  return { success: true, source: "cinemax-fallback", date, country: countryCode || "all",
    count: categories.reduce((a, c) => a + c.count, 0), categories };
}
async function fbStandings(league) {
  const r = await fetch(`https://site.api.espn.com/apis/v2/sports/soccer/${league}/standings`,
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("standings HTTP " + r.status);
  const d = await r.json();
  const groups = (d.children || []).map((g) => ({ name: g.name,
    table: (((g.standings || {}).entries) || []).map((e, idx) => {
      const stat = (n) => { const x = (e.stats || []).find((s) => s.name === n); return x ? x.value : null; };
      return { position: idx + 1,
        team: { id: e.team && e.team.id, name: e.team && e.team.displayName,
          logo: (e.team && e.team.logos && e.team.logos[0] && e.team.logos[0].href) || null },
        played: stat("gamesPlayed"), won: stat("wins"), drawn: stat("ties"), lost: stat("losses"),
        goalDifference: stat("pointDifferential"), points: stat("points"),
        note: (e.note && e.note.description) || null };
    }) }));
  const name = (SPORT_COUNTRIES.flatMap((c) => Object.entries(c.leagues)).find(([s]) => s === league) || [])[1] || league;
  return { success: true, source: "cinemax-fallback", league, name: d.name || name, groups };
}
function stripTags(x) { return String(x || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(); }
async function fbNews() {
  const feeds = [["https://feeds.bbci.co.uk/sport/football/rss.xml", "BBC Sport"],
    ["https://www.skysports.com/rss/12040", "Sky Sports"]];
  const out = [];
  await Promise.allSettled(feeds.map(async ([url, source]) => {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return;
    const xml = await r.text();
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const b = m[1];
      const g = (t) => { const x = b.match(new RegExp("<" + t + "[^>]*>([\\s\\S]*?)</" + t + ">"));
        return x ? stripTags(x[1].replace(/<!\[CDATA\[|\]\]>/g, "")) : null; };
      const img = (b.match(/<media:thumbnail[^>]+url="([^"]+)"/) || b.match(/<enclosure[^>]+url="([^"]+)"/) || [])[1] || null;
      const title = g("title"); if (!title) continue;
      out.push({ id: crypto.createHash("sha256").update(g("link") || title).digest("hex").slice(0, 16),
        title, description: g("description"),
        published: g("pubDate") ? new Date(g("pubDate")).toISOString() : null,
        image: img, source, url: g("link") });
    }
  }));
  out.sort((a, b) => String(b.published).localeCompare(String(a.published)));
  return { success: true, source: "cinemax-fallback", count: out.length, articles: out.slice(0, 30) };
}
async function sportsFallback(req, res, p) {
  const u = new URL(req.url, "http://x");
  try {
    if (p === "/api/sports-fallback/categories") {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get("date") || "")
        ? u.searchParams.get("date") : new Date().toISOString().slice(0, 10);
      const cc = (u.searchParams.get("country") || "").toUpperCase();
      if (cc && !SPORT_COUNTRIES.some((c) => c.code === cc))
        return sendJson(res, 404, { success: false, error: "country not found" });
      const d = await sportCached(`cats:${date}:${cc}`, 120000, () => fbCategories(date, cc || null));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, s-maxage=120, stale-while-revalidate=300", "x-sports-source": "fallback" });
      return res.end(JSON.stringify(d));
    }
    if (p === "/api/sports-fallback/standings") {
      const league = (u.searchParams.get("league") || "eng.1").toLowerCase();
      if (!SPORT_COUNTRIES.some((c) => league in c.leagues))
        return sendJson(res, 404, { success: false, error: "league not found" });
      const d = await sportCached(`stand:${league}`, 1800000, () => fbStandings(league));
      return sendJson(res, 200, d);
    }
    if (p === "/api/sports-fallback/news") {
      const d = await sportCached("news", 900000, fbNews);
      return sendJson(res, 200, d);
    }
    return sendJson(res, 404, { success: false, error: "Not found" });
  } catch (e) {
    return sendJson(res, 502, { success: false, error: "Sports fallback did not answer: " + e.message });
  }
}


// --- Citizen TV live resolver ---
// The YouTube live video ID rotates and old embeds go dead (and the stream
// is members-only on YouTube now). Resolve the current source server-side:
// citizentv.co.ke/live HLS first, then the channel's current live video ID.
let citizenCache = { t: 0, d: null };
async function citizenLive(req, res) {
  if (citizenCache.d && Date.now() - citizenCache.t < 600000) return sendJson(res, 200, citizenCache.d);
  let out = null;
  try {
    const r = await fetch("https://citizentv.co.ke/live", {
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-A065F) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36" },
      signal: AbortSignal.timeout(12000), redirect: "follow",
    });
    const html = await r.text();
    const m3u8 = (html.match(/https?:\/\/[^"' <>]+\.m3u8[^"' <>]*/) || [])[0];
    if (m3u8) out = { success: true, name: "Citizen TV Kenya", kind: "hls", stream: m3u8, url: m3u8, group: "Kenya" };
  } catch { /* fall through to YouTube */ }
  if (!out) {
    try {
      const r = await fetch("https://www.youtube.com/@kenyacitizentv/live", {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36", "Accept-Language": "en" },
        signal: AbortSignal.timeout(12000), redirect: "follow",
      });
      const html = await r.text();
      const id = (r.url.match(/[?&]v=([\w-]{11})/) || html.match(/"videoId":"([\w-]{11})"/) || [])[1];
      if (id) out = { success: true, name: "Citizen TV Kenya", kind: "youtube",
        url: "https://www.youtube-nocookie.com/embed/" + id, videoId: id, group: "Kenya",
        note: "Citizen live on YouTube is members-only; if the player asks to join, use Inooro/K24/NTV below." };
    } catch { /* fallback below */ }
  }
  if (!out) out = { success: true, name: "Citizen TV Kenya", kind: "youtube",
    url: "https://www.youtube-nocookie.com/embed/JjpD7OSMwjc", group: "Kenya",
    note: "Citizen live on YouTube is members-only; if the player asks to join, use Inooro/K24/NTV below." };
  citizenCache = { t: Date.now(), d: out };
  return sendJson(res, 200, out);
}

// --- admin login / stats ---
async function adminLogin(req, res) {
  const { email, password } = await readBody(req);
  if (!email || !password) return sendJson(res, 400, { ok: false, message: "Email and password are required." });
  let out;
  try { out = await apiCall("/api/auth/login", { method: "POST", body: { email, password } }); }
  catch { return sendJson(res, 502, { ok: false, message: "The API did not answer. Please try again." }); }
  const user = out.j && out.j.success && out.j.data && out.j.data.user;
  if (out.status !== 200 || !user || !user.is_admin) {
    return sendJson(res, 401, { ok: false, message: "Wrong email or password." });
  }
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { apiToken: out.j.data.token, name: user.name || user.email, expires: Date.now() + 12 * 3600 * 1000 });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Set-Cookie": `cx_admin=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${12 * 3600}`,
  });
  res.end(JSON.stringify({ ok: true, name: user.name || user.email }));
}
async function adminStats(req, res) {
  const s = sessionFrom(req);
  if (!s) return sendJson(res, 401, { ok: false, message: "Please log in as admin." });
  try {
    const [me, ov] = await Promise.all([
      apiCall("/api/auth/me", { token: s.apiToken }),
      apiCall("/api/admin/overview", { token: s.apiToken }),
    ]);
    const meData = me.j && me.j.success ? me.j.data : {};
    const ovData = ov.j && ov.j.success ? ov.j.data : {};
    return sendJson(res, 200, {
      ok: true,
      name: s.name,
      plan: meData.plan || "owner",
      planName: meData.planName || "Owner",
      usedToday: meData.usedToday ?? null,
      dailyLimit: meData.dailyLimit ?? null,
      requestsToday: ovData.requestsToday ?? null,
      requestsTotal: ovData.requestsTotal ?? null,
      members: ovData.members ?? null,
      revenueKes: ovData.revenueKes ?? null,
    });
  } catch {
    return sendJson(res, 502, { ok: false, message: "The API did not answer. Please try again." });
  }
}
function adminLogout(req, res) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)cx_admin=([a-f0-9]{64})/);
  if (m) sessions.delete(m[1]);
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Set-Cookie": "cx_admin=; HttpOnly; Path=/; Max-Age=0" });
  res.end(JSON.stringify({ ok: true }));
}


// --- Drama share landing page ---
const APK_URL = "https://github.com/bera-tech-ai/cinemax-trial/releases/latest/download/app-release.apk";
function escHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
async function fetchDetail(subjectId) {
  // Bera API first (premium key), Cinemax API fallback.
  if (BERA_API_KEY) {
    try {
      const r = await fetch(`${BERA_API}/api/movies/detail?subjectId=${encodeURIComponent(subjectId)}`, {
        headers: { "x-api-key": BERA_API_KEY, Accept: "application/json" },
        signal: AbortSignal.timeout(20000),
      });
      const j = await r.json().catch(() => ({}));
      if (j && j.success && j.subject) return j.subject;
    } catch { /* fall through */ }
  }
  if (!CX_API_KEY) return null;
  try {
    const r = await fetch(`${API_BASE}/api/v1/movies/detail?subjectId=${encodeURIComponent(subjectId)}`, {
      headers: { "x-api-key": CX_API_KEY, Accept: "application/json" },
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.success && j.data) return j.data.subject || j.data;
  } catch { /* generic card below */ }
  return null;
}
async function dramaLanding(req, res, seriesId, episode, season) {
  const detail = await fetchDetail(seriesId);
  const title = (detail && (detail.title || detail.name)) || "Short Drama";
  const poster = (detail && (detail.backdrop || detail.cover)) || "";
  const genre = (detail && detail.genre) || "Short Drama";
  const rating = detail && detail.rating ? ` · ★ ${detail.rating}` : "";
  const rawDesc = String((detail && detail.description) || "").replace(/\s+/g, " ").trim();
  const hook = rawDesc ? (rawDesc.length > 180 ? rawDesc.slice(0, 177).trimEnd() + "…" : rawDesc) : "Watch this episode free on Cinemax — full-screen short dramas, episode after episode.";
  const epLabel = season > 1 ? `Season ${season} · Ep ${episode}` : `Ep ${episode}`;
  const pageTitle = `${title} · ${epLabel} — Cinemax Drama`;
  const deepLink = `cinemax://drama/${encodeURIComponent(seriesId)}/${episode}${season > 1 ? `?season=${season}` : ""}`;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  const canonical = host ? `${proto}://${host}${req.url.split("?")[0]}` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(pageTitle)}</title>
<meta name="description" content="${escHtml(hook)}">
<meta property="og:type" content="video.episode">
<meta property="og:site_name" content="Cinemax">
<meta property="og:title" content="${escHtml(pageTitle)}">
<meta property="og:description" content="${escHtml(hook)}">
${poster ? `<meta property="og:image" content="${escHtml(poster)}">` : ""}
${canonical ? `<meta property="og:url" content="${escHtml(canonical)}">` : ""}
<meta name="twitter:card" content="summary_large_image">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { background: #050505; color: #fff; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; min-height: 100vh; }
  .wrap { max-width: 520px; margin: 0 auto; padding: 20px 18px 40px; }
  .brand { display: flex; align-items: center; gap: 8px; margin-bottom: 18px; }
  .brand .mark { width: 26px; height: 26px; border-radius: 8px; background: #FF151B; color: #fff; display: flex; align-items: center; justify-content: center; font-size: 14px; }
  .brand .name { font-style: italic; font-weight: 900; letter-spacing: 1.5px; font-size: 20px; }
  .brand .tag { color: #FF151B; font-weight: 900; font-size: 12px; letter-spacing: 1px; margin-left: 2px; }
  .poster { width: 100%; aspect-ratio: 9 / 12; object-fit: cover; border-radius: 20px; background: #151515; display: block; }
  .poster-empty { width: 100%; aspect-ratio: 9 / 12; border-radius: 20px; background: #151515; display: flex; align-items: center; justify-content: center; color: #FF151B; font-size: 64px; }
  h1 { font-size: 27px; font-weight: 900; margin-top: 20px; line-height: 1.15; }
  .ep { color: #FF151B; font-weight: 900; margin-top: 7px; font-size: 15px; }
  .meta { color: #A7A7A7; font-size: 13px; margin-top: 5px; }
  .hook { color: #E8E8E8; font-size: 15px; line-height: 1.55; margin-top: 14px; }
  .btn { display: block; text-align: center; text-decoration: none; font-weight: 900; border-radius: 26px; padding: 16px; margin-top: 16px; font-size: 16px; }
  .btn-red { background: #FF151B; color: #fff; }
  .btn-dark { background: #1B1B1B; color: #fff; border: 1px solid #2A2A2A; }
  .note { color: #A7A7A7; font-size: 12px; text-align: center; margin-top: 14px; line-height: 1.5; }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand"><span class="mark">▶</span><span class="name">CINEMAX</span><span class="tag">DRAMA</span></div>
  ${poster ? `<img class="poster" src="${escHtml(poster)}" alt="${escHtml(title)} poster">` : `<div class="poster-empty">▶</div>`}
  <h1>${escHtml(title)}</h1>
  <div class="ep">${escHtml(epLabel)}</div>
  <div class="meta">${escHtml(genre)}${escHtml(rating)}</div>
  <p class="hook">${escHtml(hook)}</p>
  <a class="btn btn-red" href="${escHtml(deepLink)}">▶ Watch in the Cinemax app</a>
  <a class="btn btn-dark" href="${APK_URL}">⬇ Get Cinemax — free Android APK</a>
  <p class="note">Already have Cinemax? The watch button opens this exact episode.<br>New here? Install the app, then tap this link again.</p>
</div>
<script>
  // On Android, try to open the app straight to this episode. If the app is
  // not installed the page simply stays here with the download button.
  if (/Android/i.test(navigator.userAgent)) {
    setTimeout(function () { window.location.href = ${JSON.stringify(deepLink)}; }, 700);
  }
</script>
</body>
</html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
  res.end(html);
}


// --- Movie/series share landing page ---
async function titleLanding(req, res, subjectId) {
  const detail = await fetchDetail(subjectId);
  const title = (detail && (detail.title || detail.name)) || "Watch on Cinemax";
  const ogImage = (detail && (detail.backdrop || detail.cover || detail.poster)) || "";
  const poster = (detail && (detail.cover || detail.poster || detail.backdrop)) || "";
  const wide = Boolean(detail && !detail.cover && !detail.poster && detail.backdrop);
  const genreRaw = detail && (detail.genre || detail.genres);
  const genre = Array.isArray(genreRaw) ? genreRaw.filter(Boolean).join(" · ") : String(genreRaw || "");
  const year = (detail && (detail.year || detail.releaseYear)) || "";
  const rating = detail && detail.rating ? `★ ${detail.rating}` : "";
  const meta = [genre, year, rating].filter(Boolean).join(" · ");
  const rawDesc = String((detail && (detail.description || detail.intro)) || "").replace(/\s+/g, " ").trim();
  const hook = rawDesc ? (rawDesc.length > 180 ? rawDesc.slice(0, 177).trimEnd() + "…" : rawDesc) : "Watch this title free on Cinemax — movies and series, streaming and downloads in the app.";
  const pageTitle = detail && (detail.title || detail.name) ? `${title} — Cinemax` : "Cinemax — Watch free";
  const deepLink = `cinemax://movie/${encodeURIComponent(subjectId)}`;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  const canonical = host ? `${proto}://${host}/title/${encodeURIComponent(subjectId)}` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(pageTitle)}</title>
<meta name="description" content="${escHtml(hook)}">
<meta property="og:type" content="video.movie">
<meta property="og:site_name" content="Cinemax">
<meta property="og:title" content="${escHtml(pageTitle)}">
<meta property="og:description" content="${escHtml(hook)}">
${ogImage ? `<meta property="og:image" content="${escHtml(ogImage)}">` : ""}
${canonical ? `<meta property="og:url" content="${escHtml(canonical)}">` : ""}
<meta name="twitter:card" content="summary_large_image">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { background: #050505; color: #fff; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; min-height: 100vh; }
  .wrap { max-width: 520px; margin: 0 auto; padding: 20px 18px 40px; }
  .brand { display: flex; align-items: center; gap: 8px; margin-bottom: 18px; }
  .brand .mark { width: 26px; height: 26px; border-radius: 8px; background: #FF151B; color: #fff; display: flex; align-items: center; justify-content: center; font-size: 14px; }
  .brand .name { font-style: italic; font-weight: 900; letter-spacing: 1.5px; font-size: 20px; }
  .poster { width: 100%; aspect-ratio: ${wide ? "16 / 9" : "2 / 3"}; object-fit: cover; border-radius: 20px; background: #151515; display: block; }
  .poster-empty { width: 100%; aspect-ratio: 2 / 3; border-radius: 20px; background: #151515; display: flex; align-items: center; justify-content: center; color: #FF151B; font-size: 64px; }
  h1 { font-size: 27px; font-weight: 900; margin-top: 20px; line-height: 1.15; }
  .meta { color: #A7A7A7; font-size: 13px; margin-top: 7px; }
  .hook { color: #E8E8E8; font-size: 15px; line-height: 1.55; margin-top: 14px; }
  .btn { display: block; text-align: center; text-decoration: none; font-weight: 900; border-radius: 26px; padding: 16px; margin-top: 16px; font-size: 16px; }
  .btn-red { background: #FF151B; color: #fff; }
  .btn-dark { background: #1B1B1B; color: #fff; border: 1px solid #2A2A2A; }
  .note { color: #A7A7A7; font-size: 12px; text-align: center; margin-top: 14px; line-height: 1.5; }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand"><span class="mark">▶</span><span class="name">CINEMAX</span></div>
  ${poster ? `<img class="poster" src="${escHtml(poster)}" alt="${escHtml(title)} poster">` : `<div class="poster-empty">▶</div>`}
  <h1>${escHtml(title)}</h1>
  ${meta ? `<div class="meta">${escHtml(meta)}</div>` : ""}
  <p class="hook">${escHtml(hook)}</p>
  <a class="btn btn-red" href="${escHtml(deepLink)}">▶ Watch in Cinemax app</a>
  <a class="btn btn-dark" href="${APK_URL}">⬇ Get Cinemax — free Android APK</a>
  <p class="note">Already have Cinemax? The watch button opens this exact title.<br>New here? Install the app, then tap this link again.</p>
</div>
<script>
  // On Android, try to open the app straight to this title. If the app is
  // not installed the page simply stays here with the download button.
  if (/Android/i.test(navigator.userAgent)) {
    setTimeout(function () { window.location.href = ${JSON.stringify(deepLink)}; }, 700);
  }
</script>
</body>
</html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
  res.end(html);
}


// --- fresh stream mint (server-side, correct Referer) ---
// Proven 2026-12-22: subject/play only returns streams when Referer is
// https://moviebox.ph/spa/videoPlayPage/movies/<detailPath>?id=..&detailSe=..
// Browsers cannot forge a cross-origin Referer, and h5-api.aoneroom.com with
// host=moviebox.ph + Bearer token returns hasResource:false / 0 streams.
// No token/cookie needed; subjectId+detailPath+se+ep in query, Referer page.
async function mintStreams(req, res) {
  const qs = new URL(req.url, "http://x").searchParams;
  const subjectId = qs.get("subjectId") || "";
  const detailPath = qs.get("detailPath") || "";
  const se = Math.max(0, parseInt(qs.get("season") || "0", 10) || 0);
  const ep = Math.max(0, parseInt(qs.get("episode") || "0", 10) || 0);
  if (!/^\d{5,}$/.test(subjectId) || !/^[\w-]+$/.test(detailPath)) {
    return sendJson(res, 400, { success: false, error: "subjectId and detailPath required" });
  }
  const attempts = [[se, ep]];
  if (se || ep) attempts.push([0, 0]);
  for (const [aSe, aEp] of attempts) {
    for (const host of ["https://moviebox.ph", "https://movie-box.co"]) {
      for (const path of ["/wefeed-h5api-bff/subject/play", "/wefeed-h5api-bff/subject/download"]) {
        try {
          const q = new URLSearchParams({ subjectId, se: aSe, ep: aEp, detailPath, _: Date.now() });
          const referer = `${host}/spa/videoPlayPage/movies/${detailPath}?id=${subjectId}&detailSe=${aSe}&detailEp=${aEp}&lang=en`;
          const up = await fetch(`${host}${path}?${q}`, {
            headers: { accept: "application/json", "x-client-info": '{"timezone":"Africa/Nairobi"}', "x-request-lang": "en", referer },
            signal: AbortSignal.timeout(12000),
          });
          const j = await up.json().catch(() => ({}));
          const raw = [...(j.data?.streams || []), ...(j.data?.downloads || [])];
          const seen = new Set(); const streams = [];
          for (const x of raw) {
            if (!x.url || x.vipLocked || seen.has(x.url)) continue;
            seen.add(x.url);
            const resNum = String(x.resolutions || x.resolution || "").match(/\d{3,4}/)?.[0] || "";
            streams.push({ resolution: resNum, label: resNum ? resNum + "p" : "MP4", url: x.url, size: x.size ? +x.size : null, format: x.format || "MP4" });
          }
          streams.sort((a, b) => (+a.resolution || 9999) - (+b.resolution || 9999));
          if (streams.length) return sendJson(res, 200, { success: true, subjectId, season: aSe, episode: aEp, streams });
        } catch {}
      }
    }
  }
  return sendJson(res, 502, { success: false, error: "No stream available for this title/episode right now." });
}

// --- media proxy for provider CDNs (sports / live TV HLS in the browser) ---
const ALLOWED = /(^|\.)(hakunaymatata\.com|aoneroom\.com)$/i;
async function proxyMedia(req, res, target) {
  let u;
  try { u = new URL(target); } catch { res.writeHead(400); return res.end("bad url"); }
  if (!ALLOWED.test(u.hostname)) { res.writeHead(403); return res.end("host not allowed"); }
  const headers = {
    "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-A065F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
    Referer: "https://h5.aoneroom.com/",
  };
  if (req.headers.range) headers.Range = req.headers.range;
  try {
    let up = await fetch(u, { headers, redirect: "follow" });
    if (!up.ok && /bcdnx?w\./.test(u.hostname)) {
      // CDN twin host sometimes serves when the minted host 429/404s.
      const alt = new URL(u); alt.hostname = u.hostname.includes("bcdnxw.") ? u.hostname.replace("bcdnxw.", "bcdnw.") : u.hostname.replace("bcdnw.", "bcdnxw.");
      const retry = await fetch(alt, { headers, redirect: "follow" }).catch(() => null);
      if (retry && retry.ok) up = retry;
    }
    if (!up.ok) return sendJson(res, 502, { success: false, error: "Stream unavailable right now. Please try again." });
    const out = { "Content-Type": up.headers.get("content-type") || "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    const dlName = new URL(req.url, "http://x").searchParams.get("name");
    if (dlName) out["Content-Disposition"] = `attachment; filename="${dlName.replace(/[^\x20-\x7e"]/g, "")}"`;
    for (const h of ["content-length", "content-range"]) if (up.headers.get(h)) out[h] = up.headers.get(h);
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    const reader = up.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise((r) => res.once("drain", r)); }
    res.end();
  } catch { if (!res.headersSent) res.writeHead(502); res.end("proxy error"); }
}

// --- HLS proxy for live TV / sports channels ---
// Channel playlists/segments often lack CORS headers (or are http://, which
// browsers block as mixed content on https pages). Proxying same-origin and
// rewriting playlist URIs makes hls.js playback work for every channel.
function hlsHostBlocked(host) {
  const h = String(host || "").toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224) return true;
  }
  if (h.includes(":")) return true; // raw IPv6 literal
  return false;
}
async function proxyHls(req, res) {
  const qs = new URL(req.url, "http://x").searchParams;
  const target = qs.get("url") || "";
  let u;
  try { u = new URL(target); } catch { return sendJson(res, 400, { success: false, error: "bad url" }); }
  if (!/^https?:$/.test(u.protocol) || hlsHostBlocked(u.hostname)) {
    return sendJson(res, 403, { success: false, error: "host not allowed" });
  }
  // Match-stream CDNs (aisports/aoneroom) 403 without the source Referer;
  // browsers cannot set it, so the player passes it as &ref= and known
  // hosts get their source referer by default. Propagated to segments.
  let ref = qs.get("ref") || "";
  try { const r = new URL(ref); if (!/^https?:$/.test(r.protocol) || hlsHostBlocked(r.hostname)) ref = ""; } catch { ref = ""; }
  if (!ref && /(aisports\.cc|aoneroom\.com)$/i.test(u.hostname)) ref = "https://goalnivo.com/";
  const ua = (qs.get("ua") || "").replace(/[\r\n]/g, "").slice(0, 300);
  const headers = {
    "User-Agent": ua || "Mozilla/5.0 (Linux; Android 14; SM-A065F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
    Accept: "*/*",
  };
  if (ref) { headers.Referer = ref; try { headers.Origin = new URL(ref).origin; } catch {} }
  if (req.headers.range) headers.Range = req.headers.range;
  try {
    const up = await fetch(u, { headers, redirect: "follow", signal: AbortSignal.timeout(30000) });
    const ct = up.headers.get("content-type") || "";
    const isPlaylist = /\.m3u8($|\?)/i.test(u.pathname + u.search) || /mpegurl/i.test(ct);
    if (isPlaylist && up.ok) {
      const text = await up.text();
      if (!text.includes("#EXTM3U")) {
        res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        return res.end("not a playlist");
      }
      const base = up.url || u.href;
      const wrap = (seg) => "/api/hls?url=" + encodeURIComponent(new URL(seg, base).href) +
        (ref ? "&ref=" + encodeURIComponent(ref) : "") + (ua ? "&ua=" + encodeURIComponent(ua) : "");
      const rewritten = text.split("\n").map((ln) => {
        const line = ln.trim();
        if (!line) return ln;
        if (line.startsWith("#")) {
          return ln.replace(/URI="([^"]+)"/g, (m, ref) => `URI="${wrap(ref)}"`);
        }
        return wrap(line);
      }).join("\n");
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end(rewritten);
    }
    const out = {
      "Content-Type": ct || "video/mp2t",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    };
    for (const h of ["content-length", "content-range"]) if (up.headers.get(h)) out[h] = up.headers.get(h);
    res.writeHead(up.status, out);
    if (!up.body || req.method === "HEAD") return res.end();
    const reader = up.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise((r) => res.once("drain", r)); }
    res.end();
  } catch (e) {
    if (!res.headersSent) sendJson(res, 502, { success: false, error: "Channel stream failed. Please try another channel." });
    else res.end();
  }
}

function handler(req, res) {
  const raw = req.url || "/";
  let p = decodeURIComponent(raw.split("?")[0]);
  const prefix = p.match(/^\/web\/[^/]+(\/.*)?$/); // BeraHost path prefix, if it reaches us
  if (prefix) p = prefix[1] || "/";
  if (p === "/api/admin/login" && req.method === "POST") return void adminLogin(req, res);
  if (p === "/api/admin/stats" && req.method === "GET") return void adminStats(req, res);
  if (p === "/api/admin/logout" && req.method === "POST") return void adminLogout(req, res);
  if (p.startsWith("/api/v1/") && req.method === "GET") return void proxyV1(req, res);
  if (p === "/api/bera" && req.method === "GET") return void proxyBera(req, res);
  if (p.startsWith("/api/sports-fallback/") && req.method === "GET") return void sportsFallback(req, res, p);
  if (p === "/api/stream" && (req.method === "GET" || req.method === "HEAD")) return void proxyBeraStream(req, res);
  if (p === "/api/hls" && (req.method === "GET" || req.method === "HEAD")) return void proxyHls(req, res);
  if (p === "/api/citizen-live" && req.method === "GET") return void citizenLive(req, res);
  if (p === "/api/source" && req.method === "GET") return sendJson(res, 200, { success: true, primary: "bera-api", beraApi: BERA_API, keyMode: BERA_API_KEY ? "premium" : "test-fallback", fallback: CX_API_KEY ? "cinemax-api" : null, apk: "https://github.com/bera-tech-ai/cinemax-trial/releases/latest/download/app-release.apk", apkVersion: "1.3.30" });
  if (p === "/api/mint" && req.method === "GET") return void mintStreams(req, res);
  if (p === "/proxy") {
    const target = new URL(raw, "http://x").searchParams.get("url") || "";
    return void proxyMedia(req, res, target);
  }
  const titleMatch = p.match(/^\/(?:title|movie)\/([\w-]+)\/?$/);
  if (titleMatch && req.method === "GET") return void titleLanding(req, res, titleMatch[1]);
  const dramaMatch = p.match(/^\/drama\/([\w-]+)\/(\d{1,5})\/?$/);
  if (dramaMatch && req.method === "GET") {
    const season = Math.min(99, Math.max(1, parseInt(new URL(raw, "http://x").searchParams.get("season") || "1", 10) || 1));
    return void dramaLanding(req, res, dramaMatch[1], parseInt(dramaMatch[2], 10), season);
  }
  if (p.startsWith("/api/")) return sendJson(res, 404, { success: false, code: 404, message: "Not found." });
  let filePath = p === "/" ? "/index.html" : p;
  const file = path.join(ROOT, filePath);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

// Vercel imports this file as a serverless handler (api/index.js); run
// directly it listens like before (BeraHost).
module.exports = handler;
if (require.main === module) {
  http.createServer(handler).listen(PORT, "0.0.0.0", () => console.log("cinemax-save listening on", PORT));
}
