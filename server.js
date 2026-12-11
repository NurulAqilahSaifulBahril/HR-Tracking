// Server for the HR Tracking portal (我的 HR Portal).
// Serves site/index.html and stores the page's data in NUrul_DB (table hr_portal_docs) through pg-proxy.
// The pg-proxy token stays on this server; the browser only calls the fixed endpoints below.
//
// Environment:
//   PORT            port to listen on (default 3020)
//   HOST            address to bind (default 127.0.0.1 locally, 0.0.0.0 on Railway)
//   APP_PASSWORD    password for the login prompt. Required when deployed; optional on localhost.
//   PG_PROXY_TOKEN  pg-proxy token for NUrul_DB. Locally it falls back to the HR System's lib/db.ts.
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");

const PORT = +process.env.PORT || 3020;
const DEPLOYED = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.HOST === "0.0.0.0");
const HOST = process.env.HOST || (DEPLOYED ? "0.0.0.0" : "127.0.0.1");
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const FILE = path.join(__dirname, "site", "index.html");
const HR_SYSTEM_DIR = process.env.HR_SYSTEM_DIR || "C:/Users/User/OneDrive/Documents/HR System";
const PROXY_URL = process.env.PG_PROXY_URL || "https://pg-proxy-production.up.railway.app/api/sql";
const DB_NAME = process.env.PG_PROXY_DB || "NUrul_DB";
const COLLECTIONS = new Set(["emps", "pay", "done", "files"]);
const ALLOWED_HOSTS = new Set(["127.0.0.1:" + PORT, "localhost:" + PORT]);

// Same token the HR System uses: env var first, else read it from the HR System's lib/db.ts (not copied here).
function loadToken() {
  if (process.env.PG_PROXY_TOKEN) return process.env.PG_PROXY_TOKEN;
  try {
    const src = fs.readFileSync(path.join(HR_SYSTEM_DIR, "lib", "db.ts"), "utf8");
    const m = src.match(/PROXY_TOKEN\s*=[\s\S]*?"([A-Za-z0-9._-]{20,})"/);
    return m ? m[1] : "";
  } catch { return ""; }
}
const TOKEN = loadToken();

async function sql(query, params = []) {
  const res = await fetch(PROXY_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ db_name: DB_NAME, sql: query, params }),
  });
  if (!res.ok) throw new Error("DB " + res.status + ": " + (await res.text()).slice(0, 300));
  return (await res.json()).rows || [];
}

let ready = null;
function ensureTable() {
  ready ??= sql(`CREATE TABLE IF NOT EXISTS hr_portal_docs (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (collection, id)
    )`).catch((e) => { ready = null; throw e; });
  return ready;
}

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 5e6) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

// Login: HTTP Basic auth, any username, password = APP_PASSWORD. Repeated failures from one IP are slowed down.
const failures = new Map(); // ip -> { n, until }
function clientIp(req) {
  // Railway's edge sets X-Real-IP; X-Forwarded-For's first entry can be supplied by the client.
  return String(req.headers["x-real-ip"] || req.socket.remoteAddress || "").trim();
}
function sameSecret(a, b) {
  const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
function checkAuth(req, res) {
  if (!APP_PASSWORD) {
    if (!DEPLOYED) return true; // localhost without a password: open, as before
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("APP_PASSWORD is not set on the server, so the portal is locked.");
    return false;
  }
  const ip = clientIp(req), f = failures.get(ip);
  if (f && f.until > Date.now()) {
    res.writeHead(429, { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "900" });
    res.end("Too many wrong passwords. Try again in 15 minutes.");
    return false;
  }
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  const pass = m ? Buffer.from(m[1], "base64").toString("utf8").replace(/^[^:]*:/, "") : null;
  if (pass !== null && sameSecret(pass, APP_PASSWORD)) { failures.delete(ip); return true; }
  if (pass !== null) {
    if (failures.size > 10000) failures.clear();
    const n = (f ? f.n : 0) + 1;
    failures.set(ip, { n, until: n >= 10 ? Date.now() + 15 * 60e3 : 0 });
  }
  res.writeHead(401, { "WWW-Authenticate": 'Basic realm="HR Tracking", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
  res.end("Login required.");
  return false;
}

http.createServer(async (req, res) => {
  if (!DEPLOYED && !ALLOWED_HOSTS.has(req.headers.host || "")) { res.writeHead(403); return res.end("Forbidden"); }
  if (req.url === "/healthz") { res.writeHead(200); return res.end("ok"); }
  if (!checkAuth(req, res)) return;
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return fs.createReadStream(FILE).pipe(res);
    }
    if (p === "/api/docs") {
      if (!TOKEN) return send(res, 503, { error: "No pg-proxy token found" });
      await ensureTable();
      if (req.method === "GET") {
        const rows = await sql(`SELECT collection, id, data FROM hr_portal_docs ORDER BY updated_at ASC`);
        return send(res, 200, { rows });
      }
      // Writes must be JSON so other sites can't post here without a (refused) CORS preflight.
      if (!/^application\/json/.test(req.headers["content-type"] || "")) return send(res, 415, { error: "JSON only" });
      const b = await readJson(req);
      if (!COLLECTIONS.has(b.collection) || typeof b.id !== "string" || !b.id || b.id.length > 200)
        return send(res, 400, { error: "Bad collection or id" });
      if (req.method === "PUT") {
        if (!b.data || typeof b.data !== "object") return send(res, 400, { error: "Bad data" });
        await sql(
          `INSERT INTO hr_portal_docs (collection, id, data) VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (collection, id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [b.collection, b.id, JSON.stringify(b.data)],
        );
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE") {
        await sql(`DELETE FROM hr_portal_docs WHERE collection = $1 AND id = $2`, [b.collection, b.id]);
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "Method not allowed" });
    }
    res.writeHead(404); res.end("Not found");
  } catch (e) {
    console.error(e.message);
    send(res, 500, { error: "Server error" });
  }
}).listen(PORT, HOST, () =>
  console.log("HR Portal on http://" + HOST + ":" + PORT +
    " (NUrul_DB " + (TOKEN ? "token set" : "NO TOKEN") + ", login " + (APP_PASSWORD ? "on" : DEPLOYED ? "LOCKED: set APP_PASSWORD" : "off") + ")"));
