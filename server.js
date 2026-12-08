"use strict";
// Cinemax Save — zero-dependency server.
// - Serves the static site from webroot/ (never a folder named public/,
//   or BeraHost treats the deployment as static-only).
// - Proxies same-origin /api/v1/* to the Cinemax API, injecting the
//   server-side admin key (CX_API_KEY) as the x-api-key header. The
//   browser never sees the key. Only /api/v1/* paths are forwarded.
// - /api/admin/login + /api/admin/stats: Bera-only admin login against
//   the API's /api/auth/login (checks is_admin), session in memory.
// - /proxy: media proxy for the provider CDNs (hakunaymatata/aoneroom),
//   so HLS sport/live-TV streams can play in the browser player.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const API_BASE = (process.env.API_BASE || "https://moviebox-pi-six.vercel.app").replace(/\/$/, "");
const CX_API_KEY = process.env.CX_API_KEY || "";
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
async function proxyV1(req, res) {
  if (!CX_API_KEY) return sendJson(res, 503, { success: false, code: 503, message: "API key is not configured on this server yet." });
  const target = API_BASE + req.url.replace(/^\/api\/v1/, "/api/v1");
  try {
    const up = await fetch(target, { headers: { "x-api-key": CX_API_KEY, Accept: "application/json" } });
    const text = await up.text();
    res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": "no-store" });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { success: false, code: 502, message: "The API did not answer. Please try again." });
  }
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
    const up = await fetch(u, { headers, redirect: "follow" });
    const out = { "Content-Type": up.headers.get("content-type") || "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    for (const h of ["content-length", "content-range"]) if (up.headers.get(h)) out[h] = up.headers.get(h);
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    const reader = up.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise((r) => res.once("drain", r)); }
    res.end();
  } catch { if (!res.headersSent) res.writeHead(502); res.end("proxy error"); }
}

function handler(req, res) {
  const raw = req.url || "/";
  const p = decodeURIComponent(raw.split("?")[0]);
  if (p === "/api/admin/login" && req.method === "POST") return void adminLogin(req, res);
  if (p === "/api/admin/stats" && req.method === "GET") return void adminStats(req, res);
  if (p === "/api/admin/logout" && req.method === "POST") return void adminLogout(req, res);
  if (p.startsWith("/api/v1/") && req.method === "GET") return void proxyV1(req, res);
  if (p === "/proxy") {
    const target = new URL(raw, "http://x").searchParams.get("url") || "";
    return void proxyMedia(req, res, target);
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
