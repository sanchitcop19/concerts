// Stubs multi-user API — Cloudflare Worker + D1.
//
//   POST /api/auth/signup | login | login-or-signup | logout
//                                                    email/password accounts (PBKDF2 + sessions);
//                                                    login-or-signup logs in existing users,
//                                                    creates the account otherwise (one form)
//   POST /api/auth/email-code/request | verify     passwordless 6-digit email code sign-in
//   GET  /api/auth/providers                       which sign-in methods are configured
//   GET  /api/auth/google/start | callback         one-click Google sign-in (OAuth2)
//   GET  /api/auth/me
//   POST /api/auth/reset-request | reset           (email via Resend when configured)
//   PUT  /api/me/profile                           display name + public profile slug
//   POST /api/me/feed-token/rotate                 private calendar-feed token
//   GET/POST        /api/concerts                  my concerts (dedupe on create)
//   POST            /api/concerts/import           bulk import (CSV/ICS parsed client-side)
//   PUT/DELETE      /api/concerts/:id
//   GET             /api/concerts/export.csv       my concerts as CSV
//   GET             /api/feed/:token.ics           subscribable calendar feed (token = secret)
//   GET/PUT/DELETE  /api/calendar                  my connected calendar feed (URL encrypted at rest)
//   POST            /api/calendar/sync             import now (also hourly via Cron Trigger)
//   GET             /api/public/:slug              public profile, only if the user opted in
//   GET             /api/search/ticketmaster|songkick|setlistfm?q=&from=&to=
//                                                    live event search; keys stay server-side
//   GET             /api/spotify/connect|callback  link Spotify (top artists feed recommendations)
//   GET|DELETE      /api/spotify/status            connection state / disconnect
//   GET             /api/recommendations?refresh=1 taste profile + scored upcoming shows (6h cache)
//   POST            /api/concerts/:id/setlist-playlist
//                                                    build a Spotify playlist from that show's
//                                                    setlist.fm setlist (created once, then reused)
//   GET             /api/discover?...              browse upcoming Ticketmaster shows with
//                                                    city/genre/type/price/weekend filters + sorts
//   GET|PUT         /api/decisions                 my interested/going/hidden decisions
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
    onSaleStart: /^\d{4}-\d{2}-\d{2}T/.test(String(input.onSaleStart || "")) ? String(input.onSaleStart) : "",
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
    url: httpsUrl(ev.url), image: img?.url || "", onSaleStart: ev.sales?.public?.startDateTime || "",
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
function mapSeatgeekEvent(ev) {
  const local = String(ev.datetime_local || "");
  const dateKey = local.slice(0, 10);
  const performers = [...(ev.performers || [])].sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0));
  const bands = performers.map(p => p.name).filter(Boolean);
  const venue = ev.venue || {};
  const titleRaw = ev.short_title || ev.title || "";
  return normalizeCandidate({
    source: "seatgeek", externalId: String(ev.id || ""), dateKey,
    startT: ev.time_tbd ? "" : hhmm(local.slice(11, 16)), bands,
    title: bands.length && (bands.includes(titleRaw) || bands.join(" / ") === titleRaw) ? "" : titleRaw,
    venue: venue.name || "", city: venue.city || "", state: venue.state || "",
    country: venue.country === "US" ? "United States" : (venue.country || ""),
    url: httpsUrl(ev.url), onSaleStart: /T/.test(ev.announce_date || "") ? ev.announce_date : "",
    status: dateKey > todayKey() ? "upcoming" : "past",
  });
}
function mapSeatgeekDiscover(ev) {
  const base = mapSeatgeekEvent(ev);
  if (!base) return null;
  const tax = ev.taxonomies?.[0]?.name || "";
  const segment = tax === "sports" ? "Sports" : tax === "theater" ? "Arts & Theatre" : "Music";
  return {
    ...base, genre: "", segment,
    priceMin: typeof ev.stats?.lowest_price === "number" ? ev.stats.lowest_price : null,
    priceMax: typeof ev.stats?.highest_price === "number" ? ev.stats.highest_price : null,
    currency: typeof ev.stats?.lowest_price === "number" ? "USD" : "", ticketStatus: "",
  };
}
function mapPredictHQEvent(ev) {
  const start = String(ev.start || ev.start_time_local || "");
  const dateKey = start.slice(0, 10);
  const entities = ev.entities || [];
  let bands = entities.filter(e => e.type === "performer").map(e => e.name).filter(Boolean);
  const venueEnt = entities.find(e => e.type === "venue") || {};
  if (!bands.length && ev.title) bands = [];
  return normalizeCandidate({
    source: "predicthq", externalId: String(ev.id || ""), dateKey,
    startT: hhmm(start.slice(11, 16)), bands,
    title: bands.length && ev.title === bands.join(" / ") ? "" : (ev.title || ""),
    venue: venueEnt.name || "", city: venueEnt.address?.locality || venueEnt.city || "",
    state: venueEnt.address?.region || venueEnt.state || "",
    country: venueEnt.address?.country || "",
    url: httpsUrl(ev.url || ""),
    status: dateKey > todayKey() ? "upcoming" : "past",
  });
}
function mapPredictHQDiscover(ev) {
  const base = mapPredictHQEvent(ev);
  if (!base) return null;
  const segment = ev.category === "sports" ? "Sports" : ev.category === "performing-arts" ? "Arts & Theatre" : "Music";
  const genre = (ev.labels || []).find(l => !["concert", "music", "concerts"].includes(String(l).toLowerCase())) || "";
  return { ...base, genre, segment, priceMin: null, priceMax: null, currency: "", ticketStatus: "" };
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
    const summary = `${c.calendarPrefix ? `${c.calendarPrefix} ` : ""}${[bands.join(" / ") || c.title || "Concert", c.venue ? `@ ${c.venue}` : ""].join(" ").trim()}`;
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
  concertBySourceExt: "SELECT * FROM concerts WHERE user_id = ? AND source = ? AND external_id = ?",
  calGet: "SELECT * FROM calendar_connections WHERE user_id = ?",
  calAllEnabled: "SELECT * FROM calendar_connections WHERE enabled = 1",
  calPut: "INSERT INTO calendar_connections (id,user_id,label,feed_url_encrypted,enabled,created_at,updated_at) VALUES (?,?,?,?,1,?,?) ON CONFLICT(user_id) DO UPDATE SET label = excluded.label, feed_url_encrypted = excluded.feed_url_encrypted, enabled = 1, updated_at = excluded.updated_at",
  calDel: "DELETE FROM calendar_connections WHERE user_id = ?",
  calUpdSync: "UPDATE calendar_connections SET last_synced_at = ?, last_status = ?, last_counts = ?, updated_at = ? WHERE id = ?",
  updateDisplayName: "UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?",
  spotGet: "SELECT * FROM spotify_tokens WHERE user_id = ?",
  spotPut: "INSERT INTO spotify_tokens (user_id,spotify_user_id,display_name,access_token_enc,refresh_token_enc,expires_at,top_artists,top_genres,scopes,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET spotify_user_id = excluded.spotify_user_id, display_name = excluded.display_name, access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc, expires_at = excluded.expires_at, top_artists = excluded.top_artists, top_genres = excluded.top_genres, scopes = excluded.scopes, updated_at = excluded.updated_at",
  decGetAll: "SELECT * FROM show_decisions WHERE user_id = ? ORDER BY updated_at DESC",
  decPut: "INSERT INTO show_decisions (user_id,identity_key,decision,snapshot,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,identity_key) DO UPDATE SET decision = excluded.decision, snapshot = excluded.snapshot, updated_at = excluded.updated_at",
  decDel: "DELETE FROM show_decisions WHERE user_id = ? AND identity_key = ?",
  decGoingUsers: "SELECT DISTINCT user_id FROM show_decisions WHERE decision = 'going'",
  extEvents: "SELECT payload FROM external_events WHERE metro_key = ? AND date >= ? AND date <= ?",
  prefGet: "SELECT * FROM notification_prefs WHERE user_id = ?",
  prefAll: "SELECT * FROM notification_prefs",
  prefPut: "INSERT INTO notification_prefs (user_id,going_reminders,reminder_lead_days,new_show_alerts,tracked_artists,tracked_venues,digest_cadence,onsale_alerts,alert_cities,last_checked_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET going_reminders = excluded.going_reminders, reminder_lead_days = excluded.reminder_lead_days, new_show_alerts = excluded.new_show_alerts, tracked_artists = excluded.tracked_artists, tracked_venues = excluded.tracked_venues, digest_cadence = excluded.digest_cadence, onsale_alerts = excluded.onsale_alerts, alert_cities = excluded.alert_cities, updated_at = excluded.updated_at",
  prefTouch: "INSERT INTO notification_prefs (user_id,going_reminders,reminder_lead_days,new_show_alerts,tracked_artists,alert_cities,last_checked_at,created_at,updated_at) VALUES (?,1,1,1,'[]','[]',?,?,?) ON CONFLICT(user_id) DO UPDATE SET last_checked_at = excluded.last_checked_at, updated_at = excluded.updated_at",
  prefTouchOnsale: "INSERT INTO notification_prefs (user_id,going_reminders,reminder_lead_days,new_show_alerts,tracked_artists,alert_cities,last_onsale_checked_at,created_at,updated_at) VALUES (?,1,1,1,'[]','[]',?,?,?) ON CONFLICT(user_id) DO UPDATE SET last_onsale_checked_at = excluded.last_onsale_checked_at, updated_at = excluded.updated_at",
  notifGet: "SELECT sent_at FROM notifications_sent WHERE user_id = ? AND dedupe_key = ?",
  notifPut: "INSERT INTO notifications_sent (user_id,dedupe_key,kind,sent_at) VALUES (?,?,?,?)",
  allUsers: "SELECT id, email FROM users ORDER BY created_at LIMIT 200",
  remGet: "SELECT sent_at FROM reminders_sent WHERE user_id = ? AND identity_key = ? AND show_date = ?",
  remPut: "INSERT INTO reminders_sent (user_id,identity_key,show_date,sent_at) VALUES (?,?,?,?)",
  setlistGet: "SELECT * FROM setlist_playlists WHERE user_id = ? AND concert_id = ?",
  setlistPut: "INSERT INTO setlist_playlists (user_id,concert_id,spotify_playlist_id,playlist_url,song_count,created_at) VALUES (?,?,?,?,?,?)",
  spotDel: "DELETE FROM spotify_tokens WHERE user_id = ?",
  recGet: "SELECT payload FROM recommendations_cache WHERE user_id = ? AND cache_key = ? AND expires_at > ?",
  recPut: "INSERT INTO recommendations_cache (user_id,cache_key,payload,expires_at,created_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id,cache_key) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at, created_at = excluded.created_at",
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
function cookieValue(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name && rest.length) return decodeURIComponent(rest.join("="));
  }
  return "";
}
const cookieToken = request => cookieValue(request, COOKIE);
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

