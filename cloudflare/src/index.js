// Stubs multi-user API — Cloudflare Worker + D1.
//
//   POST /api/auth/signup | login | login-or-signup | logout
//                                                    email/password accounts (PBKDF2 + sessions);
//                                                    login-or-signup logs in existing users,
//                                                    creates the account otherwise (one form)
//   POST /api/auth/email-code/request | verify     passwordless 6-digit email code sign-in
//   GET  /api/auth/me
//   POST /api/auth/reset-request | reset           (email via Resend when configured)
//   PUT  /api/me/profile                           display name + public profile slug
//   POST /api/me/feed-token/rotate                 private calendar-feed token
//   GET/POST        /api/concerts                  my concerts (dedupe on create)
//   POST            /api/concerts/import           bulk import (CSV/ICS parsed client-side)
//   PUT/DELETE      /api/concerts/:id
//   GET             /api/concerts/export.csv       my concerts as CSV
//   GET             /api/feed/:token.ics           subscribable calendar feed (token = secret)
//   GET             /api/public/:slug              public profile, only if the user opted in
//   GET             /api/search/ticketmaster|songkick|setlistfm?q=&from=&to=
//                                                    live event search; keys stay server-side
//
// Secrets (wrangler secret put): TICKETMASTER_API_KEY, SONGKICK_API_KEY,
// SETLISTFM_API_KEY, RESEND_API_KEY + MAIL_FROM (optional, password-reset email).
// Config vars: APP_BASE_URL, ALLOWED_ORIGINS, CF_ACCESS_ENABLED (see wrangler.toml).

const SESSION_MS = 30 * 24 * 3600 * 1000;
const PBKDF2_ITERS = 100_000;
const COOKIE = "stubs_session";

