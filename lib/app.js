"use strict";
// PhysioCV Builder core: account API and page serving, shared by
// server.js (any Node host) and api/index.js (Vercel). Needs DATABASE_URL.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const SESSION_DAYS = 30;
const MAX_BODY = 1024 * 1024; // 1 MB (CV JSON incl. a small photo)
const MAX_CV = 900 * 1024;


function sslFor(urlStr) {
  if (process.env.PGSSL === "off") return false;
  if (process.env.PGSSL === "on") return { rejectUnauthorized: false };
  try {
    const host = new URL(urlStr).hostname;
    // Local and Render-internal hosts (no dot, e.g. dpg-xxxx-a) don't need TLS.
    if (!host || host === "localhost" || host === "127.0.0.1" || !host.includes(".")) return false;
  } catch (e) { return false; }
  return { rejectUnauthorized: false };
}
const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL, ssl: sslFor(DATABASE_URL), max: 3 }) : null;

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      pass_hash TEXT NOT NULL,
      consent_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS cvs (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

/* ---------- passwords and sessions ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");
}
function checkPassword(pw, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const key = crypto.scryptSync(pw, salt, expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(key, expected);
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3 || ' days')::interval)",
    [sha(token), userId, String(SESSION_DAYS)]
  );
  return token;
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isHttps(req) {
  return req.headers["x-forwarded-proto"] === "https";
}
function sessionCookie(req, token, maxAge) {
  return [
    "pcv_session=" + (token || ""),
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=" + maxAge,
    isHttps(req) ? "Secure" : "",
  ].filter(Boolean).join("; ");
}
async function currentUser(req) {
  const token = parseCookies(req).pcv_session;
  if (!token) return null;
  const r = await pool.query(
    "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()",
    [sha(token)]
  );
  return r.rows[0] || null;
}

/* ---------- simple rate limit for sign-in attempts ---------- */
const attempts = new Map();
function limited(key) {
  const now = Date.now();
  const rec = attempts.get(key) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  attempts.set(key, rec);
  return rec.n > 20;
}
let lastSweep = 0;
function sweep() {
  const now = Date.now();
  if (now - lastSweep < 30 * 60 * 1000) return;
  lastSweep = now;
  for (const [k, v] of attempts) if (now - v.t > 15 * 60 * 1000) attempts.delete(k);
  pool.query("DELETE FROM sessions WHERE expires_at < now()").catch(() => {});
}

/* ---------- http helpers ---------- */
function send(res, status, body, headers) {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }, headers || {}));
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch (e) { reject(Object.assign(new Error("bad json"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}
// Blocks cross-site form posts: state-changing calls must be JSON from this origin.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}
const emailOk = (e) => typeof e === "string" && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const clientIp = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

/* ---------- API ---------- */
async function api(req, res, route) {
  const method = req.method;
  if (method !== "GET") {
    if (!sameOrigin(req)) return send(res, 403, { error: "Request blocked." });
    if (!/application\/json/.test(req.headers["content-type"] || "")) return send(res, 415, { error: "Send JSON." });
  }

  if (route === "/api/me" && method === "GET") {
    const u = await currentUser(req);
    return send(res, 200, { user: u ? { name: u.name, email: u.email } : null });
  }

  if (route === "/api/signup" && method === "POST") {
    if (limited("ip:" + clientIp(req))) return send(res, 429, { error: "Too many tries. Please wait a few minutes." });
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    const name = String(b.name || "").trim().slice(0, 120);
    const password = String(b.password || "");
    if (!emailOk(email)) return send(res, 400, { error: "Please enter a valid email." });
    if (password.length < 8 || password.length > 200) return send(res, 400, { error: "Use a password of at least 8 characters." });
    if (b.consent !== true) return send(res, 400, { error: "Please tick the consent box to create an account." });
    let user;
    try {
      const r = await pool.query(
        "INSERT INTO users (email, name, pass_hash, consent_at) VALUES ($1, $2, $3, now()) RETURNING id, email, name",
        [email, name, hashPassword(password)]
      );
      user = r.rows[0];
    } catch (e) {
      if (e.code === "23505") return send(res, 409, { error: "An account with this email already exists. Try logging in." });
      throw e;
    }
    const token = await createSession(user.id);
    return send(res, 201, { user: { name: user.name, email: user.email } }, { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
  }

  if (route === "/api/login" && method === "POST") {
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    if (limited("ip:" + clientIp(req)) || limited("em:" + email)) return send(res, 429, { error: "Too many tries. Please wait a few minutes." });
    const r = await pool.query("SELECT id, email, name, pass_hash FROM users WHERE email = $1", [email]);
    const u = r.rows[0];
    const ok = u ? checkPassword(String(b.password || ""), u.pass_hash) : (hashPassword("x"), false);
    if (!ok) return send(res, 401, { error: "That email and password don't match." });
    const token = await createSession(u.id);
    return send(res, 200, { user: { name: u.name, email: u.email } }, { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
  }

  if (route === "/api/logout" && method === "POST") {
    const token = parseCookies(req).pcv_session;
    if (token) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [sha(token)]);
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  const user = await currentUser(req);
  if (!user) return send(res, 401, { error: "Please log in." });

  if (route === "/api/cv" && method === "GET") {
    const r = await pool.query("SELECT data, updated_at FROM cvs WHERE user_id = $1", [user.id]);
    return send(res, 200, r.rows[0] ? { cv: r.rows[0].data, updatedAt: r.rows[0].updated_at } : { cv: null });
  }

  if (route === "/api/cv" && method === "PUT") {
    const b = await readJson(req);
    if (!b || typeof b.cv !== "object" || b.cv === null || Array.isArray(b.cv)) return send(res, 400, { error: "Missing CV data." });
    const json = JSON.stringify(b.cv);
    if (json.length > MAX_CV) return send(res, 413, { error: "This CV is too large to save. Try a smaller photo." });
    await pool.query(
      "INSERT INTO cvs (user_id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()",
      [user.id, json]
    );
    return send(res, 200, { ok: true });
  }

  if (route === "/api/account" && method === "GET") {
    // Data export: everything stored about this person.
    const r = await pool.query("SELECT data FROM cvs WHERE user_id = $1", [user.id]);
    return send(res, 200, { account: { name: user.name, email: user.email }, cv: r.rows[0] ? r.rows[0].data : null });
  }

  if (route === "/api/account" && method === "DELETE") {
    await pool.query("DELETE FROM users WHERE id = $1", [user.id]); // cascades to sessions and cvs
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  return send(res, 404, { error: "Not found." });
}

/* ---------- static page ---------- */
const PUBLIC = path.join(__dirname, "..", "public");
let INDEX = null;
function indexHtml() { if (!INDEX) INDEX = fs.readFileSync(path.join(PUBLIC, "index.html")); return INDEX; }
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

let ready = null;
function ensureDb() {
  if (!pool) return Promise.reject(Object.assign(new Error("The database isn't connected yet."), { status: 503 }));
  if (!ready) ready = migrate().catch((e) => { ready = null; throw e; });
  return ready;
}

// route: the path to handle, e.g. "/api/login". Defaults to the request URL.
async function handle(req, res, route) {
  route = route || new URL(req.url, "http://localhost").pathname;
  try {
    if (req.headers["x-forwarded-proto"] === "https") res.setHeader("Strict-Transport-Security", "max-age=15552000");
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    if (route === "/healthz" || route === "/api/healthz") {
      await ensureDb();
      await pool.query("SELECT 1");
      return send(res, 200, "ok");
    }
    if (route.startsWith("/api/")) {
      await ensureDb();
      sweep();
      return await api(req, res, route);
    }
    if (req.method === "GET" && (route === "/" || route === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(indexHtml());
    }
    return send(res, 404, "Not found");
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? "Something went wrong. Please try again." : e.message });
  }
}

module.exports = { handle, ensureDb };