// ---------- calendar feed sync (user connects a secret iCal link; we import/resolve shows) ----------
async function encryptionKey(env) {
  if (!env.FEED_ENCRYPTION_KEY) return null;
  try {
    return await crypto.subtle.importKey("raw", unb64url(env.FEED_ENCRYPTION_KEY.trim()), "AES-GCM", false, ["encrypt", "decrypt"]);
  } catch (e) { return null; }
}
async function encryptText(env, plaintext) {
  const key = await encryptionKey(env);
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  return `v1:${b64url(iv)}:${b64url(new Uint8Array(ct))}`;
}
async function decryptText(env, stored) {
  const key = await encryptionKey(env);
  if (!key || !stored) return null;
  try {
    const [ver, ivB64, ctB64] = String(stored).split(":");
    if (ver !== "v1") return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(ivB64) }, key, unb64url(ctB64));
    return new TextDecoder().decode(pt);
  } catch (e) { return null; }
}
const LINK_HINT = /ticketmaster|songkick|setlist\.fm|concertarchives|bandsintown/i;
function parseIcs(text) {
  const lines = String(text || "").replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const events = []; let cur = null;
  const un = v => v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; }
    else if (cur && line.includes(":")) {
      const i = line.indexOf(":"), name = line.slice(0, i), value = line.slice(i + 1);
      const key = name.split(";")[0].toUpperCase();
      if (key === "DTSTART") {
        if (value.length === 8) { cur.date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`; cur.startTime = ""; }
        else if (value.endsWith("Z")) {
          const d = new Date(Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8), +value.slice(9, 11), +value.slice(11, 13)));
          cur.date = d.toISOString().slice(0, 10);
          cur.startTime = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
        } else { cur.date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`; cur.startTime = `${value.slice(9, 11)}:${value.slice(11, 13)}`; }
      } else if (["SUMMARY", "LOCATION", "DESCRIPTION", "URL", "STATUS", "UID"].includes(key)) {
        cur[key.toLowerCase()] = un(value).trim();
      }
    }
  }
  return events;
}
function icsEventToCandidate(ev) {
  if (!ev.date || !ev.summary || !isValidDateKey(ev.date)) return null;
  const desc = ev.description || "", urlField = ev.url || "";
  const ca = (urlField + " " + desc).match(/https:\/\/www\.concertarchives\.org[^\s"<>\\]+/);
  const isCa = !!ca;
  if (!isCa && !ev.summary.includes(" @ ") && !LINK_HINT.test(desc + " " + urlField)) return null;
  let url = isCa ? ca[0].replace(/[.,);]+$/, "") : httpsUrl(urlField) || ((desc.match(/https?:\/\/[^\s"<>\\]+/) || [])[0] || "").replace(/[.,);]+$/, "");
  if (url && !/^https:\/\//.test(url)) url = "";
  const at = ev.summary.lastIndexOf(" @ ");
  const bands = splitBands(at >= 0 ? ev.summary.slice(0, at) : ev.summary);
  const venue = at >= 0 ? ev.summary.slice(at + 3).trim() : "";
  let location = ev.location || "";
  if (venue && location.startsWith(venue + ",")) location = location.slice(venue.length + 1).trim();
  const parts = location.split(",").map(s => s.trim()).filter(Boolean);
  let doorsT = doorsFromText(desc, ev.startTime || "");
  if (doorsT === (ev.startTime || "")) doorsT = "";
  return normalizeCandidate({
    source: isCa ? "concertarchives" : "calendar",
    externalId: isCa ? "" : (ev.uid || ""),
    date: ev.date, bands, venue, startTime: ev.startTime || "", doorsTime: doorsT,
    city: parts[0] || "", state: parts.length > 2 ? parts[1] : "", country: parts.length > 1 ? parts.at(-1) : "", place: location,
    url, status: (ev.status || "").toUpperCase() === "CANCELLED" ? "cancelled" : ev.date > todayKey() ? "upcoming" : "past",
  });
}
function mergeCalendarCandidate(row, cand) {
  const calendarOwned = row.source === "calendar";
  const m = { ...row };
  if (calendarOwned) { m.bands = cand.bands; m.title = cand.title; m.source = cand.source; m.externalId = cand.externalId; }
  if (cand.date) m.date = cand.date;
  if (cand.venue) m.venue = cand.venue;
  if (cand.city) m.city = cand.city;
  if (cand.state) m.state = cand.state;
  if (cand.country) m.country = cand.country;
  if (cand.place) m.place = cand.place;
  if (!calendarOwned && row.source !== "concertarchives" && cand.url) m.url = cand.url;
  if (cand.startTime) m.startTime = cand.startTime;
  if (cand.doorsTime) m.doorsTime = cand.doorsTime;
  if (row.status !== "cancelled") m.status = cand.status;
  return m;
}
async function fetchCalendarText(feedUrl) {
  const res = await fetch(feedUrl, {
    headers: { "User-Agent": "stubs-calendar-sync", Accept: "text/calendar, */*" },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res || !res.ok) throw new Error(`feed fetch failed (${res ? `HTTP ${res.status}` : "network error"})`);
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error("that link didn’t return a calendar");
  return text;
}
// Scored resolution: does this live event (Ticketmaster/setlist.fm) match the calendar entry?
function scoreMatch(cand, hit) {
  if (!hit || hit.date !== cand.date) return 0;
  let s = 0;
  const hv = normKey(hit.venue), cv = normKey(cand.venue);
  if (hv && cv) s += hv === cv ? 40 : (hv.includes(cv) || cv.includes(hv)) ? 25 : 0;
  let bandScore = 0;
  for (const hb of hit.bands || []) for (const cb of cand.bands || []) {
    const a = normKey(hb), b = normKey(cb);
    if (!a || !b) continue;
    if (a === b) bandScore = Math.max(bandScore, 25);
    else if (a.includes(b) || b.includes(a)) bandScore = Math.max(bandScore, 12);
  }
  s += bandScore;
  if (cand.city && hit.city && normKey(cand.city) === normKey(hit.city)) s += 10;
  return s;
}
async function resolveCalendarCandidate(env, cand) {
  const firstBand = cand.bands?.[0] || cand.title;
  if (!firstBand) return null;
  const bestOf = hits => {
    let best = null, bestScore = 0;
    for (const h of hits) { const sc = scoreMatch(cand, h); if (sc > bestScore) { best = h; bestScore = sc; } }
    return bestScore >= 55 ? best : null;
  };
  if (cand.date >= todayKey() && env.TICKETMASTER_API_KEY) {
    const d = new Date(`${cand.date}T12:00:00Z`).getTime();
    const p = new URLSearchParams({
      apikey: env.TICKETMASTER_API_KEY, keyword: firstBand, size: "10", sort: "date,asc",
      startDateTime: `${new Date(d - 864e5).toISOString().slice(0, 10)}T00:00:00Z`,
      endDateTime: `${new Date(d + 864e5).toISOString().slice(0, 10)}T23:59:59Z`,
    });
    const r = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
    if (!r?.ok) return null;
    const j = await r.json().catch(() => ({}));
    return bestOf((j._embedded?.events || []).map(mapTicketmasterEvent).filter(Boolean));
  }
  if (cand.date < todayKey() && env.SETLISTFM_API_KEY) {
    const p = new URLSearchParams({ artistName: firstBand, date: dmyOf(cand.date) });
    const r = await fetch(`https://api.setlist.fm/rest/1.0/search/setlists?${p}`, {
      headers: { "x-api-key": env.SETLISTFM_API_KEY, Accept: "application/json" },
    }).catch(() => null);
    if (!r?.ok) return null;
    const j = await r.json().catch(() => ({}));
    return bestOf((j.setlist || []).map(mapSetlistFmEvent).filter(Boolean));
  }
  return null;
}
const enrichCandidate = (cand, hit) => ({
  ...cand,
  url: cand.url || hit.url || "", title: cand.title || hit.title || "",
  venue: cand.venue || hit.venue || "", city: cand.city || hit.city || "",
  state: cand.state || hit.state || "", country: cand.country || hit.country || "",
  place: cand.place || hit.place || "",
  startTime: cand.startTime || hit.startTime || "", doorsTime: cand.doorsTime || hit.doorsTime || "",
});
async function syncCalendarConnection(env, conn) {
  const feedUrl = await decryptText(env, conn.feed_url_encrypted);
  if (!feedUrl) throw new Error("calendar link could not be decrypted (check FEED_ENCRYPTION_KEY)");
  const text = await fetchCalendarText(feedUrl);
  const candidates = parseIcs(text).map(icsEventToCandidate).filter(Boolean);
  const existing = await listUserConcerts(env.DB, conn.user_id);
  const byUrl = new Map(), byExt = new Map();
  const indexRow = r => {
    if (r.url) byUrl.set(r.url.replace(/\/$/, "").toLowerCase(), r);
    if (r.externalId) byExt.set(`${r.source}:${r.externalId}`, r);
  };
  existing.forEach(indexRow);
  const matchedIds = new Set();
  const feedKeys = new Set();
  let added = 0, updated = 0, skipped = 0, resolved = 0, resolvedTried = 0;
  for (let cand of candidates) {
    feedKeys.add(cand.source === "concertarchives" ? `u:${cand.url.toLowerCase()}` : `x:${cand.externalId}`);
    let row = (cand.source === "concertarchives" && cand.url && byUrl.get(cand.url.replace(/\/$/, "").toLowerCase())) || null;
    if (!row && cand.externalId) row = byExt.get(`${cand.source}:${cand.externalId}`) || null;
    if (!row && cand.venue) {
      const want = cand.bands.map(normKey);
      row = existing.find(r => !matchedIds.has(r.id) && r.date === cand.date && normKey(r.venue) === normKey(cand.venue)
        && !(r.source === "calendar" && r.externalId && cand.source === "calendar" && cand.externalId !== r.externalId)
        && want.some(w => (r.bands || []).some(b => { const h = normKey(b); return w && h && (w === h || w.includes(h) || h.includes(w)); }))) || null;
    }
    if (!row && cand.status !== "cancelled" && resolvedTried < 10) {
      // No local match: try to resolve against the live event catalogs (capped per run).
      resolvedTried++;
      const hit = await resolveCalendarCandidate(env, cand).catch(() => null);
      if (hit) {
        const byResolved = hit.externalId ? byExt.get(`${hit.source}:${hit.externalId}`) : null;
        cand = enrichCandidate(cand, hit);
        if (byResolved && !matchedIds.has(byResolved.id)) row = byResolved;
        else if (!byResolved) resolved++;
      }
    }
    if (!row) {
      if (cand.status === "cancelled") { skipped++; continue; }
      try {
        const created = await insertConcert(env.DB, conn.user_id, cand);
        matchedIds.add(created.id); existing.push(created); indexRow(created); added++;
      } catch (e) { skipped++; }
      continue;
    }
    matchedIds.add(row.id);
    const merged = mergeCalendarCandidate(row, cand);
    if (JSON.stringify(merged) !== JSON.stringify(row)) {
      await run(env.DB, q.updateConcert, dedupeKey(merged), ...concertParams(conn.user_id, merged), now(), row.id, conn.user_id);
      Object.assign(row, merged);
      updated++;
    }
  }
  const gone = existing.filter(r => !matchedIds.has(r.id) && (
    (r.source === "calendar" && r.externalId && !feedKeys.has(`x:${r.externalId}`)) ||
    (r.source === "concertarchives" && r.url && !feedKeys.has(`u:${r.url.replace(/\/$/, "").toLowerCase()}`))));
  let removed = 0;
  const counts = { added, updated, skipped, removed: 0, total: candidates.length, resolved };
  if (gone.length > 10) {
    counts.note = `${gone.length} shows missing from feed — deletions skipped (guard)`;
  } else {
    for (const r of gone) { await run(env.DB, q.deleteConcert, r.id, conn.user_id); removed++; }
    counts.removed = removed;
  }
  await run(env.DB, q.calUpdSync, now(), "ok", JSON.stringify(counts), now(), conn.id);
  return counts;
}

// ---------- Spotify connect + recommendations ----------
// Spotify's related-artists/recommendations endpoints are gone, so taste comes from
// the user's top artists (Spotify profile) + their own concert history; those seed
// live Ticketmaster searches near their usual cities, scored and deduped.
const SPOTIFY_STATE_COOKIE = "stubs_spotify_state";
const spotifyRedirectUri = request => `${new URL(request.url).origin}/api/spotify/callback`;
const spotifyConfigured = env => !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET);
async function fetchSpotifyTop(accessToken) {
  const r = await fetch("https://api.spotify.com/v1/me/top/artists?limit=20&time_range=medium_term", {
    headers: { Authorization: `Bearer ${accessToken}` },
  }).catch(() => null);
  if (!r?.ok) return null;
  const j = await r.json().catch(() => ({}));
  const items = j.items || [];
  const genreCounts = new Map();
  for (const a of items) for (const g of a.genres || []) genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
  return {
    artists: items.map(a => ({ id: a.id || "", name: a.name || "" })).filter(a => a.name),
    genres: [...genreCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([g]) => g),
  };
}
async function spotifyTokenRequest(env, form) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form),
  }).catch(() => null);
  if (!r?.ok) return null;
  return r.json().catch(() => null);
}
async function loadSpotify(env, userId) {
  const row = await first(env.DB, q.spotGet, userId);
  if (!row) return null;
  const parse = (s, d) => { try { return JSON.parse(s || "") || d; } catch (e) { return d; } };
  const stored = {
    displayName: row.display_name || "", artists: parse(row.top_artists, []),
    genres: parse(row.top_genres, []), connected: true,
  };
  if (row.expires_at > now() + 60_000 || !spotifyConfigured(env)) return stored;
  const refresh = row.refresh_token_enc ? await decryptText(env, row.refresh_token_enc) : null;
  if (!refresh) return stored;
  const tokens = await spotifyTokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
  if (!tokens?.access_token) return stored;
  const top = await fetchSpotifyTop(tokens.access_token);
  const accessEnc = await encryptText(env, tokens.access_token);
  if (!accessEnc) return stored;
  const refreshEnc = tokens.refresh_token ? await encryptText(env, tokens.refresh_token) : row.refresh_token_enc;
  await run(env.DB, q.spotPut, userId, row.spotify_user_id, row.display_name, accessEnc, refreshEnc,
    now() + (tokens.expires_in || 3600) * 1000, JSON.stringify(top?.artists || stored.artists), JSON.stringify(top?.genres || stored.genres), tokens.scope || row.scopes || "", now());
  return top ? { displayName: stored.displayName, ...top, connected: true } : stored;
}
async function handleSpotifyStart(request, env) {
  const { error } = await requireAuth(request, env);
  if (error) return error;
  if (!spotifyConfigured(env)) return err(request, env, 503, "Spotify connect isn’t configured on the server yet (SPOTIFY_CLIENT_ID/SECRET missing).");
  const state = randomToken(24);
  const p = new URLSearchParams({
    client_id: env.SPOTIFY_CLIENT_ID, response_type: "code", redirect_uri: spotifyRedirectUri(request),
    scope: "user-top-read user-read-email playlist-modify-private", state,
  });
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://accounts.spotify.com/authorize?${p}`,
      "Set-Cookie": `${SPOTIFY_STATE_COOKIE}=${encodeURIComponent(state)}; HttpOnly${secure}; SameSite=Lax; Path=/api/spotify/; Max-Age=600`,
      ...corsHeaders(request, env),
    },
  });
}
async function handleSpotifyCallback(request, env) {
  const { user, error } = await requireAuth(request, env);
  if (error) return error;
  if (!spotifyConfigured(env)) return err(request, env, 503, "Spotify connect isn’t configured on the server yet.");
  const url = new URL(request.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (!code || !state || state !== cookieValue(request, SPOTIFY_STATE_COOKIE)) return err(request, env, 400, "Spotify sign-in expired or didn’t match — try connecting again.");
  const tokens = await spotifyTokenRequest(env, {
    grant_type: "authorization_code", code, redirect_uri: spotifyRedirectUri(request),
  });
  if (!tokens?.access_token) return err(request, env, 502, "Spotify token exchange failed.");
  const meRes = await fetch("https://api.spotify.com/v1/me", { headers: { Authorization: `Bearer ${tokens.access_token}` } }).catch(() => null);
  const me = meRes?.ok ? await meRes.json().catch(() => ({})) : {};
  const top = await fetchSpotifyTop(tokens.access_token);
  const accessEnc = await encryptText(env, tokens.access_token);
  const refreshEnc = tokens.refresh_token ? await encryptText(env, tokens.refresh_token) : "";
  if (!accessEnc) return err(request, env, 503, "Spotify connect needs FEED_ENCRYPTION_KEY configured on the server.");
  await run(env.DB, q.spotPut, user.id, me.id || "", me.display_name || "", accessEnc, refreshEnc || "",
    now() + (tokens.expires_in || 3600) * 1000, JSON.stringify(top?.artists || []), JSON.stringify(top?.genres || []), tokens.scope || "", now());
  const dest = `${(env.APP_BASE_URL || new URL(request.url).origin).replace(/\/$/, "")}/`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: dest,
      "Set-Cookie": `${SPOTIFY_STATE_COOKIE}=; HttpOnly; Path=/api/spotify/; Max-Age=0`,
      ...corsHeaders(request, env),
    },
  });
}
async function computeTaste(db, userId) {
  const mine = await listUserConcerts(db, userId);
  const artistCounts = new Map(), cityCounts = new Map();
  for (const c of mine) {
    if (c.status === "cancelled") continue;
    for (const b of c.bands || []) artistCounts.set(b, (artistCounts.get(b) || 0) + 1);
    const city = c.city || (c.place || "").split(",")[0].trim();
    if (city) cityCounts.set(city, (cityCounts.get(city) || 0) + 1);
  }
  const byCountThenName = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
  return {
    concerts: mine,
    topArtists: [...artistCounts.entries()].sort(byCountThenName).slice(0, 10).map(([name, count]) => ({ name, count })),
    cities: [...cityCounts.entries()].sort(byCountThenName).slice(0, 5).map(([name]) => name),
  };
}
async function handleRecommendations(request, env, user, url) {
  const taste = await computeTaste(env.DB, user.id);
  const decisionsMap = await loadDecisions(env.DB, user.id);
  const spotify = await loadSpotify(env, user.id);
  // Interleave Spotify and concert-history seeds so neither source alone fills the slate.
  const seeds = [];
  const seen = new Set();
  const addSeed = (name, fromSpotify) => {
    const k = normKey(name);
    if (!k || seen.has(k) || seeds.length >= 8) return;
    seen.add(k); seeds.push({ name, fromSpotify });
  };
  let si = 0, ci = 0;
  const spotNames = spotify?.artists || [];
  while (seeds.length < 8 && (si < spotNames.length || ci < taste.topArtists.length)) {
    if (si < spotNames.length) addSeed(spotNames[si++].name, true);
    if (ci < taste.topArtists.length) addSeed(taste.topArtists[ci++].name, false);
  }
  seeds.forEach((s, i) => { s.weight = 100 - i * 6; });
  const tasteOut = {
    concertArtists: taste.topArtists,
    spotifyArtists: spotNames.map(a => a.name),
    spotifyGenres: spotify?.genres || [],
    cities: taste.cities,
  };
  const configured = { ticketmaster: !!env.TICKETMASTER_API_KEY, spotify: !!spotify };
  const cacheKey = await sha256hex(JSON.stringify({ s: seeds.map(s => normKey(s.name)), c: taste.cities.map(normKey), sp: !!spotify }));
  const refresh = url.searchParams.get("refresh") === "1";
  if (!refresh) {
    const hit = await first(env.DB, q.recGet, user.id, cacheKey, now());
    if (hit?.payload) {
      try {
        const cached = JSON.parse(hit.payload);
        cached.recommendations = applyDecisions(cached.recommendations || [], decisionsMap);
        return respond(request, env, cached);
      } catch (e) { /* refetch below */ }
    }
  }
  if (!env.TICKETMASTER_API_KEY || !seeds.length) {
    const payload = { taste: tasteOut, recommendations: [], configured };
    await run(env.DB, q.recPut, user.id, cacheKey, JSON.stringify(payload), now() + 3600_000, now()).catch(() => {});
    return respond(request, env, payload);
  }
  const cityKeys = new Set(taste.cities.map(normKey));
  const savedTmIds = new Set(taste.concerts.filter(c => c.source === "ticketmaster" && c.externalId).map(c => c.externalId));
  const savedKeys = new Set(taste.concerts.map(dedupeKey));
  const isSaved = cand => savedTmIds.has(cand.externalId)
    || savedKeys.has(dedupeKey(cand))
    || taste.concerts.some(c => c.date === cand.date && normKey(c.venue) === normKey(cand.venue) && cand.venue
      && (cand.bands || []).some(b => (c.bands || []).some(x => normKey(b) && normKey(b) === normKey(x))));
  const byId = new Map();
  const from = todayKey();
  const to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
  for (const seed of seeds) {
    const p = new URLSearchParams({
      apikey: env.TICKETMASTER_API_KEY, keyword: seed.name, size: "12", sort: "date,asc",
      startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`,
    });
    const upstream = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
    if (!upstream?.ok) continue;
    const j = await upstream.json().catch(() => ({}));
    for (const ev of j._embedded?.events || []) {
      const cand = mapTicketmasterEvent(ev);
      if (!cand || cand.status === "cancelled" || isSaved(cand)) continue;
      const daysUntil = Math.max(0, Math.round((Date.parse(cand.date) - Date.parse(from)) / 864e5));
      let score = seed.weight + Math.max(0, 20 - Math.floor(daysUntil / 9));
      const reasons = [`Because you like ${seed.name}`];
      if (seed.fromSpotify) reasons.push("Top Spotify artist");
      if (cityKeys.has(normKey(cand.city))) { score += 40; reasons.push(`In ${cand.city}`); }
      if (ev.classifications?.[0]?.segment?.name === "Music") score += 5;
      const key = cand.externalId || cand.url || dedupeKey(cand);
      const prev = byId.get(key);
      if (!prev) {
        byId.set(key, { ...cand, score, reasons, matchedSeeds: [seed.name] });
      } else {
        prev.matchedSeeds = [...new Set([...(prev.matchedSeeds || []), seed.name])];
        for (const r of reasons) if (!prev.reasons.includes(r)) prev.reasons.push(r);
        if (score > prev.score) prev.score = score;
      }
    }
  }
  const scored = [...byId.values()]
    .sort((a, b) => b.score - a.score || a.date.localeCompare(b.date))
    .slice(0, 24)
    .map(({ matchedSeeds, ...c }) => ({ ...c, matchedSeeds: [...new Set(matchedSeeds)] }));
  // Cache the pre-decision list; hidden/interested state is applied per request,
  // so hiding or un-hiding takes effect immediately even on a cache hit.
  const payload = { taste: tasteOut, recommendations: scored, configured };
  await run(env.DB, q.recPut, user.id, cacheKey, JSON.stringify(payload), now() + 6 * 3600_000, now()).catch(() => {});
  return respond(request, env, { ...payload, recommendations: applyDecisions(scored, decisionsMap) });
}

// ---------- on-demand setlist playlists (setlist.fm → matches → your Spotify) ----------
const normText = s => String(s || "").toLowerCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\s-\s.*$/, " ").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
function songsFromSetlist(sl) {
  const out = [], artist = sl.get?.artist?.name || sl.artist?.name || "";
  for (const st of (sl.sets?.set || [])) {
    for (const song of st.song || []) {
      const name = (song.name || "").trim();
      if (!name || song.tape) continue;
      out.push({ name, artist });
    }
  }
  return out;
}
function pickSpotifyTrack(items, songName, artistName) {
  const wantName = normText(songName), wantArtist = normText(artistName);
  const itemsArr = items || [];
  const exact = itemsArr.find(t => normText(t.name) === wantName && (t.artists || []).some(a => normText(a.name) === wantArtist));
  if (exact) return exact.uri;
  const titleOnly = itemsArr.find(t => normText(t.name) === wantName);
  if (titleOnly) return titleOnly.uri;
  const artistOnly = itemsArr.find(t => (t.artists || []).some(a => normText(a.name) === wantArtist));
  return (artistOnly || itemsArr[0])?.uri || null;
}
async function ensureSpotifyAccess(env, row) {
  if (row.expires_at > now() + 60_000 && row.access_token_enc) {
    const a = await decryptText(env, row.access_token_enc);
    if (a) return a;
  }
  if (!spotifyConfigured(env)) return null;
  const refresh = row.refresh_token_enc ? await decryptText(env, row.refresh_token_enc) : null;
  if (!refresh) return null;
  const tokens = await spotifyTokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
  if (!tokens?.access_token) return null;
  const accessEnc = await encryptText(env, tokens.access_token);
  if (!accessEnc) return null;
  const refreshEnc = tokens.refresh_token ? await encryptText(env, tokens.refresh_token) : row.refresh_token_enc;
  await run(env.DB, q.spotPut, row.user_id, row.spotify_user_id, row.display_name, accessEnc, refreshEnc,
    now() + (tokens.expires_in || 3600) * 1000, row.top_artists, row.top_genres, tokens.scope || row.scopes || "", now());
  return tokens.access_token;
}
async function handleCreateSetlistPlaylist(request, env, user, concertId) {
  const concertRow = await first(env.DB, q.concertById, concertId, user.id);
  if (!concertRow) return err(request, env, 404, "No such concert.");
  const concert = rowToConcert(concertRow);
  if (concert.status !== "past" && concert.date >= todayKey()) return err(request, env, 400, "Setlists get posted after the show — this one hasn’t happened yet.");
  const existing = await first(env.DB, q.setlistGet, user.id, concert.id);
  if (existing) {
    return respond(request, env, {
      playlistId: existing.spotify_playlist_id, playlistUrl: existing.playlist_url,
      songCount: existing.song_count, reused: true,
    });
  }
  const spotRow = await first(env.DB, q.spotGet, user.id);
  if (!spotRow) return respond(request, env, { error: "Connect Spotify first (top of the page), then tap Setlist again.", code: "spotify_not_connected" }, 409);
  if (spotRow.scopes && !spotRow.scopes.includes("playlist-modify-private")) {
    return respond(request, env, { error: "Reconnect Spotify to allow creating setlist playlists.", code: "spotify_reconnect_needed" }, 409);
  }
  if (!env.SETLISTFM_API_KEY) return err(request, env, 503, "Setlist lookup isn’t configured on the server yet (SETLISTFM_API_KEY missing).");
  const access = await ensureSpotifyAccess(env, spotRow);
  if (!access) return respond(request, env, { error: "Your Spotify connection expired — reconnect Spotify.", code: "spotify_reconnect_needed" }, 409);

  const bands = concert.bands?.length ? concert.bands : (concert.title ? [concert.title] : []);
  const songsAll = [], bandsFound = [];
  for (const band of bands) {
    const p = new URLSearchParams({ artistName: band, date: dmyOf(concert.date) });
    const r = await fetch(`https://api.setlist.fm/rest/1.0/search/setlists?${p}`, {
      headers: { "x-api-key": env.SETLISTFM_API_KEY, Accept: "application/json" },
    }).catch(() => null);
    if (!r) continue;
    if (r.status === 401 || r.status === 403) return err(request, env, 502, "setlist.fm rejected the server’s API key.");
    if (!r.ok) continue;
    const j = await r.json().catch(() => ({}));
    const cands = (j.setlist || []).filter(sl => !sl.eventDate || sl.eventDate === dmyOf(concert.date));
    const exact = cands.filter(sl => normText(sl.artist?.name) === normText(band));
    const pool = exact.length ? exact : cands;
    let best = null, bestSongs = [];
    for (const sl of pool) {
      const songs = songsFromSetlist(sl);
      if (songs.length > bestSongs.length) { best = sl; bestSongs = songs; }
    }
    if (best && bestSongs.length) { bandsFound.push(band); songsAll.push(...bestSongs); }
  }
  if (!bandsFound.length) return err(request, env, 404, "No setlist posted for this show on setlist.fm yet.");

  const toSearch = songsAll.slice(0, 60);
  const uris = [];
  for (const song of toSearch) {
    const p = new URLSearchParams({ q: `track:${song.name} artist:${song.artist}`, type: "track", limit: "5" });
    const r = await fetch(`https://api.spotify.com/v1/search?${p}`, { headers: { Authorization: `Bearer ${access}` } }).catch(() => null);
    if (!r?.ok) continue;
    const j = await r.json().catch(() => ({}));
    const uri = pickSpotifyTrack(j.tracks?.items || [], song.name, song.artist);
    if (uri) uris.push(uri);
  }
  if (!uris.length) return err(request, env, 422, "Found the setlist, but couldn’t match its songs on Spotify.");

  const title = concert.title && !bands.includes(concert.title) ? concert.title : bands.join(" / ");
  let plName = `${concert.date} · ${title}${concert.venue ? ` @ ${concert.venue}` : ""}`;
  if (plName.length > 100) plName = plName.slice(0, 99) + "…";
  const created = await fetch("https://api.spotify.com/v1/me/playlists", {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: plName, public: false,
      description: `Setlist for ${title}${concert.venue ? ` @ ${concert.venue}` : ""} (${concert.date}), via Stubs + setlist.fm.`,
    }),
  }).catch(() => null);
  if (created?.status === 403) return respond(request, env, { error: "Spotify wouldn’t create a playlist — reconnect Spotify to allow it.", code: "spotify_reconnect_needed" }, 409);
  if (!created?.ok) return err(request, env, 502, "Spotify wouldn’t create the playlist.");
  const playlist = await created.json().catch(() => ({}));
  if (!playlist.id) return err(request, env, 502, "Spotify wouldn’t create the playlist.");
  for (let i = 0; i < uris.length; i += 100) {
    const addRes = await fetch(`https://api.spotify.com/v1/playlists/${playlist.id}/tracks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ uris: uris.slice(i, i + 100) }),
    }).catch(() => null);
    if (!addRes?.ok) return err(request, env, 502, "Playlist created, but adding songs failed — tap Setlist again to retry.");
  }
  const playlistUrl = `https://open.spotify.com/playlist/${playlist.id}`;
  await run(env.DB, q.setlistPut, user.id, concert.id, playlist.id, playlistUrl, uris.length, now()).catch(() => {});
  return respond(request, env, {
    playlistId: playlist.id, playlistUrl, songCount: uris.length,
    searched: toSearch.length, bandsFound, reused: false,
    ...(songsAll.length > toSearch.length ? { note: `Matched the first ${toSearch.length} of ${songsAll.length} songs.` } : {}),
  });
}

// ---------- decisions (interested / going / hidden) + upcoming-show browser ----------
const identityKeyOf = c => c.externalId ? `${c.source || "ticketmaster"}:${c.externalId}` : dedupeKey(c);
async function loadDecisions(db, userId) {
  const rows = await all(db, q.decGetAll, userId);
  const m = new Map();
  for (const r of rows) {
    let snapshot = {};
    try { snapshot = JSON.parse(r.snapshot || "{}"); } catch (e) { snapshot = {}; }
    m.set(r.identity_key, { decision: r.decision, snapshot, updatedAt: r.updated_at });
  }
  return m;
}
function applyDecisions(list, decisionsMap) {
  return (list || [])
    .filter(c => decisionsMap.get(identityKeyOf(c))?.decision !== "hidden")
    .map(c => ({ ...c, decision: decisionsMap.get(identityKeyOf(c))?.decision || null }));
}
function makeSavedChecker(mine) {
  const tmIds = new Set(mine.filter(c => c.source === "ticketmaster" && c.externalId).map(c => c.externalId));
  const keys = new Set(mine.map(dedupeKey));
  return cand => tmIds.has(cand.externalId) || keys.has(dedupeKey(cand))
    || mine.some(c => c.date === cand.date && cand.venue && normKey(c.venue) === normKey(cand.venue)
      && (cand.bands || []).some(b => (c.bands || []).some(x => normKey(b) && normKey(b) === normKey(x))));
}
function mapDiscoverEvent(ev) {
  const base = mapTicketmasterEvent(ev);
  if (!base) return null;
  const cl = (ev.classifications || [])[0] || {};
  const price = (ev.priceRanges || [])[0];
  return {
    ...base,
    genre: cl.genre?.name || "", segment: cl.segment?.name || "",
    priceMin: typeof price?.min === "number" ? price.min : null,
    priceMax: typeof price?.max === "number" ? price.max : null,
    currency: price?.currency || "", ticketStatus: ev.dates?.status?.code || "",
  };
}
// Major-metro centers (normalized city name -> [lat, long]). For these, Browse
// searches a 25-mile radius instead of an exact city string, so suburban venues
// (Brooklyn for NYC, Inglewood for LA, Rosemont for Chicago…) are included.
const METROS = {
  seattle: [47.6062, -122.3321], newyork: [40.7128, -74.006], newyorkcity: [40.7128, -74.006], brooklyn: [40.7128, -74.006],
  chicago: [41.8781, -87.6298], losangeles: [34.0522, -118.2437], houston: [29.7604, -95.3698], phoenix: [33.4484, -112.074],
  philadelphia: [39.9526, -75.1652], sanantonio: [29.4241, -98.4936], sandiego: [32.7157, -117.1611], dallas: [32.7767, -96.7971],
  sanjose: [37.3387, -121.8853], austin: [30.2672, -97.7431], denver: [39.7392, -104.9903], boston: [42.3601, -71.0589],
  sanfrancisco: [37.7749, -122.4194], washington: [38.9072, -77.0369], washingtondc: [38.9072, -77.0369], dc: [38.9072, -77.0369],
  nashville: [36.1627, -86.7816], lasvegas: [36.1699, -115.1398], portland: [45.5152, -122.6784], atlanta: [33.749, -84.388],
  miami: [25.7617, -80.1918], minneapolis: [44.9778, -93.265], detroit: [42.3314, -83.0458], charlotte: [35.2271, -80.8431],
  raleigh: [35.7796, -78.6382], columbus: [39.9612, -82.9988], cleveland: [41.4993, -81.6945], pittsburgh: [40.4406, -79.9959],
  stlouis: [38.627, -90.1994], kansascity: [39.0997, -94.5786], cincinnati: [39.1031, -84.512], sacramento: [38.5816, -121.4944],
  orlando: [28.5383, -81.3792], tampa: [27.9506, -82.4572], saltlakecity: [40.7608, -111.891], richmond: [37.5407, -77.436],
  milwaukee: [43.0389, -87.9065], baltimore: [39.2904, -76.6127], neworleans: [29.9511, -90.0715], memphis: [35.1495, -90.049],
  elpaso: [31.7619, -106.485], oklahomacity: [35.4676, -97.5164], tulsa: [36.154, -95.9928], coloradosprings: [38.8339, -104.8214],
  omaha: [41.2565, -95.9345], tucson: [32.2217, -110.9265], fresno: [36.7378, -119.7871], bakersfield: [35.3733, -119.0187],
  riverside: [33.9533, -117.3962], corpuschristi: [27.8006, -97.3964], lexington: [38.0406, -84.5037], louisville: [38.2527, -85.7585],
  knoxville: [35.9606, -83.9207], birmingham: [33.5186, -86.8104], columbia: [34.0007, -81.0348], charleston: [32.7765, -79.9311],
  savannah: [32.0809, -81.0912], pensacola: [30.4213, -87.2169], tallahassee: [30.4383, -84.2807], fortmyers: [26.6406, -81.8723],
  providence: [41.824, -71.4128], hartford: [41.7658, -72.6734], albany: [42.6526, -73.7562], buffalo: [42.8864, -78.8784],
  rochester: [43.1566, -77.6088], syracuse: [43.0481, -76.1474], grandrapids: [42.9634, -85.6681], madison: [43.0731, -89.4012],
  desmoines: [41.5868, -93.625], wichita: [37.6872, -97.3301], littlerock: [34.7465, -92.2896], jackson: [32.2988, -90.1848],
  boise: [43.615, -116.2023], reno: [39.5296, -119.8138], spokane: [47.6588, -117.426], eugene: [44.0521, -123.0868],
  anchorage: [61.2181, -149.9003], honolulu: [21.3099, -157.8581], lubbock: [33.5779, -101.8552], amarillo: [35.1992, -101.8313],
  waco: [31.5493, -97.1467], midland: [32.0015, -102.0777], batonrouge: [30.4515, -91.1477], shreveport: [32.5252, -93.7502],
  huntsville: [34.7304, -86.5861], mobile: [30.6954, -88.0399], chattanooga: [35.0456, -85.3097], evansville: [37.9716, -87.5711],
  fortwayne: [41.0793, -85.1394], akron: [41.0814, -81.519], dayton: [39.7589, -84.1916], toledo: [41.6528, -83.5379],
  worcester: [42.2626, -71.8023], newhaven: [41.3083, -72.9279], allentown: [40.6023, -75.4714], tacoma: [47.2529, -122.4443],
  stockton: [37.9577, -121.2908], modesto: [37.6391, -120.9969], provo: [40.2338, -111.6585], boulder: [40.015, -105.2705],
  billings: [45.7833, -108.5007], fargo: [46.8772, -96.7898], siouxfalls: [43.5446, -96.7311], lincoln: [40.8136, -96.7026],
  springfieldmo: [37.2088, -93.2923], fayetteville: [36.0626, -94.1574], tyler: [32.3513, -95.3011], lafayette: [30.2241, -92.0119],
  gainesville: [29.6516, -82.3248], lakeland: [28.0395, -81.9498], sarasota: [27.3364, -82.5307], portlandme: [43.6591, -70.2568],
  toronto: [43.6532, -79.3832], vancouver: [49.2827, -123.1207], montreal: [45.5019, -73.5674], mexicocity: [19.4326, -99.1332],
  london: [51.5072, -0.1276], manchester: [53.4808, -2.2426], birminghamuk: [52.4862, -1.8904], glasgow: [55.8642, -4.2518],
  dublin: [53.3498, -6.2603], paris: [48.8566, 2.3522], berlin: [52.52, 13.405], hamburg: [53.5511, 9.9937],
  munich: [48.1372, 11.5755], madrid: [40.4168, -3.7038], barcelona: [41.3874, 2.1686], amsterdam: [52.3676, 4.9041],
  brussels: [50.8503, 4.3517], vienna: [48.2082, 16.3738], zurich: [47.3769, 8.5417], stockholm: [59.3293, 18.0686],
  oslo: [59.9139, 10.7522], copenhagen: [55.6761, 12.5683], helsinki: [60.1699, 24.9384], warsaw: [52.2297, 21.0122],
  prague: [50.0755, 14.4378], budapest: [47.4979, 19.0402], rome: [41.9028, 12.4964], milan: [45.4642, 9.19],
  lisbon: [38.7223, -9.1393], athens: [37.9838, 23.7275], istanbul: [41.0082, 28.9784], dubai: [25.2048, 55.2708],
  singapore: [1.3521, 103.8198], kualalumpur: [3.139, 101.6869], jakarta: [-6.2088, 106.8456], manila: [14.5995, 120.9842],
  hongkong: [22.3193, 114.1694], taipei: [25.033, 121.5654], seoul: [37.5665, 126.978], tokyo: [35.6762, 139.6503],
  osaka: [34.6937, 135.5023], sydney: [-33.8688, 151.2093], melbourne: [-37.8136, 144.9631], brisbane: [-27.4698, 153.0251],
  perth: [-31.9505, 115.8605], auckland: [-36.8485, 174.7633], saopaulo: [-23.5505, -46.6333], riodejaneiro: [-22.9068, -43.1729],
  buenosaires: [-34.6037, -58.3816], santiago: [-33.4489, -70.6693], bogota: [4.7109, -74.0721], lima: [-12.0464, -77.0428],
  capetown: [-33.9249, 18.4241], johannesburg: [-26.2041, 28.0473], lagos: [6.5244, 3.3792], nairobi: [-1.2921, 36.8219],
  cairo: [30.0444, 31.2357], delhi: [28.7041, 77.1025], mumbai: [19.076, 72.8777], bangalore: [12.9716, 77.5946],
  chennai: [13.0827, 80.2707], hyderabad: [17.385, 78.4867], karachi: [24.8607, 67.0011], dhaka: [23.8103, 90.4125],
  bangkok: [13.7563, 100.5018],
};
async function handleDiscover(request, env, user, url) {
  if (!env.TICKETMASTER_API_KEY) return err(request, env, 503, "Browse isn’t configured on the server yet (TICKETMASTER_API_KEY missing).");
  if (!(await checkRate(env.DB, `discover:${user.id}`, 30, 60_000))) return err(request, env, 429, "Browsing is rate-limited — wait a moment.");
  const taste = await computeTaste(env.DB, user.id);
  let latlong = null;
  const latRaw = url.searchParams.get("lat"), longRaw = url.searchParams.get("long");
  if (latRaw || longRaw) {
    const la = parseFloat(latRaw), lo = parseFloat(longRaw);
    if (!Number.isFinite(la) || !Number.isFinite(lo) || la < -90 || la > 90 || lo < -180 || lo > 180) return err(request, env, 400, "Invalid coordinates.");
    latlong = `${la},${lo}`;
  }
  let city = latlong ? "" : (url.searchParams.get("city") || taste.cities[0] || "").trim();
  const metro = !latlong && city ? METROS[normKey(city)] : null;
  if (metro && !latlong) latlong = `${metro[0]},${metro[1]}`;
  const qText = (url.searchParams.get("q") || "").trim();
  const genre = (url.searchParams.get("genre") || "").trim();
  const segment = (url.searchParams.get("segment") || "Music").trim();
  const maxPriceRaw = parseFloat(url.searchParams.get("maxPrice") || "");
  const maxPrice = Number.isFinite(maxPriceRaw) && maxPriceRaw > 0 ? maxPriceRaw : null;
  const weekendOnly = url.searchParams.get("weekend") === "1";
  const sort = url.searchParams.get("sort") || "date";
  const from = url.searchParams.get("from") || todayKey();
  const to = url.searchParams.get("to") || new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10);
  const cacheKey = "discover:" + await sha256hex(JSON.stringify({ city: city.toLowerCase(), latlong: latlong ? latlong.split(",").map(v => Number(v).toFixed(2)).join(",") : null, q: qText.toLowerCase(), segment, maxPrice, weekendOnly, from, to }));
  let pool = null, pagesFetched = 0;
  // Discover pools are user-independent (saved/hidden applied per request below),
  // so the cache is shared across users under a sentinel key — one warming pass
  // (scripts/populate-events.mjs) benefits everyone.
  const DISCOVER_CACHE_USER = "__global__";
  if (url.searchParams.get("refresh") !== "1") {
    const hit = await first(env.DB, q.recGet, DISCOVER_CACHE_USER, cacheKey, now());
    if (hit?.payload) {
      try {
        const cached = JSON.parse(hit.payload);
        pool = cached.events || []; pagesFetched = cached.pagesFetched || 0;
      } catch (e) { pool = null; }
    }
  }
  if (!pool) {
    // Exhaustive Ticketmaster pull: every page (cap 10 x 100), no classification
    // pre-filter (segment is applied below as a post-filter), metro radius when
    // the city is a known metro so suburban venues are included.
    const tmEvents = [];
    const fetchTmPage = page => {
      const p = new URLSearchParams({
        apikey: env.TICKETMASTER_API_KEY, size: "100", page: String(page), sort: "date,asc",
        startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`,
      });
      if (latlong) { p.set("latlong", latlong); p.set("radius", "25"); p.set("unit", "miles"); }
      else if (city) p.set("city", city);
      if (qText) p.set("keyword", qText);
      return fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
    };
    const firstRes = await fetchTmPage(0);
    if (!firstRes?.ok) return err(request, env, 502, `Ticketmaster browse failed (${firstRes ? `HTTP ${firstRes.status}` : "network error"}).`);
    const firstJson = await firstRes.json().catch(() => ({}));
    const firstEvents = firstJson._embedded?.events || [];
    tmEvents.push(...firstEvents);
    pagesFetched++;
    const totalPages = Math.min(10, firstJson.page?.totalPages ?? 1);
    if (firstEvents.length && totalPages > 1) {
      // Remaining pages in parallel, staggered 350ms apart to respect the
      // free quota's 2 req/sec while still overlapping the network waits.
      const rest = await Promise.all(Array.from({ length: totalPages - 1 }, async (_, i) => {
        await new Promise(r => setTimeout(r, (i + 1) * 350));
        const res = await fetchTmPage(i + 1);
        if (!res?.ok) return [];
        pagesFetched++;
        const j = await res.json().catch(() => ({}));
        return j._embedded?.events || [];
      }));
      for (const evs of rest) tmEvents.push(...evs);
    }
    let mapped = tmEvents.map(mapDiscoverEvent).filter(Boolean);
    // Merge Songkick's separate inventory (indie venues Ticketmaster may not list),
    // deduped against Ticketmaster by date+venue+artists fingerprint.
    if (env.SONGKICK_API_KEY && city) {
      try {
        const locRes = await fetch(`https://api.songkick.com/api/3.0/search/locations.json?${new URLSearchParams({ apikey: env.SONGKICK_API_KEY, query: city })}`).catch(() => null);
        if (locRes?.ok) {
          const lj = await locRes.json().catch(() => ({}));
          const locs = lj.resultsPage?.results?.location || [];
          const metroId = (locs.find(l => l.metroArea?.id) || locs[0])?.metroArea?.id;
          if (metroId) {
            const skMapped = [];
            for (let pg = 1; pg <= 2; pg++) {
              const calRes = await fetch(`https://api.songkick.com/api/3.0/metro_areas/${metroId}/calendar.json?${new URLSearchParams({ apikey: env.SONGKICK_API_KEY, per_page: "100", page: String(pg) })}`).catch(() => null);
              if (!calRes?.ok) break;
              const cj = await calRes.json().catch(() => ({}));
              const evs = cj.resultsPage?.results?.event || [];
              for (const ev of evs) {
                const base = mapSongkickEvent(ev);
                if (base && base.date >= from && base.date <= to) skMapped.push({ ...base, genre: "", segment: "Music", priceMin: null, priceMax: null, currency: "", ticketStatus: "" });
              }
              if (evs.length < 100) break;
            }
            const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
            const tmFps = new Set(mapped.map(fp));
            mapped = [...mapped, ...skMapped.filter(c => !tmFps.has(fp(c)))];
          }
        }
      } catch (e) { /* Songkick is best-effort enrichment; Ticketmaster pool stands */ }
    }
    // Merge SeatGeek's separate inventory the same way (deduped by fingerprint).
    if (env.SEATGEEK_CLIENT_ID) {
      try {
        const sgTaxonomy = segment === "Sports" ? "sports" : segment === "Arts & Theatre" ? "theater" : segment === "all" ? null : "concert";
        const sgBase = {
          client_id: env.SEATGEEK_CLIENT_ID, per_page: "100", sort: "datetime_utc.asc",
          "datetime_utc.gte": `${from}T00:00:00Z`, "datetime_utc.lte": `${to}T23:59:59Z`,
        };
        if (sgTaxonomy) sgBase["taxonomies.name"] = sgTaxonomy;
        if (latlong) { const [la, lo] = latlong.split(","); sgBase.lat = la; sgBase.lon = lo; sgBase.range = "25mi"; }
        else if (city) sgBase.q = city;
        const sgEvents = [];
        for (let pg = 1; pg <= 2; pg++) {
          const sgRes = await fetch(`https://api.seatgeek.com/2/events?${new URLSearchParams({ ...sgBase, page: String(pg) })}`).catch(() => null);
          if (!sgRes?.ok) break;
          const sj = await sgRes.json().catch(() => ({}));
          const evs = sj.events || [];
          sgEvents.push(...evs);
          if (evs.length < 100) break;
        }
        const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
        const seenFp = new Set(mapped.map(fp));
        const sgMapped = sgEvents.map(mapSeatgeekDiscover).filter(Boolean)
          .filter(c => latlong ? true : (city ? normKey(c.city) === normKey(city) : true));
        for (const c of sgMapped) if (!seenFp.has(fp(c))) { mapped.push(c); seenFp.add(fp(c)); }
      } catch (e) { /* SeatGeek is best-effort enrichment; Ticketmaster pool stands */ }
    }
    // Merge PredictHQ's aggregated inventory (self-serve token; deduped the same way).
    if (env.PREDICTHQ_API_KEY && latlong) {
      try {
        const phqCategory = segment === "Sports" ? "sports" : segment === "Arts & Theatre" ? "performing-arts" : segment === "all" ? "concerts,sports,performing-arts,festivals" : "concerts";
        const phqEvents = [];
        for (let offset = 0; offset <= 100; offset += 100) {
          const p = new URLSearchParams({
            category: phqCategory, within: `25mi@${latlong}`,
            "active.gte": from, "active.lte": to, limit: "100", offset: String(offset), sort: "start.asc",
          });
          const r = await fetch(`https://api.predicthq.com/v1/events/?${p}`, {
            headers: { Authorization: `Bearer ${env.PREDICTHQ_API_KEY}`, Accept: "application/json" },
          }).catch(() => null);
          if (!r?.ok) break;
          const j = await r.json().catch(() => ({}));
          const evs = j.results || [];
          phqEvents.push(...evs);
          if (evs.length < 100) break;
        }
        const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
        const seenFp = new Set(mapped.map(fp));
        for (const c of phqEvents.map(mapPredictHQDiscover).filter(Boolean)) {
          if (c.date < from || c.date > to) continue;
          if (!seenFp.has(fp(c))) { mapped.push(c); seenFp.add(fp(c)); }
        }
      } catch (e) { /* PredictHQ is best-effort enrichment */ }
    }
    // Merge public venue/promoter ICS calendars configured via VENUE_FEEDS_JSON
    // ([{url, venue, city}]) — any venue with an iCal feed can be added with no code change.
    if (env.VENUE_FEEDS_JSON) {
      try {
        const feeds = JSON.parse(env.VENUE_FEEDS_JSON);
        const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
        const seenFp = new Set(mapped.map(fp));
        for (const feed of (Array.isArray(feeds) ? feeds : []).slice(0, 5)) {
          if (!feed?.url) continue;
          if (city && feed.city && normKey(feed.city) !== normKey(city)) continue;
          const text = await fetchCalendarText(String(feed.url)).catch(() => null);
          if (!text) continue;
          for (const ev of parseIcs(text)) {
            let cand = icsEventToCandidate(ev);
            if (!cand) continue;
            cand = normalizeCandidate({ ...cand, source: "venuefeed", venue: cand.venue || feed.venue || "", city: cand.city || feed.city || "" });
            if (!cand || cand.date < from || cand.date > to) continue;
            if (!seenFp.has(fp(cand))) { mapped.push({ ...cand, genre: "", segment: "Music", priceMin: null, priceMax: null, currency: "", ticketStatus: "" }); seenFp.add(fp(cand)); }
          }
        }
      } catch (e) { /* venue feeds are best-effort */ }
    }
    // Merge externally populated events (Bandsintown via populate script), deduped likewise.
    if (city) {
      try {
        const rows = await all(env.DB, q.extEvents, normKey(city), from, to);
        const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
        const seenFp = new Set(mapped.map(fp));
        for (const r of rows) {
          let cand = null;
          try { cand = normalizeCandidate(JSON.parse(r.payload || "{}")); } catch (e) { cand = null; }
          if (!cand) continue;
          const full = { ...cand, genre: "", segment: "Music", priceMin: null, priceMax: null, currency: "", ticketStatus: "" };
          if (!seenFp.has(fp(full))) { mapped.push(full); seenFp.add(fp(full)); }
        }
      } catch (e) { /* external events are best-effort enrichment */ }
    }
    pool = mapped.filter(c => {
      if (c.status === "cancelled") return false;
      if (segment && segment !== "all" && c.segment && normKey(c.segment) !== normKey(segment)) return false;
      if (qText && ![c.title, c.venue, c.place, ...(c.bands || [])].join(" ").toLowerCase().includes(qText.toLowerCase())) return false;
      if (maxPrice != null && c.priceMin != null && c.priceMin > maxPrice) return false;
      if (weekendOnly) { const dow = new Date(`${c.date}T12:00:00Z`).getUTCDay(); if (dow !== 0 && dow !== 6) return false; }
      return true;
    });
    await run(env.DB, q.recPut, DISCOVER_CACHE_USER, cacheKey, JSON.stringify({ events: pool, pagesFetched }), now() + 3600_000, now()).catch(() => {});
  }
  const gCounts = new Map();
  for (const c of pool) if (c.genre) gCounts.set(c.genre, (gCounts.get(c.genre) || 0) + 1);
  const genres = [...gCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12).map(([name, count]) => ({ name, count }));
  let filtered = pool;
  if (genre) {
    const gk = normKey(genre);
    filtered = pool.filter(c => { const ck = normKey(c.genre); return ck && (ck === gk || ck.includes(gk) || gk.includes(ck)); });
  }
  const isSaved = makeSavedChecker(taste.concerts);
  const decisionsMap = await loadDecisions(env.DB, user.id);
  const results = applyDecisions(filtered.filter(c => !isSaved(c)), decisionsMap);
  const byDate = (a, b) => a.date.localeCompare(b.date);
  const firstName = c => (c.bands?.[0] || c.title || "").toLowerCase();
  switch (sort) {
    case "name": results.sort((a, b) => firstName(a).localeCompare(firstName(b)) || byDate(a, b)); break;
    case "venue": results.sort((a, b) => (a.venue || "").localeCompare(b.venue || "") || byDate(a, b)); break;
    case "city": results.sort((a, b) => (a.city || "").localeCompare(b.city || "") || byDate(a, b)); break;
    case "genre": results.sort((a, b) => (a.genre || "").localeCompare(b.genre || "") || byDate(a, b)); break;
    case "price-low": results.sort((a, b) => (a.priceMin ?? Infinity) - (b.priceMin ?? Infinity) || byDate(a, b)); break;
    case "price-high": results.sort((a, b) => (b.priceMin ?? -1) - (a.priceMin ?? -1) || byDate(a, b)); break;
    default: results.sort(byDate);
  }
  const total = results.length;
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
  return respond(request, env, { shows: results.slice(offset, offset + limit), total, genres, city: city || null, pagesFetched, poolSize: pool.length, configured: { ticketmaster: true } });
}
// ---------- notification preferences + new-show alerts ----------
async function getPrefs(db, userId) {
  const row = await first(db, q.prefGet, userId);
  if (!row) return { goingReminders: true, reminderLeadDays: 1, newShowAlerts: true, trackedArtists: [], trackedVenues: [], digestCadence: "daily", onsaleAlerts: true, alertCities: [], lastCheckedAt: 0, lastOnsaleCheckedAt: 0 };
  const parse = (s, d) => { try { return JSON.parse(s || "") || d; } catch (e) { return d; } };
  return {
    goingReminders: row.going_reminders !== 0, reminderLeadDays: row.reminder_lead_days ?? 1,
    newShowAlerts: row.new_show_alerts !== 0, trackedArtists: parse(row.tracked_artists, []),
    trackedVenues: parse(row.tracked_venues, []), digestCadence: row.digest_cadence || "daily",
    onsaleAlerts: row.onsale_alerts !== 0,
    alertCities: parse(row.alert_cities, []), lastCheckedAt: row.last_checked_at || 0, lastOnsaleCheckedAt: row.last_onsale_checked_at || 0,
  };
}
const cleanList = (v, max) => {
  const out = [], seen = new Set();
  for (const x of Array.isArray(v) ? v : String(v || "").split(",")) {
    const s = String(x).trim().slice(0, 80), k = normKey(s);
    if (s && !seen.has(k)) { seen.add(k); out.push(s); }
    if (out.length >= max) break;
  }
  return out;
};
async function touchPrefs(env, userId) {
  const t = now();
  await run(env.DB, q.prefTouch, userId, t, t, t).catch(() => {});
}
async function handleGetPrefs(request, env, user) {
  const prefs = await getPrefs(env.DB, user.id);
  return respond(request, env, { ...prefs, mailConfigured: mailConfigured(env) });
}
async function handlePutPrefs(request, env, user) {
  const body = await readJson(request);
  if (!body) return err(request, env, 400, "Invalid JSON.");
  const current = await getPrefs(env.DB, user.id);
  const lead = body.reminderLeadDays === undefined ? current.reminderLeadDays : Number(body.reminderLeadDays);
  if (!Number.isInteger(lead) || lead < 0 || lead > 7) return err(request, env, 400, "Reminder lead days must be a whole number from 0 to 7.");
  const cadence = body.digestCadence === undefined ? current.digestCadence : String(body.digestCadence);
  if (!["instant", "daily", "weekly"].includes(cadence)) return err(request, env, 400, "Digest cadence must be instant, daily, or weekly.");
  const prefs = {
    goingReminders: body.goingReminders === undefined ? current.goingReminders : !!body.goingReminders,
    reminderLeadDays: lead,
    newShowAlerts: body.newShowAlerts === undefined ? current.newShowAlerts : !!body.newShowAlerts,
    trackedArtists: cleanList(body.trackedArtists ?? current.trackedArtists, 20),
    trackedVenues: cleanList(body.trackedVenues ?? current.trackedVenues, 20),
    digestCadence: cadence,
    onsaleAlerts: body.onsaleAlerts === undefined ? current.onsaleAlerts : !!body.onsaleAlerts,
    alertCities: cleanList(body.alertCities ?? current.alertCities, 10),
  };
  const t = now();
  const existing = await first(env.DB, q.prefGet, user.id);
  await run(env.DB, q.prefPut, user.id, prefs.goingReminders ? 1 : 0, lead, prefs.newShowAlerts ? 1 : 0,
    JSON.stringify(prefs.trackedArtists), JSON.stringify(prefs.trackedVenues), prefs.digestCadence, prefs.onsaleAlerts ? 1 : 0,
    JSON.stringify(prefs.alertCities), current.lastCheckedAt || null, existing?.created_at || t, t);
  return respond(request, env, { ...prefs, lastCheckedAt: current.lastCheckedAt || 0, lastOnsaleCheckedAt: current.lastOnsaleCheckedAt || 0, mailConfigured: mailConfigured(env) });
}
async function sendNewShowAlerts(env) {
  if (!env.TICKETMASTER_API_KEY || !mailConfigured(env)) return;
  const users = await all(env.DB, q.allUsers);
  for (const user of users) {
    const prefs = await getPrefs(env.DB, user.id);
    if (!prefs.newShowAlerts) continue;
    const gateMs = (prefs.digestCadence === "instant" ? 1 : prefs.digestCadence === "weekly" ? 156 : 20) * 3600_000;
    if (prefs.lastCheckedAt && now() - prefs.lastCheckedAt < gateMs) continue;
    const taste = await computeTaste(env.DB, user.id);
    const cityNames = prefs.alertCities.length ? prefs.alertCities : taste.cities;
    if (!cityNames.length) { await touchPrefs(env, user.id); continue; }
    const cityKeys = new Set(cityNames.map(normKey));
    const seeds = [], seen = new Set();
    const addSeed = n => { const k = normKey(n); if (!k || seen.has(k) || seeds.length >= 8) return; seen.add(k); seeds.push(String(n)); };
    prefs.trackedArtists.forEach(addSeed);
    const spotRow = await first(env.DB, q.spotGet, user.id).catch(() => null);
    if (spotRow) { try { (JSON.parse(spotRow.top_artists || "[]") || []).forEach(a => addSeed(a.name)); } catch (e) { /* ignore */ } }
    taste.topArtists.forEach(a => addSeed(a.name));
    if (!seeds.length) { await touchPrefs(env, user.id); continue; }
    const decisionsMap = await loadDecisions(env.DB, user.id);
    const isSaved = makeSavedChecker(taste.concerts);
    const alerts = [], alertIds = new Set();
    const from = todayKey(), to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
    for (const seed of seeds) {
      const p = new URLSearchParams({
        apikey: env.TICKETMASTER_API_KEY, keyword: seed, size: "20", sort: "date,asc",
        startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`,
      });
      const upstream = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
      if (!upstream?.ok) continue;
      const j = await upstream.json().catch(() => ({}));
      for (const ev of j._embedded?.events || []) {
        const cand = mapTicketmasterEvent(ev);
        if (!cand || cand.status === "cancelled") continue;
        if (!cityKeys.has(normKey(cand.city))) continue;
        const key = cand.externalId || dedupeKey(cand);
        if (alertIds.has(key) || isSaved(cand)) continue;
        if (decisionsMap.get(identityKeyOf(cand))?.decision === "hidden") continue;
        if (await first(env.DB, q.notifGet, user.id, `newshow:${key}`)) continue;
        alertIds.add(key);
        alerts.push({ ...cand, seedName: seed });
      }
    }
    for (const venueName of prefs.trackedVenues || []) {
      const p = new URLSearchParams({
        apikey: env.TICKETMASTER_API_KEY, keyword: venueName, size: "20", sort: "date,asc",
        startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`,
      });
      const upstream = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
      if (!upstream?.ok) continue;
      const j = await upstream.json().catch(() => ({}));
      for (const ev of j._embedded?.events || []) {
        const cand = mapTicketmasterEvent(ev);
        if (!cand || cand.status === "cancelled") continue;
        const nv = normKey(cand.venue), tv = normKey(venueName);
        if (!nv || !(nv === tv || nv.includes(tv) || tv.includes(nv))) continue;
        if (!cityKeys.has(normKey(cand.city))) continue;
        const key = cand.externalId || dedupeKey(cand);
        if (alertIds.has(key) || isSaved(cand)) continue;
        if (decisionsMap.get(identityKeyOf(cand))?.decision === "hidden") continue;
        if (await first(env.DB, q.notifGet, user.id, `newshow:${key}`)) continue;
        alertIds.add(key);
        alerts.push({ ...cand, seedName: venueName });
      }
    }
    alerts.sort((a, b) => a.date.localeCompare(b.date));
    if (alerts.length) {
      const shown = alerts.slice(0, 10);
      const lines = shown.map(c => `${c.date} — ${(c.bands || []).join(" / ") || c.title}${c.venue ? ` @ ${c.venue}` : ""}${c.place ? ` (${c.place})` : ""}${c.startTime ? ` · ${c.startTime}` : ""}\n${c.url || ""}`);
      const heads = [...new Set(shown.map(c => (c.bands || [])[0] || c.title))].slice(0, 3).join(", ");
      const sent = await sendEmail(env, {
        to: user.email, subject: `New shows: ${heads}${shown.length > 3 ? "…" : ""}`,
        text: `New upcoming shows from artists you follow near ${cityNames.join(", ")}:\n\n${lines.join("\n\n")}\n\n— Stubs (change this in Notification settings)`,
      });
      if (sent) for (const c of shown) await run(env.DB, q.notifPut, user.id, `newshow:${c.externalId || dedupeKey(c)}`, "new_show", now()).catch(() => {});
    }
    await touchPrefs(env, user.id);
  }
}
async function touchOnsale(env, userId) {
  const t = now();
  await run(env.DB, q.prefTouchOnsale, userId, t, t, t).catch(() => {});
}
async function sendOnsaleAlerts(env) {
  if (!env.TICKETMASTER_API_KEY || !mailConfigured(env)) return;
  const users = await all(env.DB, q.allUsers);
  for (const user of users) {
    const prefs = await getPrefs(env.DB, user.id);
    if (!prefs.onsaleAlerts) continue;
    if (prefs.lastOnsaleCheckedAt && now() - prefs.lastOnsaleCheckedAt < 3 * 3600_000) continue;
    const taste = await computeTaste(env.DB, user.id);
    const cityNames = prefs.alertCities.length ? prefs.alertCities : taste.cities;
    if (!cityNames.length) { await touchOnsale(env, user.id); continue; }
    const cityKeys = new Set(cityNames.map(normKey));
    const seeds = [], seen = new Set();
    const addSeed = n => { const k = normKey(n); if (!k || seen.has(k) || seeds.length >= 8) return; seen.add(k); seeds.push(String(n)); };
    prefs.trackedArtists.forEach(addSeed);
    const spotRow = await first(env.DB, q.spotGet, user.id).catch(() => null);
    if (spotRow) { try { (JSON.parse(spotRow.top_artists || "[]") || []).forEach(a => addSeed(a.name)); } catch (e) { /* ignore */ } }
    taste.topArtists.forEach(a => addSeed(a.name));
    const decisionsMap = await loadDecisions(env.DB, user.id);
    const isSaved = makeSavedChecker(taste.concerts);
    const alerts = [], ids = new Set();
    const consider = async cand => {
      if (!cand || cand.status === "cancelled") return;
      if (!cityKeys.has(normKey(cand.city))) return;
      const saleMs = Date.parse(cand.onSaleStart || "");
      if (!Number.isFinite(saleMs) || saleMs < now() - 3600_000 || saleMs > now() + 36 * 3600_000) return;
      const key = cand.externalId || dedupeKey(cand);
      if (ids.has(key) || isSaved(cand)) return;
      if (decisionsMap.get(identityKeyOf(cand))?.decision === "hidden") return;
      if (await first(env.DB, q.notifGet, user.id, `onsale:${key}`)) return;
      ids.add(key);
      alerts.push({ ...cand, saleMs });
    };
    const from = todayKey(), to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
    const tmSearch = async keyword => {
      const p = new URLSearchParams({
        apikey: env.TICKETMASTER_API_KEY, keyword, size: "10", sort: "date,asc",
        startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`,
      });
      const upstream = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
      if (!upstream?.ok) return [];
      const j = await upstream.json().catch(() => ({}));
      return (j._embedded?.events || []).map(mapTicketmasterEvent).filter(Boolean);
    };
    for (const seed of seeds) for (const cand of await tmSearch(seed)) await consider(cand);
    for (const venueName of prefs.trackedVenues || []) {
      for (const cand of await tmSearch(venueName)) {
        const nv = normKey(cand.venue), tv = normKey(venueName);
        if (nv && (nv === tv || nv.includes(tv) || tv.includes(nv))) await consider(cand);
      }
    }
    alerts.sort((a, b) => a.saleMs - b.saleMs);
    if (alerts.length) {
      const shown = alerts.slice(0, 10);
      const lines = shown.map(c => `${(c.bands || []).join(" / ") || c.title}${c.venue ? ` @ ${c.venue}` : ""} — on sale ${new Date(c.saleMs).toLocaleString("en-US")}, show ${c.date}${c.url ? `\n${c.url}` : ""}`);
      const heads = [...new Set(shown.map(c => (c.bands || [])[0] || c.title))].slice(0, 3).join(", ");
      const sent = await sendEmail(env, {
        to: user.email, subject: `On sale soon: ${heads}${shown.length > 3 ? "…" : ""}`,
        text: `These upcoming shows go on sale within the next day or so, near ${cityNames.join(", ")}:\n\n${lines.join("\n\n")}\n\n— Stubs (change this in Notification settings)`,
      });
      if (sent) for (const c of shown) await run(env.DB, q.notifPut, user.id, `onsale:${c.externalId || dedupeKey(c)}`, "onsale", now()).catch(() => {});
    }
    await touchOnsale(env, user.id);
  }
}
async function sendGoingReminders(env) {
  const rows = await all(env.DB, q.decGoingUsers);
  for (const { user_id } of rows) {
    const user = await first(env.DB, q.userById, user_id);
    if (!user?.email) continue;
    const prefs = await getPrefs(env.DB, user_id);
    if (!prefs.goingReminders) continue;
    const tomorrow = new Date(Date.now() + prefs.reminderLeadDays * 864e5).toISOString().slice(0, 10);
    const whenWord = prefs.reminderLeadDays === 0 ? "Today" : prefs.reminderLeadDays === 1 ? "Tomorrow" : `In ${prefs.reminderLeadDays} days`;
    const decisions = await loadDecisions(env.DB, user_id);
    for (const [identity, d] of decisions) {
      if (d.decision !== "going") continue;
      const snap = d.snapshot || {};
      if (snap.date !== tomorrow) continue;
      if (await first(env.DB, q.remGet, user_id, identity, tomorrow)) continue;
      const bands = (snap.bands || []).join(" / ") || snap.title || "Concert";
      const when = [snap.doorsTime ? `Doors ${snap.doorsTime}` : "", snap.startTime && snap.startTime !== snap.doorsTime ? `Show ${snap.startTime}` : ""].filter(Boolean).join(" · ");
      const sent = await sendEmail(env, {
        to: user.email, subject: `${whenWord}: ${bands}${snap.venue ? ` @ ${snap.venue}` : ""}`,
        text: `${whenWord} (${snap.date}): ${bands}${snap.venue ? ` @ ${snap.venue}` : ""}${snap.place ? ` — ${snap.place}` : ""}${when ? `\n${when}` : ""}${snap.url ? `\n${snap.url}` : ""}\n\n— Stubs`,
      });
      if (sent) await run(env.DB, q.remPut, user_id, identity, tomorrow, now()).catch(() => {});
    }
  }
}
async function handleListDecisions(request, env, user) {
  const m = await loadDecisions(env.DB, user.id);
  const decisions = [...m.entries()].map(([identityKey, v]) => ({ identityKey, decision: v.decision, snapshot: v.snapshot, updatedAt: v.updatedAt }));
  return respond(request, env, { decisions });
}
async function handlePutDecision(request, env, user) {
  const body = await readJson(request);
  const cand = normalizeCandidate(body?.candidate || body);
  if (!cand) return err(request, env, 400, "A decision needs a valid show (date + artist/title).");
  const identity = identityKeyOf(cand);
  const decision = body?.decision;
  if (decision === null || decision === "none") {
    await run(env.DB, q.decDel, user.id, identity);
    return respond(request, env, { ok: true, identityKey: identity, decision: null });
  }
  if (!["interested", "going", "hidden"].includes(decision)) return err(request, env, 400, "Decision must be interested, going, or hidden.");
  const t = now();
  await run(env.DB, q.decPut, user.id, identity, decision, JSON.stringify(cand), t, t);
  return respond(request, env, { ok: true, identityKey: identity, decision, snapshot: cand });
}

// ---------- route handlers ----------
const generateEmailCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
const emailCodeHash = (email, code) => sha256hex(`${email}:${code}`);
const mailConfigured = env => !!(env.SEB?.send || (env.RESEND_API_KEY && env.MAIL_FROM));
async function sendEmail(env, { to, subject, text }) {
  // Prefer Cloudflare Email Service when its binding is present (requires a
  // custom domain on Cloudflare DNS); fall back to Resend over HTTPS.
  if (env.SEB?.send && env.MAIL_FROM) {
    try {
      const m = String(env.MAIL_FROM).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
      const from = m ? { name: m[1] || undefined, email: m[2].trim() } : { email: String(env.MAIL_FROM).trim() };
      if (from.email) { await env.SEB.send({ to, from, subject, text }); return true; }
    } catch (e) { /* fall through to Resend */ }
  }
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
const authProviders = env => ({
  password: true,
  google: !!env.GOOGLE_CLIENT_ID,
  emailCode: mailConfigured(env),
  calendar: !!env.FEED_ENCRYPTION_KEY,
  spotify: !!env.SPOTIFY_CLIENT_ID,
  seatgeek: !!env.SEATGEEK_CLIENT_ID,
  predicthq: !!env.PREDICTHQ_API_KEY,
});
// ---------- Google one-click sign-in (OAuth2 authorization-code flow) ----------
const OAUTH_COOKIE = "stubs_oauth_state";
const googleRedirectUri = request => `${new URL(request.url).origin}/api/auth/google/callback`;
function handleGoogleStart(request, env) {
  if (!env.GOOGLE_CLIENT_ID) return err(request, env, 503, "Google sign-in isn’t configured on the server yet (GOOGLE_CLIENT_ID missing).");
  const state = randomToken(24);
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: googleRedirectUri(request),
    response_type: "code", scope: "openid email profile", state, prompt: "select_account",
  });
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://accounts.google.com/o/oauth2/v2/auth?${p}`,
      "Set-Cookie": `${OAUTH_COOKIE}=${encodeURIComponent(state)}; HttpOnly${secure}; SameSite=Lax; Path=/api/auth/google/; Max-Age=600`,
      ...corsHeaders(request, env),
    },
  });
}
async function handleGoogleCallback(request, env) {
  const url = new URL(request.url);
  const fail = (status, message) => err(request, env, status, message);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return fail(503, "Google sign-in isn’t configured on the server yet.");
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (!code || !state || state !== cookieValue(request, OAUTH_COOKIE)) return fail(400, "Google sign-in expired or didn’t match — try again.");
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: googleRedirectUri(request), grant_type: "authorization_code",
    }),
  }).catch(() => null);
  if (!tokenRes?.ok) return fail(502, "Google sign-in failed at the token step.");
  const { access_token } = await tokenRes.json().catch(() => ({}));
  if (!access_token) return fail(502, "Google sign-in failed at the token step.");
  const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${access_token}` },
  }).catch(() => null);
  if (!infoRes?.ok) return fail(502, "Google sign-in failed fetching your profile.");
  const info = await infoRes.json().catch(() => ({}));
  const email = String(info.email || "").trim().toLowerCase();
  if (!isValidEmail(email) || info.email_verified !== true) return fail(400, "Google didn’t verify that email address.");
  const existing = await first(env.DB, q.userByEmail, email);
  let user = existing || (await getOrCreateAccessUser(env, email));
  if (!existing && info.name) {
    await run(env.DB, q.updateDisplayName, String(info.name).slice(0, 80), now(), user.id);
    user = (await first(env.DB, q.userById, user.id)) || user;
  }
  const cookie = await createSession(request, env, user.id);
  const dest = `${(env.APP_BASE_URL || new URL(request.url).origin).replace(/\/$/, "")}/`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: dest,
      "Set-Cookie": `${cookie}, ${OAUTH_COOKIE}=; HttpOnly; Path=/api/auth/google/; Max-Age=0`,
      ...corsHeaders(request, env),
    },
  });
}
// ---------- connected calendar (paste a secret iCal link; hourly cron + manual sync) ----------
async function handleCalendarStatus(request, env, user) {
  const conn = await first(env.DB, q.calGet, user.id);
  let counts = {};
  try { counts = JSON.parse(conn?.last_counts || "{}"); } catch (e) { counts = {}; }
  return respond(request, env, {
    configured: !!(await encryptionKey(env)),
    connected: !!conn, label: conn?.label || "",
    lastSyncedAt: conn?.last_synced_at || null, lastStatus: conn?.last_status || "", counts,
  });
}
async function handleCalendarPut(request, env, user) {
  if (!(await encryptionKey(env))) return err(request, env, 503, "Calendar linking isn’t configured on the server yet (FEED_ENCRYPTION_KEY missing).");
  const body = await readJson(request);
  let raw = String(body?.url || "").trim();
  if (raw.toLowerCase().startsWith("webcal://")) raw = "https://" + raw.slice("webcal://".length);
  let parsed;
  try { parsed = new URL(raw); } catch (e) { return err(request, env, 400, "Paste a valid link first."); }
  if (parsed.protocol !== "https:") return err(request, env, 400, "The calendar link must start with https://");
  try { await fetchCalendarText(parsed.toString()); }
  catch (e) { return err(request, env, 400, `Couldn’t read that link: ${e.message}. Use the secret iCal address of a dedicated Concerts calendar.`); }
  const encrypted = await encryptText(env, parsed.toString());
  const existing = await first(env.DB, q.calGet, user.id);
  const t = now();
  await run(env.DB, q.calPut, existing?.id || newId(), user.id, String(body?.label || "My concerts calendar").slice(0, 80), encrypted, t, t);
  return handleCalendarStatus(request, env, user);
}
async function handleCalendarSync(request, env, user) {
  const conn = await first(env.DB, q.calGet, user.id);
  if (!conn) return err(request, env, 404, "No calendar connected yet.");
  try {
    const counts = await syncCalendarConnection(env, conn);
    return respond(request, env, { ok: true, counts });
  } catch (e) {
    await run(env.DB, q.calUpdSync, now(), `sync failed: ${String(e.message || e).slice(0, 120)}`, conn.last_counts || "{}", now(), conn.id).catch(() => {});
    return err(request, env, 502, `Sync failed: ${e.message || e}`);
  }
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
  if (!mailConfigured(env)) return err(request, env, 503, "Email sign-in isn’t set up on the server yet (no mail provider configured).");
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
async function tmSearchMapped(env, { q, from, to, size }) {
  const p = new URLSearchParams({ apikey: env.TICKETMASTER_API_KEY, keyword: q, size: String(size), sort: "date,asc" });
  if (from) p.set("startDateTime", `${from}T00:00:00Z`);
  if (to) p.set("endDateTime", `${to}T23:59:59Z`);
  const r = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${p}`).catch(() => null);
  if (!r?.ok) throw Object.assign(new Error(`Ticketmaster HTTP ${r?.status || "network"}`), { status: r?.status || 502 });
  const j = await r.json().catch(() => ({}));
  let events = (j._embedded?.events || []).map(mapTicketmasterEvent).filter(Boolean);
  if (!events.length) {
    // Attraction fallback: keyword event search misses renamed/variant artist names.
    const ap = new URLSearchParams({ apikey: env.TICKETMASTER_API_KEY, keyword: q, size: "5" });
    const ar = await fetch(`https://app.ticketmaster.com/discovery/v2/attractions.json?${ap}`).catch(() => null);
    if (ar?.ok) {
      const aj = await ar.json().catch(() => ({}));
      const attrs = aj._embedded?.attractions || [];
      const attr = attrs.find(a => normKey(a.name) && (normKey(a.name).includes(normKey(q)) || normKey(q).includes(normKey(a.name))));
      if (attr?.id) {
        const ep = new URLSearchParams({ apikey: env.TICKETMASTER_API_KEY, attractionId: attr.id, size: String(size), sort: "date,asc" });
        if (from) ep.set("startDateTime", `${from}T00:00:00Z`);
        if (to) ep.set("endDateTime", `${to}T23:59:59Z`);
        const er = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${ep}`).catch(() => null);
        if (er?.ok) {
          const ej = await er.json().catch(() => ({}));
          events = (ej._embedded?.events || []).map(mapTicketmasterEvent).filter(Boolean);
        }
      }
    }
  }
  return events;
}
async function sgSearchMapped(env, { q, from, to, size }) {
  const p = new URLSearchParams({ client_id: env.SEATGEEK_CLIENT_ID, q, per_page: String(size), page: "1", sort: "datetime_utc.asc", "taxonomies.name": "concert" });
  if (from) p.set("datetime_utc.gte", `${from}T00:00:00Z`);
  if (to) p.set("datetime_utc.lte", `${to}T23:59:59Z`);
  const r = await fetch(`https://api.seatgeek.com/2/events?${p}`).catch(() => null);
  if (!r?.ok) throw new Error(`SeatGeek HTTP ${r?.status || "network"}`);
  const j = await r.json().catch(() => ({}));
  return (j.events || []).map(mapSeatgeekEvent).filter(Boolean);
}
async function phqSearchMapped(env, { q, from, to, size }) {
  const p = new URLSearchParams({ category: "concerts", q, limit: String(size), sort: "start.asc" });
  if (from) p.set("active.gte", from);
  if (to) p.set("active.lte", to);
  const r = await fetch(`https://api.predicthq.com/v1/events/?${p}`, {
    headers: { Authorization: `Bearer ${env.PREDICTHQ_API_KEY}`, Accept: "application/json" },
  }).catch(() => null);
  if (!r?.ok) throw new Error(`PredictHQ HTTP ${r?.status || "network"}`);
  const j = await r.json().catch(() => ({}));
  return (j.results || []).map(mapPredictHQEvent).filter(Boolean);
}
async function skSearchMapped(env, { q, from, to, size }) {
  const p = new URLSearchParams({ apikey: env.SONGKICK_API_KEY, query: q, per_page: String(size) });
  if (from) p.set("min_date", from);
  if (to) p.set("max_date", to);
  const r = await fetch(`https://api.songkick.com/api/3.0/search/events.json?${p}`).catch(() => null);
  if (!r?.ok) throw new Error(`Songkick HTTP ${r?.status || "network"}`);
  const j = await r.json().catch(() => ({}));
  return (j.resultsPage?.results?.event || []).map(mapSongkickEvent).filter(Boolean);
}
async function sfSearchMapped(env, { q, from, to }) {
  const p = new URLSearchParams({ artistName: q, p: "1" });
  if (from && from === to) p.set("date", dmyOf(from));
  else { if (from) p.append("date=>", dmyOf(from)); if (to) p.append("date=<=", dmyOf(to)); }
  const r = await fetch(`https://api.setlist.fm/rest/1.0/search/setlists?${p}`, {
    headers: { "x-api-key": env.SETLISTFM_API_KEY, Accept: "application/json" },
  }).catch(() => null);
  if (!r?.ok) throw new Error(`setlist.fm HTTP ${r?.status || "network"}`);
  const j = await r.json().catch(() => ({}));
  return (j.setlist || []).map(mapSetlistFmEvent).filter(Boolean);
}
function mapMusicbrainzEvent(ev) {
  const dateKey = String(ev.date || "").slice(0, 10);
  if (!isValidDateKey(dateKey)) return null;
  const rels = ev.relations || [];
  const bands = rels.filter(r => r.type === "artist").map(r => r.artist?.name).filter(Boolean);
  const venueRel = rels.find(r => r.type === "venue");
  const nm = ev.name || "";
  return normalizeCandidate({
    source: "musicbrainz", externalId: String(ev.id || ""), dateKey, startT: hhmm(ev.time || ""),
    bands, title: bands.includes(nm) ? "" : nm,
    venue: venueRel?.venue?.name || "", city: venueRel?.venue?.area?.name || ev.area?.name || "",
    url: `https://musicbrainz.org/event/${ev.id}`,
    status: dateKey > todayKey() ? "upcoming" : "past",
  });
}
async function mbSearchMapped({ q }) {
  const p = new URLSearchParams({ query: q, fmt: "json", limit: "25" });
  const r = await fetch(`https://musicbrainz.org/ws/2/event/?${p}`, {
    headers: { "User-Agent": "Stubs/1.0 (sanchitcop19@gmail.com)", Accept: "application/json" },
  }).catch(() => null);
  if (!r?.ok) throw new Error(`MusicBrainz HTTP ${r?.status || "network"}`);
  const j = await r.json().catch(() => ({}));
  return (j.events || []).map(mapMusicbrainzEvent).filter(Boolean);
}
async function handleSearchAll(request, env, user, url) {
  if (!(await checkRate(env.DB, `search:${user.id}`, 60, 60_000))) return err(request, env, 429, "Search is rate-limited — wait a moment.");
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return err(request, env, 400, "Missing ?q= artist or event name.");
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const size = Math.min(50, Math.max(1, parseInt(url.searchParams.get("size") || "25", 10) || 25));
  const results = [], seenFp = new Set(), sourcesTried = [], sourceErrors = {};
  const fp = c => `${c.date}|${normKey(c.venue)}|${(c.bands || []).map(normKey).sort().join("+")}`;
  const addAll = list => {
    for (const c of list || []) {
      const k = fp(c);
      if (seenFp.has(k)) continue;
      seenFp.add(k); results.push(c);
    }
  };
  const steps = [
    ["ticketmaster", !!env.TICKETMASTER_API_KEY, () => tmSearchMapped(env, { q, from, to, size })],
    ["seatgeek", !!env.SEATGEEK_CLIENT_ID, () => sgSearchMapped(env, { q, from, to, size })],
    ["predicthq", !!env.PREDICTHQ_API_KEY, () => phqSearchMapped(env, { q, from, to, size })],
    ["songkick", !!env.SONGKICK_API_KEY, () => skSearchMapped(env, { q, from, to, size })],
  ];
  for (const [name, configured, fn] of steps) {
    if (!configured) continue;
    sourcesTried.push(name);
    try { addAll(await fn()); } catch (e) { sourceErrors[name] = String(e.message || e); }
  }
  let fallbackUsed = false;
  if (!results.length) {
    fallbackUsed = true;
    const inRange = c => (!from || c.date >= from) && (!to || c.date <= to);
    if (env.SETLISTFM_API_KEY) {
      sourcesTried.push("setlistfm");
      try { addAll((await sfSearchMapped(env, { q, from, to })).filter(inRange)); } catch (e) { sourceErrors.setlistfm = String(e.message || e); }
    }
    sourcesTried.push("musicbrainz");
    try { addAll((await mbSearchMapped({ q })).filter(inRange)); } catch (e) { sourceErrors.musicbrainz = String(e.message || e); }
  }
  results.sort((a, b) => a.date.localeCompare(b.date));
  return respond(request, env, { results, source: "all", sourcesTried, sourceErrors, fallbackUsed });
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
    label = "Ticketmaster";
    if (!env.TICKETMASTER_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    try {
      const results = await tmSearchMapped(env, { q: qText, from, to, size });
      return respond(request, env, { results, source: kind });
    } catch (e) {
      if (e.status === 401 || e.status === 403) return err(request, env, 502, "Ticketmaster rejected the server's API key.");
      return err(request, env, 502, "Ticketmaster search failed.");
    }
  } else if (kind === "songkick") {
    keyName = "SONGKICK_API_KEY"; label = "Songkick";
    if (!env.SONGKICK_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({ apikey: env.SONGKICK_API_KEY, query: qText, per_page: String(size) });
    if (from) p.set("min_date", from);
    if (to) p.set("max_date", to);
    apiUrl = `https://api.songkick.com/api/3.0/search/events.json?${p}`;
    mapFn = ev => mapSongkickEvent(ev);
  } else if (kind === "seatgeek") {
    keyName = "SEATGEEK_CLIENT_ID"; label = "SeatGeek";
    if (!env.SEATGEEK_CLIENT_ID) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({
      client_id: env.SEATGEEK_CLIENT_ID, q: qText, per_page: String(size), page: "1",
      sort: "datetime_utc.asc", "taxonomies.name": "concert",
    });
    if (from) p.set("datetime_utc.gte", `${from}T00:00:00Z`);
    if (to) p.set("datetime_utc.lte", `${to}T23:59:59Z`);
    apiUrl = `https://api.seatgeek.com/2/events?${p}`;
    mapFn = ev => mapSeatgeekEvent(ev);
  } else if (kind === "predicthq") {
    keyName = "PREDICTHQ_API_KEY"; label = "PredictHQ";
    if (!env.PREDICTHQ_API_KEY) return err(request, env, 503, `${label} search isn't configured on the server yet.`);
    const p = new URLSearchParams({ category: "concerts", q: qText, limit: String(size), sort: "start.asc" });
    if (from) p.set("active.gte", from);
    if (to) p.set("active.lte", to);
    apiUrl = `https://api.predicthq.com/v1/events/?${p}`;
    headers = { Authorization: `Bearer ${env.PREDICTHQ_API_KEY}`, Accept: "application/json" };
    mapFn = ev => mapPredictHQEvent(ev);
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
    : kind === "seatgeek" ? (j.events || [])
    : kind === "predicthq" ? (j.results || [])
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
          .filter(c => c.status !== "cancelled" && c.date >= todayKey());
        const decisionsMap = await loadDecisions(env.DB, user.id);
        const mineKeys = new Set(mine.map(c => identityKeyOf(c)));
        const mineDedupe = new Set(mine.map(dedupeKey));
        const interested = [];
        for (const [identity, d] of decisionsMap) {
          if (d.decision !== "interested") continue;
          const s = d.snapshot || {};
          if (!s.date || s.date < todayKey() || mineKeys.has(identity) || mineDedupe.has(dedupeKey(s))) continue;
          interested.push({ ...s, id: `interested-${identity}`, calendarPrefix: "Interested:" });
        }
        const combined = [...mine, ...interested].sort((a, b) => a.date.localeCompare(b.date));
        return respond(request, env, buildICS(combined), 200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="stubs.ics"' });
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
      if (method === "GET" && path === "/api/auth/providers") return respond(request, env, authProviders(env));
      if (method === "GET" && path === "/api/auth/google/start") return handleGoogleStart(request, env);
      if (method === "GET" && path === "/api/auth/google/callback") return handleGoogleCallback(request, env);
      if (method === "GET" && path === "/api/spotify/connect") return handleSpotifyStart(request, env);
      if (method === "GET" && path === "/api/spotify/callback") return handleSpotifyCallback(request, env);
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
      if (path === "/api/recommendations" && method === "GET") return handleRecommendations(request, env, user, url);
      if (path === "/api/notifications/prefs" && method === "GET") return handleGetPrefs(request, env, user);
      if (path === "/api/notifications/prefs" && method === "PUT") return handlePutPrefs(request, env, user);
      if (path === "/api/discover" && method === "GET") return handleDiscover(request, env, user, url);
      if (path === "/api/decisions" && method === "GET") return handleListDecisions(request, env, user);
      if (path === "/api/decisions" && method === "PUT") return handlePutDecision(request, env, user);
      if (path === "/api/spotify/status" && method === "GET") {
        const row = await first(env.DB, q.spotGet, user.id);
        let artists = [];
        try { artists = (JSON.parse(row?.top_artists || "[]") || []).map(a => a.name).filter(Boolean); } catch (e) { artists = []; }
        const scopes = row?.scopes || "";
        return respond(request, env, {
          configured: spotifyConfigured(env), connected: !!row, displayName: row?.display_name || "", topArtists: artists,
          canCreatePlaylists: !row ? false : scopes ? scopes.includes("playlist-modify-private") : null,
        });
      }
      if (path === "/api/spotify" && method === "DELETE") { await run(env.DB, q.spotDel, user.id); return respond(request, env, { ok: true }); }
      if (path === "/api/calendar" && method === "GET") return handleCalendarStatus(request, env, user);
      if (path === "/api/calendar" && method === "PUT") return handleCalendarPut(request, env, user);
      if (path === "/api/calendar" && method === "DELETE") { await run(env.DB, q.calDel, user.id); return respond(request, env, { ok: true }); }
      if (path === "/api/calendar/sync" && method === "POST") return handleCalendarSync(request, env, user);
      if (method === "POST" && path === "/api/me/feed-token/rotate") {
        const token = randomToken(24);
        await run(env.DB, q.updateFeed, token, now(), user.id);
        return respond(request, env, { feedPath: `/api/feed/${token}.ics` });
      }

      if (path === "/api/search/all" && method === "GET") return handleSearchAll(request, env, user, url);
      const searchMatch = path.match(/^\/api\/search\/(ticketmaster|songkick|seatgeek|predicthq|setlistfm)$/);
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
      const setlistMatch = path.match(/^\/api\/concerts\/([^/]+)\/setlist-playlist$/);
      if (setlistMatch && method === "POST") return handleCreateSetlistPlaylist(request, env, user, decodeURIComponent(setlistMatch[1]));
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

  // Hourly Cron Trigger: sync connected calendar feeds + day-before Going reminders.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      if (await encryptionKey(env)) {
        const conns = await all(env.DB, q.calAllEnabled).catch(() => []);
        for (const conn of conns) {
          try { await syncCalendarConnection(env, conn); }
          catch (e) {
            console.error("calendar sync failed", conn.id, e);
            await run(env.DB, q.calUpdSync, now(), `sync failed: ${String(e.message || e).slice(0, 120)}`, conn.last_counts || "{}", now(), conn.id).catch(() => {});
          }
        }
      }
      if (mailConfigured(env)) {
        await sendGoingReminders(env).catch(e => console.error("reminders failed", e));
        await sendNewShowAlerts(env).catch(e => console.error("new-show alerts failed", e));
        await sendOnsaleAlerts(env).catch(e => console.error("onsale alerts failed", e));
      }
    })());
  },
};

export { dedupeKey, normalizeCandidate, mapTicketmasterEvent, mapSongkickEvent, mapSetlistFmEvent, mapSeatgeekEvent, mapPredictHQEvent, mapMusicbrainzEvent, buildICS, concertsToCsv, hashPassword, verifyPassword, isValidEmail, doorsFromText, generateEmailCode, songsFromSetlist, pickSpotifyTrack, scoreMatch };