// ---------- small helpers ----------
const enc = new TextEncoder();
const b64url = bytes => {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 0x8000) bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const unb64url = s => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4)), ch => ch.charCodeAt(0));
const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const newId = () => crypto.randomUUID();
const todayKey = () => new Date().toISOString().slice(0, 10);
const normKey = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const hhmm = s => { const m = String(s || "").match(/^(\d{1,2}):(\d{2})/); return m ? `${m[1].padStart(2, "0")}:${m[2]}` : ""; };
const httpsUrl = u => /^https:\/\//.test(u || "") ? u : "";
const isValidEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || "");
const isValidDateKey = s => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || "")) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, saltB64) {
  const salt = saltB64 ? unb64url(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PBKDF2_ITERS, hash: "SHA-256" }, key, 256);
  return { salt: b64url(salt), hash: b64url(new Uint8Array(bits)) };
}
async function verifyPassword(password, saltB64, hashB64) {
  const { hash } = await hashPassword(password, saltB64);
  if (hash.length !== hashB64.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ hashB64.charCodeAt(i);
  return diff === 0;
}
function dedupeKey(c) {
  if (c.url) return `u:${String(c.url).replace(/\/$/, "").toLowerCase()}`;
  const bands = [...(c.bands || [])].map(normKey).filter(Boolean).sort().join("+");
  return `${c.date || c.dateKey || ""}|${bands}|${normKey(c.venue)}`;
}
function splitBands(s) {
  if (Array.isArray(s)) return [...new Set(s.map(x => String(x).trim()).filter(Boolean))];
  return [...new Set(String(s || "").split(/\s+\/\s+|\s*[;|]\s*/).map(x => x.trim()).filter(Boolean))];
}
// One canonical concert shape, used by the API, imports, and search results.
function normalizeCandidate(input) {
  if (!input || typeof input !== "object") return null;
  const date = input.date || input.dateKey || "";
  if (!isValidDateKey(date)) return null;
  const bands = splitBands(input.bands);
  const title = String(input.title || "").trim();
  if (!bands.length && !title) return null;
  const source = /^[a-z0-9_-]{1,30}$/.test(String(input.source || "").toLowerCase()) ? String(input.source).toLowerCase() : "manual";
  const city = String(input.city || "").trim();
  const state = String(input.state || "").trim();
  const country = String(input.country || "").trim();
  const place = String(input.place || "").trim() || [city, state || country].filter(Boolean).join(", ");
  let status = String(input.status || "").toLowerCase();
  if (!["past", "upcoming", "cancelled"].includes(status)) status = date > todayKey() ? "upcoming" : "past";
  return {
    source, externalId: String(input.externalId || input.external_id || "").trim(),
    date, bands, title,
    venue: String(input.venue || "").trim(), city, state, country, place,
    url: httpsUrl(String(input.url || "").trim()),
    startTime: hhmm(input.startTime || input.startT || ""),
    doorsTime: hhmm(input.doorsTime || input.doorsT || ""),
    status, image: httpsUrl(String(input.image || "").trim()),
  };
}
function doorsFromText(text, startT) {
  text = text || "";
  const rel = text.match(/doors?(?:\s+open)?\s+(half an|\d+|[a-z-]+)\s+(hours?|minutes?|mins?)\s+(?:before|prior)/i);
  if (rel && startT) {
    let mins;
    if (rel[1].toLowerCase() === "half an") mins = 30;
    else { const w = { a: 1, an: 1, one: 1, two: 2, thirty: 30 }; const n = /^\d+$/.test(rel[1]) ? +rel[1] : w[rel[1].toLowerCase()]; mins = n ? (rel[2].toLowerCase().startsWith("h") ? n * 60 : n) : 0; }
    if (mins && mins <= 180) { const [h, m] = startT.split(":").map(Number); const t = h * 60 + m - mins; return t >= 0 ? `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}` : ""; }
  }
  const m = text.match(/doors?(?:\s+open)?(?:\s+at)?\s*[:\-@]?\s*(\d{1,2})(?::(\d\d))?\s*([ap]\.?m\.?)?/i);
  if (!m) return "";
  let h = +m[1]; const mins = +(m[2] || 0), ap = (m[3] || "").toLowerCase();
  if (ap.startsWith("p") && h < 12) h += 12;
  else if (ap.startsWith("a") && h === 12) h = 0;
  else if (!ap && h >= 1 && h <= 11) h += 12;
  return h < 24 && mins < 60 ? `${String(h).padStart(2, "0")}:${String(mins).padStart(2, "0")}` : "";
}

// ---------- search-result mapping (Ticketmaster / Songkick / setlist.fm) ----------
function mapTicketmasterEvent(ev) {
  const start = ev.dates?.start || {};
  const dateKey = start.localDate || "";
  const startT = hhmm(start.localTime);
  const notes = [ev.pleaseNote, ev.info].filter(Boolean).join(" ");
  let doorsT = hhmm(ev.dates?.doorsTimes?.localTime) || doorsFromText(notes, startT);
  if (doorsT === startT) doorsT = "";
  const v = (ev._embedded?.venues || [])[0] || {};
  const city = v.city?.name || "", state = v.state?.name || v.state?.code || "", country = v.country?.name || "";
  let bands = (ev._embedded?.attractions || []).map(a => a.name).filter(Boolean);
  if (!bands.length && ev.name) bands = [ev.name];
  const code = ev.dates?.status?.code || "";
  const img = (ev.images || []).filter(i => i.ratio === "16_9").sort((a, b) => (b.width || 0) - (a.width || 0))[0] || (ev.images || [])[0];
  return normalizeCandidate({
    source: "ticketmaster", externalId: ev.id || "", dateKey, startT, doorsT, bands,
    title: ev.name && !bands.includes(ev.name) ? ev.name : "", venue: v.name || "", city, state, country,
    url: httpsUrl(ev.url), image: img?.url || "",
    status: code === "cancelled" ? "cancelled" : dateKey > todayKey() ? "upcoming" : "past",
  });
}
function mapSongkickEvent(ev) {
  const start = ev.start || {};
  const dateKey = start.date || "";
  const perf = [...(ev.performance || [])].sort((a, b) => (a.billingIndex || 99) - (b.billingIndex || 99));
  const bands = perf.map(x => x.artist?.displayName).filter(Boolean);
  const venue = ev.venue || {};
  const city = venue.city || ev.location?.city || "";
  return normalizeCandidate({
    source: "songkick", externalId: String(ev.id || ""), dateKey, startT: hhmm(start.time), bands,
    title: ev.displayName && bands.length && !bands.some(b => ev.displayName.startsWith(b)) ? ev.displayName : "",
    venue: venue.displayName || "", city, url: httpsUrl(ev.uri),
    status: dateKey > todayKey() ? "upcoming" : "past",
  });
}
const dmyOf = iso => iso ? iso.split("-").reverse().join("-") : "";
function mapSetlistFmEvent(sl) {
  const [dd, mm, yyyy] = String(sl.eventDate || "").split("-");
  const dateKey = yyyy ? `${yyyy}-${mm}-${dd}` : "";
  const c = sl.venue?.city || {};
  return normalizeCandidate({
    source: "setlistfm", externalId: sl.id || "", dateKey,
    bands: sl.artist?.name ? [sl.artist.name] : [], title: sl.tour?.name || "",
    venue: sl.venue?.name || "", city: c.name || "", state: c.state || "", country: c.country?.name || "",
    url: httpsUrl(sl.url), status: dateKey > todayKey() ? "upcoming" : "past",
  });
}

// ---------- ICS / CSV export ----------
const escICS = s => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
function foldICS(line) {
  const out = []; let cur = "";
  for (const ch of line) {
    if (enc.encode(cur + ch).length > 75) { out.push(cur); cur = " " + ch; } else cur += ch;
  }
  out.push(cur); return out;
}
function buildICS(concerts) {
  const lines = ["BEGIN:VCALENDAR", "PRODID:-//Stubs Concerts//EN", "VERSION:2.0", "CALSCALE:GREGORIAN"];
  const pad = n => String(n).padStart(2, "0");
  const fmtD = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  for (const c of concerts) {
    if (!isValidDateKey(c.date)) continue;
    const [y, mo, da] = c.date.split("-").map(Number);
    const bands = c.bands || [];
    const summary = [bands.join(" / ") || c.title || "Concert", c.venue ? `@ ${c.venue}` : ""].join(" ").trim();
    lines.push("BEGIN:VEVENT", `UID:${c.id}@stubs.app`, `SUMMARY:${escICS(summary)}`);
    if (c.startTime) {
      const [h, mi] = c.startTime.split(":").map(Number);
      const st = new Date(y, mo - 1, da, h, mi), en = new Date(st.getTime() + 3 * 3600e3);
      const f = d => `${fmtD(d)}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
      lines.push(`DTSTART:${f(st)}`, `DTEND:${f(en)}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${fmtD(new Date(y, mo - 1, da))}`, `DTEND;VALUE=DATE:${fmtD(new Date(y, mo - 1, da + 1))}`);
    }
    const loc = [c.venue, c.place].filter(Boolean).join(", ");
    if (loc) lines.push(`LOCATION:${escICS(loc)}`);
    const notes = [];
    if (c.doorsTime) notes.push(`Doors ${c.doorsTime}`);
    if (c.startTime && c.startTime !== c.doorsTime) notes.push(`Show ${c.startTime}`);
    if (c.url) notes.push(c.url);
    if (notes.length) lines.push(`DESCRIPTION:${escICS(notes.join("\n"))}`);
    let trig = -60;
    if (c.doorsTime && c.startTime && c.doorsTime !== c.startTime) {
      const [h1, m1] = c.doorsTime.split(":").map(Number), [h2, m2] = c.startTime.split(":").map(Number);
      const gap = (h2 * 60 + m2) - (h1 * 60 + m1);
      if (gap > 0 && gap <= 720) trig = -gap;
    }
    lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escICS(summary)}`, `TRIGGER:-PT${Math.abs(trig)}M`, "END:VALARM", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.flatMap(foldICS).join("\r\n") + "\r\n";
}
const csvCell = v => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
function concertsToCsv(concerts) {
  const head = ["Start Date", "End Date", "Nonstandard Concert Type", "Status", "Concert Name", "Bands Seen", "Bands Not Seen", "Venue", "Location", "URL", "Source", "External ID", "Start Time", "Doors Time"];
  const rows = concerts.map(c => {
    const [yy, mm, dd] = (c.date || "").split("-");
    return [yy ? `${mm}/${dd}/${yy}` : "", "", "", c.status === "cancelled" ? "Cancelled" : c.status === "upcoming" ? "Upcoming" : "Past",
      c.title || "", (c.bands || []).join(" / "), "", c.venue || "", c.place || [c.city, c.state || c.country].filter(Boolean).join(", "),
      c.url || "", c.source || "", c.externalId || "", c.startTime || "", c.doorsTime || ""].map(csvCell).join(",");
  });
  return [head.map(csvCell).join(","), ...rows].join("\n") + "\n";
}

// ---------- database ----------
const q = {
  userByEmail: "SELECT * FROM users WHERE lower(email) = lower(?)",
  userById: "SELECT * FROM users WHERE id = ?",
  userByFeed: "SELECT * FROM users WHERE feed_token = ?",
  userBySlug: "SELECT * FROM users WHERE public_slug = ?",
  insertUser: "INSERT INTO users (id,email,password_hash,password_salt,display_name,feed_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  updateProfile: "UPDATE users SET display_name = ?, is_public = ?, public_slug = ?, updated_at = ? WHERE id = ?",
  updateFeed: "UPDATE users SET feed_token = ?, updated_at = ? WHERE id = ?",
  updatePassword: "UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?",
  insertSession: "INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)",
  sessionUser: "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
  deleteSession: "DELETE FROM sessions WHERE token_hash = ?",
  deleteUserSessions: "DELETE FROM sessions WHERE user_id = ?",
  insertReset: "INSERT INTO password_resets (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)",
  resetGet: "SELECT * FROM password_resets WHERE token_hash = ? AND expires_at > ?",
  deleteReset: "DELETE FROM password_resets WHERE token_hash = ?",
  emailCodeGet: "SELECT * FROM email_codes WHERE email = ?",
  emailCodePut: "INSERT INTO email_codes (email,code_hash,expires_at,attempts,created_at) VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = excluded.attempts, created_at = excluded.created_at",
  emailCodeDel: "DELETE FROM email_codes WHERE email = ?",
  rateGet: "SELECT count, reset_at FROM rate_limits WHERE key = ?",
  ratePut: "INSERT INTO rate_limits (key,count,reset_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at",
  concertByDedupe: "SELECT * FROM concerts WHERE user_id = ? AND dedupe_key = ?",
  concertById: "SELECT * FROM concerts WHERE id = ? AND user_id = ?",
  concertList: "SELECT * FROM concerts WHERE user_id = ? ORDER BY date DESC, created_at DESC",
  insertConcert: "INSERT INTO concerts (id,user_id,dedupe_key,source,external_id,date,bands,title,venue,city,state,country,place,url,start_time,doors_time,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  updateConcert: "UPDATE concerts SET dedupe_key = ?,source = ?,external_id = ?,date = ?,bands = ?,title = ?,venue = ?,city = ?,state = ?,country = ?,place = ?,url = ?,start_time = ?,doors_time = ?,status = ?,updated_at = ? WHERE id = ? AND user_id = ?",
  deleteConcert: "DELETE FROM concerts WHERE id = ? AND user_id = ?",
};
const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
const all = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results || [];
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
const now = () => Date.now();
function rowToConcert(r) {
  let bands = [];
  try { bands = JSON.parse(r.bands || "[]"); } catch (e) { bands = []; }
  return {
    id: r.id, source: r.source, externalId: r.external_id, date: r.date, bands,
    title: r.title, venue: r.venue, city: r.city, state: r.state, country: r.country, place: r.place,
    url: r.url, startTime: r.start_time, doorsTime: r.doors_time, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
const concertParams = (userId, c) => [c.source, c.externalId, c.date, JSON.stringify(c.bands), c.title, c.venue, c.city, c.state, c.country, c.place, c.url, c.startTime, c.doorsTime, c.status];
async function checkRate(db, key, limit, windowMs) {
  const t = now();
  const row = await first(db, q.rateGet, key);
  if (!row || row.reset_at <= t) {
    await run(db, q.ratePut, key, 1, t + windowMs);
    return true;
  }
  const count = row.count + 1;
  await run(db, q.ratePut, key, count, row.reset_at);
  return count <= limit;
}

// ---------- http plumbing ----------
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const url = new URL(request.url);
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (origin && (origin === url.origin || allowed.includes(origin))) {
    return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS", "Vary": "Origin" };
  }
  return {};
}
function respond(request, env, body, status = 200, headers = {}) {
  const isJson = typeof body === "object";
  return new Response(isJson ? JSON.stringify(body) : body, {
    status,
    headers: { "Content-Type": isJson ? "application/json" : "text/plain; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(request, env), ...headers },
  });
}
const err = (request, env, status, message) => respond(request, env, { error: message }, status);
async function readJson(request) {
  try { return await request.json(); } catch (e) { return null; }
}
function cookieToken(request) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, v] = part.trim().split("=");
    if (k === COOKIE && v) return decodeURIComponent(v);
  }
  return "";
}
function sessionCookie(request, token, maxAgeSec) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}
const publicUser = u => u && ({
  id: u.id, email: u.email, displayName: u.display_name || "", isPublic: !!u.is_public,
  publicSlug: u.public_slug || "", hasFeed: !!u.feed_token,
});
async function createSession(request, env, userId) {
  const token = randomToken(32);
  const exp = now() + SESSION_MS;
  await run(env.DB, q.insertSession, await sha256hex(token), userId, exp, now());
  return sessionCookie(request, token, Math.floor(SESSION_MS / 1000));
}
async function getOrCreateAccessUser(env, email) {
  let user = await first(env.DB, q.userByEmail, email);
  if (!user) {
    const t = now();
    user = { id: newId(), email, password_hash: null, password_salt: null, display_name: email.split("@")[0], feed_token: randomToken(24), created_at: t, updated_at: t };
    await run(env.DB, q.insertUser, user.id, user.email, null, null, user.display_name, user.feed_token, t, t);
    user = await first(env.DB, q.userById, user.id);
  }
  return user;
}
async function authUser(request, env) {
  // Cloudflare Access (only when explicitly enabled — the header is trustworthy
  // solely when Access terminates in front of this Worker).
  if (env.CF_ACCESS_ENABLED === "1") {
    const email = (request.headers.get("Cf-Access-Authenticated-User-Email") || "").trim().toLowerCase();
    if (email && isValidEmail(email)) return getOrCreateAccessUser(env, email);
  }
  const token = cookieToken(request);
  if (!token) return null;
  return (await first(env.DB, q.sessionUser, await sha256hex(token), now())) || null;
}
async function requireAuth(request, env) {
  const user = await authUser(request, env);
  return user ? { user } : { error: err(request, env, 401, "Please log in.") };
}
const clientIp = request => request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";

// ---------- route handlers ----------
const generateEmailCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
const emailCodeHash = (email, code) => sha256hex(`${email}:${code}`);
async function sendEmail(env, { to, subject, text }) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to, subject, text }),
    });
    return r.ok;
  } catch (e) { return false; }
}
async function createPasswordUser(env, { email, password, displayName = "" }) {
  const { salt, hash } = await hashPassword(password);
  const t = now();
  const user = {
    id: newId(), email, password_hash: hash, password_salt: salt,
    display_name: String(displayName || "").trim().slice(0, 80), feed_token: randomToken(24),
    created_at: t, updated_at: t,
  };
  await run(env.DB, q.insertUser, user.id, user.email, user.password_hash, user.password_salt, user.display_name, user.feed_token, t, t);
  return user;
}
async function handleSignup(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const password = String(body?.password || "");
  if (!isValidEmail(email)) return err(request, env, 400, "Enter a valid email address.");
  if (password.length < 8) return err(request, env, 400, "Password needs to be at least 8 characters.");
  if (!(await checkRate(env.DB, `signup:${clientIp(request)}`, 5, 600_000))) return err(request, env, 429, "Too many tries — wait a few minutes.");
  if (await first(env.DB, q.userByEmail, email)) return err(request, env, 409, "An account with that email already exists. Try logging in.");
  const user = await createPasswordUser(env, { email, password, displayName: body?.displayName });
  const cookie = await createSession(request, env, user.id);
  return respond(request, env, { user: publicUser(user) }, 201, { "Set-Cookie": cookie });
}
async function handleLogin(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const password = String(body?.password || "");
  if (!(await checkRate(env.DB, `login:${email}|${clientIp(request)}`, 10, 600_000))) return err(request, env, 429, "Too many tries — wait a few minutes.");
  const user = email ? await first(env.DB, q.userByEmail, email) : null;
  const ok = user?.password_hash && user?.password_salt ? await verifyPassword(password, user.password_salt, user.password_hash) : false;
  if (!ok) return err(request, env, 401, "Email or password is incorrect.");
  const cookie = await createSession(request, env, user.id);
  return respond(request, env, { user: publicUser(user) }, 200, { "Set-Cookie": cookie });
}
// One form for everybody: log in when the account exists, create it otherwise.
async function handleLoginOrSignup(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const password = String(body?.password || "");
  if (!isValidEmail(email)) return err(request, env, 400, "Enter a valid email address.");
  if (password.length < 8) return err(request, env, 400, "Password needs to be at least 8 characters.");
  if (!(await checkRate(env.DB, `login-or-signup:${email}|${clientIp(request)}`, 10, 600_000))) return err(request, env, 429, "Too many tries — wait a few minutes.");
  const existing = await first(env.DB, q.userByEmail, email);
  if (existing) {
    if (!existing.password_hash) {
      return respond(request, env, { error: "This account signs in with email codes — use “Email me a sign-in code” below.", code: "use_email_code" }, 409);
    }
    const ok = await verifyPassword(password, existing.password_salt, existing.password_hash);
    if (!ok) return err(request, env, 401, "That password isn’t right for this account.");
    const cookie = await createSession(request, env, existing.id);
    return respond(request, env, { user: publicUser(existing), created: false }, 200, { "Set-Cookie": cookie });
  }
  const user = await createPasswordUser(env, { email, password, displayName: body?.displayName });
  const cookie = await createSession(request, env, user.id);
  return respond(request, env, { user: publicUser(user), created: true }, 201, { "Set-Cookie": cookie });
}
// Passwordless sign-in: a 6-digit code emailed to the user (new accounts are
// created on first verification, so the same flow covers sign-up and login).
async function handleEmailCodeRequest(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) return err(request, env, 400, "Enter a valid email address first.");
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return err(request, env, 503, "Email sign-in isn’t set up on the server yet (no mail provider configured).");
  if (!(await checkRate(env.DB, `emailcode:${email}`, 3, 3600_000))) return err(request, env, 429, "Too many codes requested — wait a bit and try again.");
  const code = generateEmailCode();
  await run(env.DB, q.emailCodePut, email, await emailCodeHash(email, code), now() + 600_000, 0, now());
  const sent = await sendEmail(env, {
    to: email, subject: "Your Stubs sign-in code",
    text: `Your Stubs sign-in code is ${code}.\n\nIt expires in 10 minutes. If you didn't ask for this, ignore this email — nobody can sign in without the code.`,
  });
  if (!sent) return err(request, env, 502, "Couldn’t send that email — try again in a bit.");
  return respond(request, env, { ok: true, message: "Code sent — check your inbox (and spam folder)." });
}
async function handleEmailCodeVerify(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const code = String(body?.code || "").replace(/\D/g, "");
  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) return err(request, env, 400, "Enter your email and the 6-digit code.");
  const row = await first(env.DB, q.emailCodeGet, email);
  if (!row || row.expires_at <= now()) return err(request, env, 400, "That code is invalid or expired. Request a new one.");
  if (row.attempts >= 5) {
    await run(env.DB, q.emailCodeDel, email);
    return err(request, env, 400, "Too many wrong tries — request a new code.");
  }
  if ((await emailCodeHash(email, code)) !== row.code_hash) {
    await run(env.DB, q.emailCodePut, email, row.code_hash, row.expires_at, row.attempts + 1, row.created_at);
    return err(request, env, 401, "That code isn’t right.");
  }
  await run(env.DB, q.emailCodeDel, email);
  const existing = await first(env.DB, q.userByEmail, email);
  const user = existing || (await getOrCreateAccessUser(env, email));
  const cookie = await createSession(request, env, user.id);
  return respond(request, env, { user: publicUser(user), created: !existing }, 200, { "Set-Cookie": cookie });
}
async function handleResetRequest(request, env) {
  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  await checkRate(env.DB, `reset:${email}`, 3, 3600_000);
  const user = email ? await first(env.DB, q.userByEmail, email) : null;
  if (user) {
    const token = randomToken(32);
    await run(env.DB, q.insertReset, await sha256hex(token), user.id, now() + 3600_000, now());
    const base = (env.APP_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
    await sendEmail(env, {
      to: email, subject: "Reset your Stubs password",
      text: `Reset your password (link valid for 1 hour):\n\n${base}/#reset=${token}\n\nIf you didn't ask for this, ignore this email.`,
    });
  }
  return respond(request, env, { ok: true, message: "If an account with that email exists, a reset link is on its way." });
}
async function handleReset(request, env) {
  const body = await readJson(request);
  const token = String(body?.token || "");
  const password = String(body?.password || "");
  if (password.length < 8) return err(request, env, 400, "Password needs to be at least 8 characters.");
  if (!token) return err(request, env, 400, "Missing reset token.");
  const tokenHash = await sha256hex(token);
  const row = await first(env.DB, q.resetGet, tokenHash, now());
  if (!row) return err(request, env, 400, "That reset link is invalid or expired. Request a new one.");
  const { salt, hash } = await hashPassword(password);
  await run(env.DB, q.updatePassword, hash, salt, now(), row.user_id);
  await run(env.DB, q.deleteReset, tokenHash);
  await run(env.DB, q.deleteUserSessions, row.user_id);
  return respond(request, env, { ok: true });
}
async function listUserConcerts(db, userId) {
  return (await all(db, q.concertList, userId)).map(rowToConcert);
}
async function insertConcert(db, userId, c) {
  const t = now();
  const row = { id: newId(), user_id: userId, dedupe_key: dedupeKey(c), ...c, created_at: t, updated_at: t };
  await run(db, q.insertConcert, row.id, userId, row.dedupe_key, ...concertParams(userId, c), t, t);
  return rowToConcert((await first(db, q.concertById, row.id, userId)) || row);
}
async function handleSearch(request, env, user, url, kind) {
  if (!(await checkRate(env.DB, `search:${user.id}`, 60, 60_000))) return err(request, env, 429, "Search is rate-limited — wait a moment.");
  const qText = (url.searchParams.get("q") || "").trim();
  if (!qText) return err(request, env, 400, "Missing ?q= artist or event name.");
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const size = Math.min(50, Math.max(1, parseInt(url.searchParams.get("size") || "25", 10) || 25));
  let apiUrl, headers = {}, mapFn, keyName, label;
  if (kind === "ticketmaster") {
    keyName = "TICKETMASTER_API_KEY"; label = "Ticketmaster";
    if (!env.TICKETMASTER_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({ apikey: env.TICKETMASTER_API_KEY, keyword: qText, size: String(size), sort: "date,asc" });
    if (from) p.set("startDateTime", `${from}T00:00:00Z`);
    if (to) p.set("endDateTime", `${to}T23:59:59Z`);
    apiUrl = `https://app.ticketmaster.com/discovery/v2/events.json?${p}`;
    mapFn = ev => mapTicketmasterEvent(ev);
  } else if (kind === "songkick") {
    keyName = "SONGKICK_API_KEY"; label = "Songkick";
    if (!env.SONGKICK_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({ apikey: env.SONGKICK_API_KEY, query: qText, per_page: String(size) });
    if (from) p.set("min_date", from);
    if (to) p.set("max_date", to);
    apiUrl = `https://api.songkick.com/api/3.0/search/events.json?${p}`;
    mapFn = ev => mapSongkickEvent(ev);
  } else {
    keyName = "SETLISTFM_API_KEY"; label = "setlist.fm";
    if (!env.SETLISTFM_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({ artistName: qText, p: "1" });
    if (from && from === to) p.set("date", dmyOf(from));
    else { if (from) p.append("date=>", dmyOf(from)); if (to) p.append("date=<=", dmyOf(to)); }
    apiUrl = `https://api.setlist.fm/rest/1.0/search/setlists?${p}`;
    headers = { "x-api-key": env.SETLISTFM_API_KEY, Accept: "application/json" };
    mapFn = sl => mapSetlistFmEvent(sl);
  }
  const upstream = await fetch(apiUrl, { headers }).catch(() => null);
  if (!upstream) return err(request, env, 502, `${label} search couldn't be reached.`);
  if (upstream.status === 401 || upstream.status === 403) return err(request, env, 502, `${label} rejected the server's API key.`);
  if (!upstream.ok) return err(request, env, 502, `${label} search failed (HTTP ${upstream.status}).`);
  const j = await upstream.json().catch(() => ({}));
  const rawList = kind === "ticketmaster" ? (j._embedded?.events || [])
    : kind === "songkick" ? (j.resultsPage?.results?.event || [])
    : (j.setlist || []);
  const results = rawList.map(mapFn).filter(c => c && (!c.image || true));
  return respond(request, env, { results, source: kind });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "") || "/";
    const method = request.method.toUpperCase();
    try {
      if (method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
      if (!path.startsWith("/api/")) {
        if (path === "/api/health") return respond(request, env, { ok: true, service: "stubs" });
        return respond(request, env, "Stubs API — see /api/health.\n", 404);
      }
      if (method === "GET" && path === "/api/health") return respond(request, env, { ok: true, service: "stubs", time: new Date().toISOString() });

      // public feed by secret token, and public profiles: no session needed
      const feedMatch = path.match(/^\/api\/feed\/([^/]+)\.ics$/);
      if (method === "GET" && feedMatch) {
        const user = await first(env.DB, q.userByFeed, decodeURIComponent(feedMatch[1]));
        if (!user) return err(request, env, 404, "No such calendar feed.");
        const mine = (await listUserConcerts(env.DB, user.id))
          .filter(c => c.status !== "cancelled" && c.date >= todayKey()).reverse();
        return respond(request, env, buildICS(mine), 200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="stubs.ics"' });
      }
      const publicMatch = path.match(/^\/api\/public\/([^/]+)$/);
      if (method === "GET" && publicMatch) {
        const user = await first(env.DB, q.userBySlug, decodeURIComponent(publicMatch[1]));
        if (!user || !user.is_public) return err(request, env, 404, "No such public profile.");
        return respond(request, env, { profile: { displayName: user.display_name || "", slug: user.public_slug }, concerts: await listUserConcerts(env.DB, user.id) });
      }

      // auth
      if (method === "POST" && path === "/api/auth/signup") return handleSignup(request, env);
      if (method === "POST" && path === "/api/auth/login") return handleLogin(request, env);
      if (method === "POST" && path === "/api/auth/login-or-signup") return handleLoginOrSignup(request, env);
      if (method === "POST" && path === "/api/auth/email-code/request") return handleEmailCodeRequest(request, env);
      if (method === "POST" && path === "/api/auth/email-code/verify") return handleEmailCodeVerify(request, env);
      if (method === "POST" && path === "/api/auth/logout") {
        const token = cookieToken(request);
        if (token) await run(env.DB, q.deleteSession, await sha256hex(token));
        return respond(request, env, { ok: true }, 200, { "Set-Cookie": sessionCookie(request, "", 0) });
      }
      if (method === "POST" && path === "/api/auth/reset-request") return handleResetRequest(request, env);
      if (method === "POST" && path === "/api/auth/reset") return handleReset(request, env);
      if (method === "GET" && path === "/api/auth/me") {
        const user = await authUser(request, env);
        if (!user) return respond(request, env, { user: null }, 401);
        const extra = {};
        if (env.CF_ACCESS_ENABLED === "1" && request.headers.get("Cf-Access-Authenticated-User-Email")) {
          extra["Set-Cookie"] = await createSession(request, env, user.id);
        }
        return respond(request, env, { user: publicUser(user), feedPath: user.feed_token ? `/api/feed/${user.feed_token}.ics` : null }, 200, extra);
      }

      // everything below needs a login
      const { user, error } = await requireAuth(request, env);
      if (error) return error;

      if (method === "PUT" && path === "/api/me/profile") {
        const body = await readJson(request);
        if (!body) return err(request, env, 400, "Invalid JSON.");
        const displayName = String(body.displayName ?? user.display_name ?? "").trim().slice(0, 80);
        const isPublic = body.isPublic ? 1 : 0;
        let slug = String(body.publicSlug ?? user.public_slug ?? "").trim().toLowerCase();
        if (isPublic) {
          if (!slug) slug = `${normKey(user.email.split("@")[0]) || "fan"}-${randomToken(3).toLowerCase()}`;
          if (!/^[a-z0-9][a-z0-9-]{2,30}$/.test(slug)) return err(request, env, 400, "Public link slug: 3–31 letters, numbers and dashes, starting with a letter or number.");
          const clash = await first(env.DB, q.userBySlug, slug);
          if (clash && clash.id !== user.id) return err(request, env, 409, "That public link is taken — pick another.");
        }
        await run(env.DB, q.updateProfile, displayName, isPublic, slug || null, now(), user.id);
        return respond(request, env, { user: publicUser(await first(env.DB, q.userById, user.id)) });
      }
      if (method === "POST" && path === "/api/me/feed-token/rotate") {
        const token = randomToken(24);
        await run(env.DB, q.updateFeed, token, now(), user.id);
        return respond(request, env, { feedPath: `/api/feed/${token}.ics` });
      }

      const searchMatch = path.match(/^\/api\/search\/(ticketmaster|songkick|setlistfm)$/);
      if (method === "GET" && searchMatch) return handleSearch(request, env, user, url, searchMatch[1]);

      if (path === "/api/concerts" && method === "GET") {
        let mine = await listUserConcerts(env.DB, user.id);
        const qText = (url.searchParams.get("q") || "").toLowerCase();
        const year = url.searchParams.get("year") || "";
        const status = url.searchParams.get("status") || "";
        if (qText) mine = mine.filter(c => [c.title, c.venue, c.place, ...c.bands].join(" ").toLowerCase().includes(qText));
        if (year) mine = mine.filter(c => c.date.startsWith(year));
        if (status) mine = mine.filter(c => c.status === status);
        const total = mine.length;
        const limit = Math.min(2000, Math.max(1, parseInt(url.searchParams.get("limit") || "500", 10) || 500));
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        return respond(request, env, { concerts: mine.slice(offset, offset + limit), total });
      }
      if (path === "/api/concerts" && method === "POST") {
        const c = normalizeCandidate(await readJson(request));
        if (!c) return err(request, env, 400, "A concert needs a valid date and at least one artist or title.");
        const existing = await first(env.DB, q.concertByDedupe, user.id, dedupeKey(c));
        if (existing) return respond(request, env, { concert: rowToConcert(existing), created: false }, 200);
        return respond(request, env, { concert: await insertConcert(env.DB, user.id, c), created: true }, 201);
      }
      if (path === "/api/concerts/import" && method === "POST") {
        const body = await readJson(request);
        const list = Array.isArray(body?.concerts) ? body.concerts.slice(0, 5000) : null;
        if (!list) return err(request, env, 400, "Expected { concerts: [...] }.");
        let added = 0, skipped = 0, invalid = 0;
        for (const raw of list) {
          const c = normalizeCandidate(raw);
          if (!c) { invalid++; continue; }
          if (await first(env.DB, q.concertByDedupe, user.id, dedupeKey(c))) { skipped++; continue; }
          await insertConcert(env.DB, user.id, c); added++;
        }
        return respond(request, env, { added, skipped, invalid, total: list.length });
      }
      if (path === "/api/concerts/export.csv" && method === "GET") {
        const mine = await listUserConcerts(env.DB, user.id);
        return respond(request, env, concertsToCsv(mine), 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="stubs-concerts.csv"' });
      }
      const concertMatch = path.match(/^\/api\/concerts\/([^/]+)$/);
      if (concertMatch && method === "PUT") {
        const id = decodeURIComponent(concertMatch[1]);
        const existing = await first(env.DB, q.concertById, id, user.id);
        if (!existing) return err(request, env, 404, "No such concert.");
        const body = await readJson(request);
        const merged = { ...rowToConcert(existing), ...(body || {}) };
        const c = normalizeCandidate(merged);
        if (!c) return err(request, env, 400, "A concert needs a valid date and at least one artist or title.");
        const clash = await first(env.DB, q.concertByDedupe, user.id, dedupeKey(c));
        if (clash && clash.id !== id) return err(request, env, 409, "Another concert with the same date, artists and venue already exists.");
        await run(env.DB, q.updateConcert, dedupeKey(c), ...concertParams(user.id, c), now(), id, user.id);
        return respond(request, env, { concert: rowToConcert(await first(env.DB, q.concertById, id, user.id)) });
      }
      if (concertMatch && method === "DELETE") {
        const id = decodeURIComponent(concertMatch[1]);
        if (!(await first(env.DB, q.concertById, id, user.id))) return err(request, env, 404, "No such concert.");
        await run(env.DB, q.deleteConcert, id, user.id);
        return respond(request, env, { ok: true });
      }

      return err(request, env, 404, "Not found.");
    } catch (e) {
      console.error("stubs-api error", e);
      return err(request, env, 500, "Something went wrong on the server.");
    }
  },
};

export { dedupeKey, normalizeCandidate, mapTicketmasterEvent, mapSongkickEvent, mapSetlistFmEvent, buildICS, concertsToCsv, hashPassword, verifyPassword, isValidEmail, doorsFromText, generateEmailCode };
