import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  dedupeKey, normalizeCandidate, mapTicketmasterEvent, mapSongkickEvent, mapSetlistFmEvent,
  buildICS, concertsToCsv, hashPassword, verifyPassword, generateEmailCode, scoreMatch,
} from "../src/index.js";

// ---------- in-memory fake D1 (dispatches on the SQL the worker sends) ----------
class FakeDB {
  constructor() {
    this.users = []; this.sessions = []; this.resets = []; this.rates = new Map(); this.concerts = []; this.emailCodes = []; this.calendars = []; this.spotify = []; this.recCache = []; this.setlists = []; this.decisions = []; this.reminders = []; this.prefs = []; this.notifSent = []; this.externalEvents = [];
  }
  prepare(sql) {
    const db = this;
    const stmt = {
      args: [],
      bind(...a) { this.args = a; return this; },
      async run() { db.exec(sql, this.args); return { success: true, meta: { changes: 1 } }; },
      async all() { return { results: db.select(sql, this.args) }; },
      async first() { const r = db.select(sql, this.args); return r[0] ?? null; },
    };
    return stmt;
  }
  select(sql, a) {
    const s = sql.replace(/\s+/g, " ").toLowerCase();
    if (s.includes("from sessions s join users u")) {
      const sess = this.sessions.find(x => x.token_hash === a[0] && x.expires_at > a[1]);
      const u = sess && this.users.find(x => x.id === sess.user_id);
      return u ? [{ ...u }] : [];
    }
    if (s.includes("from users where lower(email)")) return this.users.filter(u => u.email.toLowerCase() === String(a[0]).toLowerCase());
    if (s.includes("from users where feed_token")) return this.users.filter(u => u.feed_token === a[0]);
    if (s.includes("from users where public_slug")) return this.users.filter(u => u.public_slug === a[0]);
    if (s.includes("from users where id")) return this.users.filter(u => u.id === a[0]);
    if (s.includes("from email_codes")) return this.emailCodes.filter(r => r.email.toLowerCase() === String(a[0]).toLowerCase());
    if (s.includes("from password_resets")) return this.resets.filter(r => r.token_hash === a[0] && r.expires_at > a[1]);
    if (s.includes("from rate_limits")) { const r = this.rates.get(a[0]); return r ? [{ ...r }] : []; }
    if (s.includes("from external_events")) return this.externalEvents.filter(r => r.metro_key === a[0] && r.date >= a[1] && r.date <= a[2]);
    if (s.includes("from show_decisions where decision")) return [...new Map(this.decisions.filter(r => r.decision === "going").map(r => [r.user_id, { user_id: r.user_id }])).values()];
    if (s.includes("from show_decisions")) return this.decisions.filter(r => r.user_id === a[0]);
    if (s.includes("from reminders_sent")) return this.reminders.filter(r => r.user_id === a[0] && r.identity_key === a[1] && r.show_date === a[2]);
    if (s.includes("from notification_prefs where user_id")) return this.prefs.filter(r => r.user_id === a[0]);
    if (s.includes("from notification_prefs")) return this.prefs.map(r => ({ ...r }));
    if (s.includes("from notifications_sent")) return this.notifSent.filter(r => r.user_id === a[0] && r.dedupe_key === a[1]);
    if (s.includes("from users order by")) return this.users.map(u => ({ id: u.id, email: u.email }));
    if (s.includes("from setlist_playlists")) return this.setlists.filter(r => r.user_id === a[0] && r.concert_id === a[1]);
    if (s.includes("from spotify_tokens")) return this.spotify.filter(r => r.user_id === a[0]);
    if (s.includes("from recommendations_cache")) return this.recCache.filter(r => r.user_id === a[0] && r.cache_key === a[1] && r.expires_at > a[2]);
    if (s.includes("from calendar_connections where enabled")) return this.calendars.filter(c => c.enabled === 1);
    if (s.includes("from calendar_connections")) return this.calendars.filter(c => c.user_id === a[0]);
    if (s.includes("from concerts where user_id") && s.includes("dedupe_key")) return this.concerts.filter(c => c.user_id === a[0] && c.dedupe_key === a[1]);
    if (s.includes("from concerts where user_id") && s.includes("source = ?")) return this.concerts.filter(c => c.user_id === a[0] && c.source === a[1] && c.external_id === a[2]);
    if (s.includes("from concerts where id")) return this.concerts.filter(c => c.id === a[0] && c.user_id === a[1]);
    if (s.includes("from concerts where user_id")) {
      return this.concerts.filter(c => c.user_id === a[0])
        .sort((x, y) => y.date.localeCompare(x.date) || y.created_at - x.created_at).map(r => ({ ...r }));
    }
    return [];
  }
  exec(sql, a) {
    const s = sql.replace(/\s+/g, " ").toLowerCase();
    if (s.startsWith("insert into users")) {
      this.users.push({ id: a[0], email: a[1], password_hash: a[2], password_salt: a[3], display_name: a[4], feed_token: a[5], created_at: a[6], updated_at: a[7], is_public: 0, public_slug: null });
    } else if (s.startsWith("update users set display_name") && a.length === 3) {
      Object.assign(this.users.find(u => u.id === a[2]), { display_name: a[0], updated_at: a[1] });
    } else if (s.startsWith("update users set display_name")) {
      Object.assign(this.users.find(u => u.id === a[4]), { display_name: a[0], is_public: a[1], public_slug: a[2], updated_at: a[3] });
    } else if (s.startsWith("update users set feed_token")) {
      Object.assign(this.users.find(u => u.id === a[2]), { feed_token: a[0], updated_at: a[1] });
    } else if (s.startsWith("update users set password_hash")) {
      Object.assign(this.users.find(u => u.id === a[3]), { password_hash: a[0], password_salt: a[1], updated_at: a[2] });
    } else if (s.startsWith("insert into sessions")) {
      this.sessions.push({ token_hash: a[0], user_id: a[1], expires_at: a[2], created_at: a[3] });
    } else if (s.startsWith("delete from sessions where token_hash")) {
      this.sessions = this.sessions.filter(x => x.token_hash !== a[0]);
    } else if (s.startsWith("delete from sessions where user_id")) {
      this.sessions = this.sessions.filter(x => x.user_id !== a[0]);
    } else if (s.startsWith("insert into email_codes")) {
      const row = { email: a[0], code_hash: a[1], expires_at: a[2], attempts: a[3], created_at: a[4] };
      const i = this.emailCodes.findIndex(r => r.email.toLowerCase() === a[0].toLowerCase());
      if (i >= 0) this.emailCodes[i] = row; else this.emailCodes.push(row);
    } else if (s.startsWith("delete from email_codes")) {
      this.emailCodes = this.emailCodes.filter(r => r.email.toLowerCase() !== String(a[0]).toLowerCase());
    } else if (s.startsWith("insert into password_resets")) {
      this.resets.push({ token_hash: a[0], user_id: a[1], expires_at: a[2], created_at: a[3] });
    } else if (s.startsWith("delete from password_resets")) {
      this.resets = this.resets.filter(x => x.token_hash !== a[0]);
    } else if (s.startsWith("insert into rate_limits")) {
      this.rates.set(a[0], { key: a[0], count: a[1], reset_at: a[2] });
    } else if (s.startsWith("insert into spotify_tokens")) {
      const keys = ["user_id", "spotify_user_id", "display_name", "access_token_enc", "refresh_token_enc", "expires_at", "top_artists", "top_genres", "scopes", "updated_at"];
      const row = Object.fromEntries(keys.map((k, i) => [k, a[i]]));
      const i = this.spotify.findIndex(r => r.user_id === a[0]);
      if (i >= 0) this.spotify[i] = row; else this.spotify.push(row);
    } else if (s.startsWith("delete from spotify_tokens")) {
      this.spotify = this.spotify.filter(r => r.user_id !== a[0]);
    } else if (s.startsWith("insert into recommendations_cache")) {
      const row = { user_id: a[0], cache_key: a[1], payload: a[2], expires_at: a[3], created_at: a[4] };
      const i = this.recCache.findIndex(r => r.user_id === a[0] && r.cache_key === a[1]);
      if (i >= 0) this.recCache[i] = row; else this.recCache.push(row);
    } else if (s.startsWith("insert into show_decisions")) {
      const row = { user_id: a[0], identity_key: a[1], decision: a[2], snapshot: a[3], created_at: a[4], updated_at: a[5] };
      const i = this.decisions.findIndex(r => r.user_id === a[0] && r.identity_key === a[1]);
      if (i >= 0) this.decisions[i] = { ...this.decisions[i], ...row, created_at: this.decisions[i].created_at }; else this.decisions.push(row);
    } else if (s.startsWith("delete from show_decisions")) {
      this.decisions = this.decisions.filter(r => !(r.user_id === a[0] && r.identity_key === a[1]));
    } else if (s.startsWith("insert into notification_prefs") && s.includes("last_onsale_checked_at")) {
      const row = this.prefs.find(r => r.user_id === a[0]);
      if (row) { row.last_onsale_checked_at = a[1]; row.updated_at = a[3]; }
      else this.prefs.push({ user_id: a[0], going_reminders: 1, reminder_lead_days: 1, new_show_alerts: 1, tracked_artists: "[]", tracked_venues: "[]", digest_cadence: "daily", onsale_alerts: 1, alert_cities: "[]", last_checked_at: null, last_onsale_checked_at: a[1], created_at: a[2], updated_at: a[3] });
    } else if (s.startsWith("insert into notification_prefs") && a.length === 4) {
      const row = this.prefs.find(r => r.user_id === a[0]);
      if (row) { row.last_checked_at = a[1]; row.updated_at = a[3]; }
      else this.prefs.push({ user_id: a[0], going_reminders: 1, reminder_lead_days: 1, new_show_alerts: 1, tracked_artists: "[]", alert_cities: "[]", last_checked_at: a[1], created_at: a[2], updated_at: a[3] });
    } else if (s.startsWith("insert into notification_prefs")) {
      const keys = ["user_id", "going_reminders", "reminder_lead_days", "new_show_alerts", "tracked_artists", "tracked_venues", "digest_cadence", "onsale_alerts", "alert_cities", "last_checked_at", "created_at", "updated_at"];
      const row = Object.fromEntries(keys.map((k, i) => [k, a[i]]));
      const i = this.prefs.findIndex(r => r.user_id === a[0]);
      if (i >= 0) this.prefs[i] = { ...this.prefs[i], ...row, created_at: this.prefs[i].created_at }; else this.prefs.push(row);
    } else if (s.startsWith("insert into notifications_sent")) {
      this.notifSent.push({ user_id: a[0], dedupe_key: a[1], kind: a[2], sent_at: a[3] });
    } else if (s.startsWith("insert into reminders_sent")) {
      this.reminders.push({ user_id: a[0], identity_key: a[1], show_date: a[2], sent_at: a[3] });
    } else if (s.startsWith("insert into setlist_playlists")) {
      const keys = ["user_id", "concert_id", "spotify_playlist_id", "playlist_url", "song_count", "created_at"];
      this.setlists.push(Object.fromEntries(keys.map((k, i) => [k, a[i]])));
    } else if (s.startsWith("insert into calendar_connections")) {
      const row = { id: a[0], user_id: a[1], label: a[2], feed_url_encrypted: a[3], enabled: 1, last_synced_at: null, last_status: "", last_counts: "{}", created_at: a[4], updated_at: a[5] };
      const i = this.calendars.findIndex(c => c.user_id === a[1]);
      if (i >= 0) this.calendars[i] = { ...this.calendars[i], ...row, id: this.calendars[i].id }; else this.calendars.push(row);
    } else if (s.startsWith("update calendar_connections")) {
      Object.assign(this.calendars.find(c => c.id === a[4]), { last_synced_at: a[0], last_status: a[1], last_counts: a[2], updated_at: a[3] });
    } else if (s.startsWith("delete from calendar_connections")) {
      this.calendars = this.calendars.filter(c => c.user_id !== a[0]);
    } else if (s.startsWith("insert into concerts")) {
      const keys = ["id", "user_id", "dedupe_key", "source", "external_id", "date", "bands", "title", "venue", "city", "state", "country", "place", "url", "start_time", "doors_time", "status", "created_at", "updated_at"];
      this.concerts.push(Object.fromEntries(keys.map((k, i) => [k, a[i]])));
    } else if (s.startsWith("update concerts")) {
      const row = this.concerts.find(c => c.id === a[16] && c.user_id === a[17]);
      const keys = ["dedupe_key", "source", "external_id", "date", "bands", "title", "venue", "city", "state", "country", "place", "url", "start_time", "doors_time", "status", "updated_at"];
      keys.forEach((k, i) => { row[k] = a[i]; });
    } else if (s.startsWith("delete from concerts")) {
      this.concerts = this.concerts.filter(c => !(c.id === a[0] && c.user_id === a[1]));
    }
  }
}

const req = (path, { method = "GET", body, cookie } = {}) => new Request(`http://test${path}`, {
  method,
  headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const futureKey = days => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

test("pure helpers: dedupe, normalize, passwords", async () => {
  assert.equal(dedupeKey({ url: "https://Example.com/x/" }), "u:https://example.com/x");
  assert.equal(
    dedupeKey({ date: "2024-03-15", bands: ["B Band", "A Band"], venue: "The Hall!" }),
    dedupeKey({ dateKey: "2024-03-15", bands: ["a band", "b-band"], venue: "the hall" }),
  );
  assert.equal(normalizeCandidate({ date: "2024-13-01", bands: ["X"] }), null);
  assert.equal(normalizeCandidate({ date: "2024-01-01" }), null);
  const future = normalizeCandidate({ dateKey: futureKey(30), bands: "Alpha / Beta", venue: "Hall", city: "Seattle", state: "WA" });
  assert.deepEqual(future.bands, ["Alpha", "Beta"]);
  assert.equal(future.status, "upcoming");
  assert.equal(future.place, "Seattle, WA");
  const { salt, hash } = await hashPassword("correct horse battery");
  assert.equal(await verifyPassword("correct horse battery", salt, hash), true);
  assert.equal(await verifyPassword("wrong password", salt, hash), false);
});

test("search mappers pull times, lineup, venue", () => {
  const tm = mapTicketmasterEvent({
    id: "tm1", name: "Glass Harbor", url: "https://www.ticketmaster.com/glass/event/tm1",
    dates: { start: { localDate: futureKey(10), localTime: "20:00:00" }, doorsTimes: { localTime: "19:00:00" }, status: { code: "onsale" } },
    _embedded: {
      venues: [{ name: "The Fillmore", city: { name: "San Francisco" }, state: { name: "California" }, country: { name: "United States" } }],
      attractions: [{ name: "Glass Harbor" }, { name: "Nightjar" }],
    },
    images: [{ url: "https://img.example.com/a.jpg", ratio: "16_9", width: 640 }],
  });
  assert.equal(tm.source, "ticketmaster");
  assert.equal(tm.startTime, "20:00");
  assert.equal(tm.doorsTime, "19:00");
  assert.deepEqual(tm.bands, ["Glass Harbor", "Nightjar"]);
  assert.equal(tm.place, "San Francisco, California");

  const tmDoorsFromNotes = mapTicketmasterEvent({
    id: "tm2", name: "Solo Act", url: "https://www.ticketmaster.com/x/event/tm2",
    dates: { start: { localDate: "2020-05-17", localTime: "21:00:00" }, status: { code: "ended" } },
    pleaseNote: "Doors open one hour before show time",
    _embedded: { venues: [{ name: "Club", city: { name: "Boston" } }], attractions: [{ name: "Solo Act" }] },
  });
  assert.equal(tmDoorsFromNotes.doorsTime, "20:00");
  assert.equal(tmDoorsFromNotes.status, "past");

  const sk = mapSongkickEvent({
    id: 123, displayName: "Headliner at Big Hall", uri: "https://www.songkick.com/concerts/123",
    start: { date: futureKey(5), time: "19:30:00" },
    venue: { displayName: "Big Hall", city: "Chicago" },
    performance: [{ artist: { displayName: "Opener" }, billingIndex: 2 }, { artist: { displayName: "Headliner" }, billingIndex: 1 }],
  });
  assert.deepEqual(sk.bands, ["Headliner", "Opener"]);
  assert.equal(sk.startTime, "19:30");

  const sf = mapSetlistFmEvent({
    id: "sf1", eventDate: "17-05-2019", url: "https://www.setlist.fm/setlist/x/sf1",
    artist: { name: "Old Band" }, venue: { name: "Old Hall", city: { name: "Austin", state: "Texas", country: { name: "United States" } } },
    tour: { name: "Reunion Tour" },
  });
  assert.equal(sf.date, "2019-05-17");
  assert.equal(sf.title, "Reunion Tour");
});

test("ICS and CSV export", () => {
  const concerts = [{
    id: "abc", date: futureKey(3), bands: ["Alpha", "Beta"], title: "", venue: "Hall, With Comma",
    place: "Seattle, WA", url: "https://example.com/e", startTime: "20:00", doorsTime: "19:00", status: "upcoming",
    source: "ticketmaster", externalId: "tm1", city: "Seattle", state: "WA", country: "",
  }];
  const ics = buildICS(concerts);
  assert.match(ics, /UID:abc@stubs\.app/);
  assert.match(ics, /Hall\\, With Comma/);
  assert.match(ics, /TRIGGER:-PT60M/);
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  const csv = concertsToCsv(concerts);
  assert.match(csv, /^Start Date,End Date/);
  assert.match(csv, /"Seattle, WA"/);
  assert.match(csv, /Alpha \/ Beta/);
});

test("unified login-or-signup and email-code sign-in", async () => {
  for (let i = 0; i < 20; i++) assert.match(generateEmailCode(), /^\d{6}$/);
  const env = { DB: new FakeDB(), RESEND_API_KEY: "re_test", MAIL_FROM: "Stubs <noreply@example.com>" };
  const ctx = { waitUntil() {} };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);

  // one form: first submit creates the account, second logs into it
  let res = await call("/api/auth/login-or-signup", { method: "POST", body: { email: "carol@example.com", password: "password-123", displayName: "Carol" } });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).created, true);
  res = await call("/api/auth/login-or-signup", { method: "POST", body: { email: "carol@example.com", password: "password-124" } });
  assert.equal(res.status, 401);
  res = await call("/api/auth/login-or-signup", { method: "POST", body: { email: "carol@example.com", password: "password-123" } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).created, false);

  // email codes: capture the outgoing mail, pull the code out of it
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  try {
    res = await call("/api/auth/email-code/request", { method: "POST", body: { email: "bob@example.com" } });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "bob@example.com");
    const code = sent[0].text.match(/\b(\d{6})\b/)[1];

    const wrong = code === "000000" ? "111111" : "000000";
    res = await call("/api/auth/email-code/verify", { method: "POST", body: { email: "bob@example.com", code: wrong } });
    assert.equal(res.status, 401);

    res = await call("/api/auth/email-code/verify", { method: "POST", body: { email: "bob@example.com", code } });
    assert.equal(res.status, 200);
    const firstLogin = await res.json();
    assert.equal(firstLogin.created, true); // passwordless sign-up
    assert.equal(firstLogin.user.email, "bob@example.com");

    // code is single-use
    res = await call("/api/auth/email-code/verify", { method: "POST", body: { email: "bob@example.com", code } });
    assert.equal(res.status, 400);

    // a fresh code logs back into the same account
    res = await call("/api/auth/email-code/request", { method: "POST", body: { email: "bob@example.com" } });
    assert.equal(res.status, 200);
    const code2 = sent.at(-1).text.match(/\b(\d{6})\b/)[1];
    res = await call("/api/auth/email-code/verify", { method: "POST", body: { email: "bob@example.com", code: code2 } });
    const secondLogin = await res.json();
    assert.equal(secondLogin.created, false);
    assert.equal(secondLogin.user.id, firstLogin.user.id);
  } finally { globalThis.fetch = realFetch; }

  // code-only accounts are told to use codes on the password form
  res = await call("/api/auth/login-or-signup", { method: "POST", body: { email: "bob@example.com", password: "password-123" } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "use_email_code");

  // no mail provider configured -> clear 503, not a silent failure
  const bare = { DB: new FakeDB() };
  res = await worker.fetch(req("/api/auth/email-code/request", { method: "POST", body: { email: "dan@example.com" } }), bare, ctx);
  assert.equal(res.status, 503);
});

test("google oauth sign-in and provider flags", async () => {
  const ctx = { waitUntil() {} };
  const bare = { DB: new FakeDB() };
  let res = await worker.fetch(req("/api/auth/providers"), bare, ctx);
  assert.deepEqual(await res.json(), { password: true, google: false, emailCode: false, calendar: false, spotify: false, seatgeek: false, predicthq: false });
  res = await worker.fetch(req("/api/auth/google/start"), bare, ctx);
  assert.equal(res.status, 503);

  const env = { DB: new FakeDB(), GOOGLE_CLIENT_ID: "cid-123", GOOGLE_CLIENT_SECRET: "csecret", APP_BASE_URL: "https://app.example.com" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  res = await call("/api/auth/providers");
  assert.equal((await res.json()).google, true);

  res = await call("/api/auth/google/start");
  assert.equal(res.status, 302);
  const loc = res.headers.get("Location");
  assert.match(loc, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  assert.match(loc, /client_id=cid-123/);
  assert.match(loc, /redirect_uri=http%3A%2F%2Ftest%2Fapi%2Fauth%2Fgoogle%2Fcallback/);
  const state = decodeURIComponent(res.headers.get("Set-Cookie").match(/stubs_oauth_state=([^;]+)/)[1]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("oauth2.googleapis.com/token")) return { ok: true, status: 200, json: async () => ({ access_token: "tok-1" }) };
    if (String(url).includes("openidconnect.googleapis.com/v1/userinfo")) return { ok: true, status: 200, json: async () => ({ email: "Gina@Example.com", email_verified: true, name: "Gina G" }) };
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    res = await call(`/api/auth/google/callback?code=abc&state=wrong`, { cookie: `stubs_oauth_state=${state}` });
    assert.equal(res.status, 400);
    res = await call(`/api/auth/google/callback?code=abc&state=${state}`, { cookie: `stubs_oauth_state=${state}` });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("Location"), "https://app.example.com/");
    const sessionCookie = res.headers.get("Set-Cookie").match(/stubs_session=([^;,]+)/)[1];
    res = await call("/api/auth/me", { cookie: `stubs_session=${sessionCookie}` });
    const me = (await res.json()).user;
    assert.equal(me.email, "gina@example.com");
    assert.equal(me.displayName, "Gina G");
  } finally { globalThis.fetch = realFetch; }
});

test("calendar connect, sync, scheduled cron, deletions", async () => {
  const ctx = { waitUntil() {} };
  const icsFor = events => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
  const ev1 = `BEGIN:VEVENT\r\nUID:g1@google.com\r\nDTSTART;TZID=America/New_York:${futureKey(20).replaceAll("-", "")}T200000\r\nSUMMARY:Glass Harbor / Nightjar @ The Fillmore\r\nLOCATION: The Fillmore, San Francisco, California, United States\r\nDESCRIPTION:Doors 7pm. Tickets: https://www.ticketmaster.com/glass/event/tm1\r\nEND:VEVENT`;
  const ev2 = `BEGIN:VEVENT\r\nUID:g2@google.com\r\nDTSTART;VALUE=DATE:${futureKey(25).replaceAll("-", "")}\r\nSUMMARY:Second Band @ Small Hall\r\nLOCATION: Small Hall, Boston, Massachusetts, United States\r\nEND:VEVENT`;
  const ev3 = `BEGIN:VEVENT\r\nUID:g3@google.com\r\nDTSTART;TZID=America/Chicago:${futureKey(30).replaceAll("-", "")}T193000\r\nSUMMARY:Cron Band @ Chicago Hall\r\nLOCATION: Chicago Hall, Chicago, Illinois, United States\r\nEND:VEVENT`;
  let icsNow = icsFor([ev1, ev2]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => icsNow });
  try {
    // without an encryption key, connecting is a clear 503 (after login)
    const bare = { DB: new FakeDB() };
    let res = await worker.fetch(req("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } }), bare, ctx);
    const bareCookie = res.headers.get("Set-Cookie").split(";")[0];
    res = await worker.fetch(req("/api/calendar", { method: "PUT", cookie: bareCookie, body: { url: "https://calendar.example.com/basic.ics" } }), bare, ctx);
    assert.equal(res.status, 503);

    const keyB64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const env = { DB: new FakeDB(), FEED_ENCRYPTION_KEY: keyB64 };
    const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
    res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
    const cookie = res.headers.get("Set-Cookie").split(";")[0];

    res = await call("/api/calendar", { method: "PUT", cookie, body: { url: "https://calendar.example.com/basic.ics" } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).connected, true);
    assert.ok(!env.DB.calendars[0].feed_url_encrypted.includes("calendar.example.com"), "feed URL stored encrypted");

    res = await call("/api/calendar/sync", { method: "POST", cookie });
    assert.equal(res.status, 200);
    let counts = (await res.json()).counts;
    assert.deepEqual([counts.added, counts.total], [2, 2]);

    res = await call("/api/concerts?limit=50", { cookie });
    let list = (await res.json()).concerts;
    const glass = list.find(c => c.bands.includes("Glass Harbor"));
    assert.equal(glass.startTime, "20:00");
    assert.equal(glass.doorsTime, "19:00");
    assert.equal(glass.source, "calendar");

    // idempotent re-sync, then a deletion in the feed removes ev2
    res = await call("/api/calendar/sync", { method: "POST", cookie });
    counts = (await res.json()).counts;
    assert.deepEqual([counts.added, counts.updated, counts.removed], [0, 0, 0]);
    icsNow = icsFor([ev1]);
    res = await call("/api/calendar/sync", { method: "POST", cookie });
    counts = (await res.json()).counts;
    assert.equal(counts.removed, 1);

    // hourly cron picks up a newly added event
    icsNow = icsFor([ev1, ev3]);
    const cronCtx = { promises: [], waitUntil(p) { this.promises.push(p); } };
    await worker.scheduled({}, env, cronCtx);
    await Promise.all(cronCtx.promises);
    res = await call("/api/concerts?limit=50", { cookie });
    list = (await res.json()).concerts;
    assert.ok(list.some(c => c.bands.includes("Cron Band")));

    res = await call("/api/calendar", { method: "DELETE", cookie });
    assert.equal(res.status, 200);
    res = await call("/api/calendar", { cookie });
    assert.equal((await res.json()).connected, false);
  } finally { globalThis.fetch = realFetch; }
});

test("spotify connect and ranked recommendations", async () => {
  const ctx = { waitUntil() {} };
  const keyB64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const env = {
    DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey",
    SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec", FEED_ENCRYPTION_KEY: keyB64,
  };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];

  // taste history: Glass Harbor x2, Nightjar x1, all Seattle; plus one TM-saved show
  for (const c of [
    { date: "2024-01-10", bands: ["Glass Harbor"], venue: "Hall A", city: "Seattle" },
    { date: "2024-06-10", bands: ["Glass Harbor"], venue: "Hall B", city: "Seattle" },
    { date: "2024-03-01", bands: ["Nightjar"], venue: "Hall A", city: "Seattle" },
    { date: futureKey(12), bands: ["Nightjar"], venue: "Saved Hall", city: "Seattle", source: "ticketmaster", externalId: "tm-saved" },
  ]) {
    res = await call("/api/concerts", { method: "POST", cookie, body: c });
    assert.equal(res.status, 201);
  }

  const tmEv = (id, name, date, city) => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    classifications: [{ segment: { name: "Music" } }],
    _embedded: {
      venues: [{ name: "Neptune Theatre", city: { name: city }, state: { name: "Washington" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  let tmCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes("accounts.spotify.com/api/token")) return { ok: true, status: 200, json: async () => ({ access_token: "access1", refresh_token: "refresh1", expires_in: 3600 }) };
    if (u.includes("api.spotify.com/v1/me/top/artists")) return { ok: true, status: 200, json: async () => ({ items: [
      { id: "sp1", name: "Spotify Band", genres: ["indie rock", "rock"] },
      { id: "sp2", name: "Glass Harbor", genres: ["rock"] },
    ] }) };
    if (u.includes("api.spotify.com/v1/me")) return { ok: true, status: 200, json: async () => ({ id: "user1", display_name: "Hank Listener" }) };
    if (u.includes("app.ticketmaster.com")) {
      tmCalls++;
      const kw = new URL(u).searchParams.get("keyword");
      const events = kw === "Glass Harbor"
        ? [tmEv("tm-glass-sea", "Glass Harbor", futureKey(10), "Seattle"), tmEv("tm-glass-away", "Glass Harbor", futureKey(11), "Portland")]
        : kw === "Spotify Band"
          ? [tmEv("tm-spot", "Spotify Band", futureKey(9), "Seattle"), tmEv("tm-glass-sea", "Glass Harbor", futureKey(10), "Seattle")]
          : kw === "Nightjar" ? [tmEv("tm-saved", "Nightjar", futureKey(12), "Seattle")]
          : [];
      return { ok: true, status: 200, json: async () => ({ _embedded: { events } }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    res = await call("/api/spotify/status", { cookie });
    assert.equal((await res.json()).connected, false);

    res = await call("/api/spotify/connect", { cookie });
    assert.equal(res.status, 302);
    assert.match(res.headers.get("Location"), /^https:\/\/accounts\.spotify\.com\/authorize\?/);
    assert.match(res.headers.get("Location"), /scope=user-top-read\+user-read-email/);
    const state = decodeURIComponent(res.headers.get("Set-Cookie").match(/stubs_spotify_state=([^;]+)/)[1]);

    res = await call(`/api/spotify/callback?code=xyz&state=${state}`, { cookie: `${cookie}; stubs_spotify_state=${state}` });
    assert.equal(res.status, 302);
    assert.ok(!env.DB.spotify[0].access_token_enc.includes("access1"), "spotify token stored encrypted");

    res = await call("/api/spotify/status", { cookie });
    const status = await res.json();
    assert.equal(status.connected, true);
    assert.equal(status.displayName, "Hank Listener");
    assert.deepEqual(status.topArtists, ["Spotify Band", "Glass Harbor"]);

    tmCalls = 0;
    res = await call("/api/recommendations", { cookie });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.taste.concertArtists[0].name, "Glass Harbor");
    assert.equal(payload.taste.concertArtists[0].count, 2);
    assert.deepEqual(payload.taste.spotifyArtists, ["Spotify Band", "Glass Harbor"]);
    const ids = payload.recommendations.map(r => r.externalId);
    assert.deepEqual(ids, ["tm-spot", "tm-glass-sea", "tm-glass-away"]); // saved tm-saved excluded, dup merged
    const sea = payload.recommendations.find(r => r.externalId === "tm-glass-sea");
    assert.ok(sea.matchedSeeds.includes("Glass Harbor") && sea.matchedSeeds.includes("Spotify Band"));
    assert.ok(sea.reasons.some(r => r.startsWith("In Seattle")));
    assert.equal(tmCalls, 3); // one search per seed

    // cached second load, refresh bypasses
    res = await call("/api/recommendations", { cookie });
    assert.equal(tmCalls, 3);
    res = await call("/api/recommendations?refresh=1", { cookie });
    assert.equal(tmCalls, 6);

    res = await call("/api/spotify", { method: "DELETE", cookie });
    assert.equal(res.status, 200);
    res = await call("/api/spotify/status", { cookie });
    assert.equal((await res.json()).connected, false);
  } finally { globalThis.fetch = realFetch; }

  // without a Ticketmaster key on the server, taste still comes back (no live shows)
  const bare = { DB: new FakeDB() };
  res = await worker.fetch(req("/api/auth/signup", { method: "POST", body: { email: "ivy@example.com", password: "password-123" } }), bare, ctx);
  const bareCookie = res.headers.get("Set-Cookie").split(";")[0];
  await worker.fetch(req("/api/concerts", { method: "POST", cookie: bareCookie, body: { date: "2024-02-02", bands: ["Solo Act"], venue: "Hall", city: "Denver" } }), bare, ctx);
  res = await worker.fetch(req("/api/recommendations"), bare, { cookie: undefined });
  assert.equal(res.status, 401);
  res = await worker.fetch(req("/api/recommendations", { cookie: bareCookie }), bare, ctx);
  const barePayload = await res.json();
  assert.equal(barePayload.configured.ticketmaster, false);
  assert.deepEqual(barePayload.recommendations, []);
  assert.equal(barePayload.taste.concertArtists[0].name, "Solo Act");
});

test("setlist playlist: setlist.fm songs matched on Spotify, created once", async () => {
  const ctx = { waitUntil() {} };
  const keyB64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const env = {
    DB: new FakeDB(), SETLISTFM_API_KEY: "sfkey",
    SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec", FEED_ENCRYPTION_KEY: keyB64,
  };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let tokenScope = "user-top-read user-read-email playlist-modify-private";
  let playlistCreates = 0, addedUris = null, playlistName = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("accounts.spotify.com/api/token")) return { ok: true, status: 200, json: async () => ({ access_token: "access1", refresh_token: "refresh1", expires_in: 3600, scope: tokenScope }) };
    if (u.includes("api.spotify.com/v1/me/top/artists")) return { ok: true, status: 200, json: async () => ({ items: [{ id: "sp1", name: "Glass Harbor", genres: ["rock"] }] }) };
    if (u.includes("api.spotify.com/v1/me/playlists")) {
      playlistCreates++;
      playlistName = JSON.parse(opts.body).name;
      return { ok: true, status: 201, json: async () => ({ id: "pl1" }) };
    }
    if (u.includes("/playlists/pl1/tracks")) { addedUris = JSON.parse(opts.body).uris; return { ok: true, status: 201, json: async () => ({ snapshot_id: "s1" }) }; }
    if (u.includes("api.spotify.com/v1/me")) return { ok: true, status: 200, json: async () => ({ id: "user1", display_name: "Hank" }) };
    if (u.includes("api.spotify.com/v1/search")) {
      const q = new URL(u).searchParams.get("q");
      if (q.includes("Harbor Lights")) return { ok: true, status: 200, json: async () => ({ tracks: { items: [{ uri: "spotify:track:1", name: "Harbor Lights - Live", artists: [{ name: "Glass Harbor" }] }] } }) };
      if (q.includes("Mladek")) return { ok: true, status: 200, json: async () => ({ tracks: { items: [
        { uri: "spotify:track:2", name: "Mladek", artists: [{ name: "Someone Else" }] },
        { uri: "spotify:track:3", name: "Mladek", artists: [{ name: "Glass Harbor" }] },
      ] } }) };
      return { ok: true, status: 200, json: async () => ({ tracks: { items: [] } }) };
    }
    if (u.includes("api.setlist.fm")) {
      const artist = new URL(u).searchParams.get("artistName");
      if (artist === "Glass Harbor") return { ok: true, status: 200, json: async () => ({ setlist: [{
        eventDate: "15-03-2024", artist: { name: "Glass Harbor" },
        sets: { set: [{ song: [{ name: "Intro", tape: true }, { name: "Harbor Lights" }, { name: "Mladek" }] }] },
      }] }) };
      return { ok: true, status: 200, json: async () => ({ setlist: [] }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
    const cookie = res.headers.get("Set-Cookie").split(";")[0];
    const mkConcert = async body => {
      res = await call("/api/concerts", { method: "POST", cookie, body });
      return (await res.json()).concert;
    };
    const past = await mkConcert({ date: "2024-03-15", bands: ["Glass Harbor", "Nightjar"], venue: "Neptune Theatre", city: "Seattle" });
    const future = await mkConcert({ date: futureKey(30), bands: ["Glass Harbor"], venue: "Neptune Theatre", city: "Seattle" });
    const unknown = await mkConcert({ date: "2024-04-01", bands: ["Unknown Band"], venue: "Club", city: "Seattle" });

    // future show: not yet
    res = await call(`/api/concerts/${future.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal(res.status, 400);

    // no Spotify connected yet
    res = await call(`/api/concerts/${past.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "spotify_not_connected");

    // connect with only the old scopes -> reconnect needed
    tokenScope = "user-top-read user-read-email";
    res = await call("/api/spotify/connect", { cookie });
    const state1 = decodeURIComponent(res.headers.get("Set-Cookie").match(/stubs_spotify_state=([^;]+)/)[1]);
    assert.match(res.headers.get("Location"), /playlist-modify-private/);
    res = await call(`/api/spotify/callback?code=x&state=${state1}`, { cookie: `${cookie}; stubs_spotify_state=${state1}` });
    assert.equal(res.status, 302);
    res = await call(`/api/concerts/${past.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "spotify_reconnect_needed");

    // reconnect with playlist scope granted -> playlist built from the setlist
    tokenScope = "user-top-read user-read-email playlist-modify-private";
    res = await call("/api/spotify/connect", { cookie });
    const state2 = decodeURIComponent(res.headers.get("Set-Cookie").match(/stubs_spotify_state=([^;]+)/)[1]);
    res = await call(`/api/spotify/callback?code=x&state=${state2}`, { cookie: `${cookie}; stubs_spotify_state=${state2}` });
    assert.equal(res.status, 302);
    res = await call(`/api/concerts/${past.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal(res.status, 200);
    const made = await res.json();
    assert.equal(made.playlistUrl, "https://open.spotify.com/playlist/pl1");
    assert.equal(made.songCount, 2); // tape intro skipped, Nightjar had no setlist
    assert.deepEqual(made.bandsFound, ["Glass Harbor"]);
    assert.ok(playlistName.startsWith("2024-03-15 · Glass Harbor / Nightjar @ Neptune Theatre"));
    assert.deepEqual(addedUris, ["spotify:track:1", "spotify:track:3"]); // artist match wins for Mladek

    // second tap reuses the stored playlist
    res = await call(`/api/concerts/${past.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal((await res.json()).reused, true);
    assert.equal(playlistCreates, 1);

    // no setlist posted -> clear 404
    res = await call(`/api/concerts/${unknown.id}/setlist-playlist`, { method: "POST", cookie });
    assert.equal(res.status, 404);
  } finally { globalThis.fetch = realFetch; }
});

test("discover filters/sorts and decisions (interested/going/hidden)", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  await call("/api/concerts", { method: "POST", cookie, body: { date: "2024-01-10", bands: ["Glass Harbor"], venue: "Hall A", city: "Seattle" } });

  const nextDow = (dow, weeks = 0) => {
    const today = new Date();
    const add = ((dow + 7 - today.getUTCDay()) % 7) + weeks * 7;
    return new Date(Date.now() + add * 864e5).toISOString().slice(0, 10);
  };
  const tmEv = (id, name, date, city, genre, price) => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    classifications: [{ segment: { name: "Music" }, genre: { name: genre } }],
    priceRanges: [{ min: price, max: price + 20, currency: "USD" }],
    _embedded: {
      venues: [{ name: "Neptune Theatre", city: { name: city }, state: { name: "Washington" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  const evRock = tmEv("tm-rock", "Glass Harbor", nextDow(6, 0), "Seattle", "Rock", 80);
  const evPop = tmEv("tm-pop", "Pop Star", nextDow(1, 0), "Seattle", "Pop", 40);
  const evJazz = tmEv("tm-jazz", "Jazz Cat", nextDow(6, 1), "Portland", "Jazz", 120);
  let tmCalls = 0, lastTmUrl = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    tmCalls++;
    lastTmUrl = String(url);
    return { ok: true, status: 200, json: async () => ({ _embedded: { events: [evRock, evPop, evJazz] } }) };
  };
  try {
    res = await call("/api/discover", { cookie });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.total, 3);
    assert.equal(body.city, "Seattle"); // inferred from history when not given
    assert.ok(body.genres.some(g => g.name === "Rock" && g.count === 1));
    assert.equal(tmCalls, 1);

    res = await call("/api/discover?genre=Rock", { cookie });
    body = await res.json();
    assert.deepEqual(body.shows.map(s => s.externalId), ["tm-rock"]);
    assert.equal(tmCalls, 1); // genre filter rides the cached pool

    res = await call("/api/discover?sort=price-low", { cookie });
    assert.deepEqual((await res.json()).shows.map(s => s.externalId), ["tm-pop", "tm-rock", "tm-jazz"]);

    res = await call("/api/discover?maxPrice=50", { cookie });
    assert.deepEqual((await res.json()).shows.map(s => s.externalId), ["tm-pop"]);

    res = await call("/api/discover?weekend=1", { cookie });
    const weekendShows = (await res.json()).shows;
    assert.deepEqual(weekendShows.map(s => s.externalId).sort(), ["tm-jazz", "tm-rock"]);
    for (const s of weekendShows) assert.ok([0, 6].includes(new Date(`${s.date}T12:00:00Z`).getUTCDay()));

    // decisions: interested annotates, hidden removes (and un-hiding restores)
    res = await call("/api/discover?genre=Rock", { cookie });
    const rock = (await res.json()).shows[0];
    res = await call("/api/decisions", { method: "PUT", cookie, body: { candidate: rock, decision: "interested" } });
    assert.equal((await res.json()).decision, "interested");
    res = await call("/api/discover?genre=Rock", { cookie });
    assert.equal((await res.json()).shows[0].decision, "interested");

    res = await call("/api/discover?genre=Pop", { cookie });
    const pop = (await res.json()).shows[0];
    res = await call("/api/decisions", { method: "PUT", cookie, body: { candidate: pop, decision: "hidden" } });
    assert.equal(res.status, 200);
    res = await call("/api/discover", { cookie });
    assert.ok(!(await res.json()).shows.some(s => s.externalId === "tm-pop"), "hidden show leaves Discover");

    // hidden also steers recommendations
    res = await call("/api/recommendations", { cookie });
    let recIds = (await res.json()).recommendations.map(r => r.externalId);
    assert.ok(!recIds.includes("tm-pop"));
    assert.ok(recIds.includes("tm-rock"));

    res = await call("/api/decisions", { method: "PUT", cookie, body: { candidate: pop, decision: null } });
    assert.equal((await res.json()).decision, null);
    res = await call("/api/discover?genre=Pop", { cookie });
    assert.equal((await res.json()).shows.length, 1);

    res = await call("/api/decisions", { cookie });
    const decisions = (await res.json()).decisions;
    assert.deepEqual(decisions.map(d => [d.identityKey, d.decision]), [["ticketmaster:tm-rock", "interested"]]);
    assert.equal(decisions[0].snapshot.bands[0], "Glass Harbor");

    // near-me coordinates replace the city parameter upstream
    res = await call("/api/discover?lat=47.61&long=-122.33", { cookie });
    assert.equal(res.status, 200);
    assert.match(lastTmUrl, /latlong=47\.61%2C-122\.33/);
    assert.ok(!lastTmUrl.includes("city="));
    res = await call("/api/discover?lat=999&long=0", { cookie });
    assert.equal(res.status, 400);
  } finally { globalThis.fetch = realFetch; }
});

test("calendar resolution enriches unmatched events via ticketmaster scoring", async () => {
  const cand = { date: "2026-01-01", bands: ["Resolve Band"], venue: "Neptune Theatre", city: "Seattle" };
  assert.equal(scoreMatch(cand, { ...cand }), 75);
  assert.equal(scoreMatch(cand, { ...cand, venue: "Other Hall" }), 35);
  assert.equal(scoreMatch(cand, { ...cand, date: "2026-01-02" }), 0);

  const ctx = { waitUntil() {} };
  const keyB64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const env = { DB: new FakeDB(), FEED_ENCRYPTION_KEY: keyB64, TICKETMASTER_API_KEY: "tmkey" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0",
    "BEGIN:VEVENT", "UID:res1@google.com", `DTSTART;VALUE=DATE:${futureKey(15).replaceAll("-", "")}`,
    "SUMMARY:Resolve Band @ Neptune Theatre", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes("calendar.example.com")) return { ok: true, status: 200, text: async () => ics };
    if (u.includes("app.ticketmaster.com")) return { ok: true, status: 200, json: async () => ({ _embedded: { events: [{
      id: "tm-res", name: "Resolve Band", url: "https://www.ticketmaster.com/resolve/event/tm-res",
      dates: { start: { localDate: futureKey(15), localTime: "21:00:00" }, doorsTimes: { localTime: "19:30:00" }, status: { code: "onsale" } },
      _embedded: {
        venues: [{ name: "Neptune Theatre", city: { name: "Seattle" }, state: { name: "Washington" }, country: { name: "United States" } }],
        attractions: [{ name: "Resolve Band" }],
      },
    }] } }) };
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    res = await call("/api/calendar", { method: "PUT", cookie, body: { url: "https://calendar.example.com/basic.ics" } });
    assert.equal(res.status, 200);
    res = await call("/api/calendar/sync", { method: "POST", cookie });
    const counts = (await res.json()).counts;
    assert.equal(counts.resolved, 1);
    assert.equal(counts.added, 1);
    res = await call("/api/concerts", { cookie });
    const concert = (await res.json()).concerts[0];
    assert.equal(concert.source, "calendar"); // UID identity kept for future syncs/deletions
    assert.equal(concert.externalId, "res1@google.com");
    assert.equal(concert.startTime, "21:00");
    assert.equal(concert.doorsTime, "19:30");
    assert.equal(concert.url, "https://www.ticketmaster.com/resolve/event/tm-res");
    assert.equal(concert.place, "Seattle, Washington");
  } finally { globalThis.fetch = realFetch; }
});

test("day-before reminders for going shows are deduped", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), RESEND_API_KEY: "re_x", MAIL_FROM: "Stubs <noreply@example.com>" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  res = await call("/api/decisions", {
    method: "PUT", cookie,
    body: { candidate: { date: futureKey(1), bands: ["Tomorrow Band"], venue: "Big Hall", city: "Seattle", startTime: "20:00", doorsTime: "19:00", source: "ticketmaster", externalId: "tm-tom" }, decision: "going" },
  });
  assert.equal(res.status, 200);

  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert.match(String(url), /api\.resend\.com/);
    sent.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  try {
    const runCron = async () => {
      const c = { promises: [], waitUntil(p) { this.promises.push(p); } };
      await worker.scheduled({}, env, c);
      await Promise.all(c.promises);
    };
    await runCron();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "hank@example.com");
    assert.match(sent[0].subject, /Tomorrow Band/);
    assert.match(sent[0].text, /Big Hall/);
    assert.match(sent[0].text, /Doors 19:00/);
    await runCron();
    assert.equal(sent.length, 1); // deduped by reminders_sent
  } finally { globalThis.fetch = realFetch; }
});

test("notification prefs and new-show digest alerts", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey", RESEND_API_KEY: "re_x", MAIL_FROM: "Stubs <noreply@example.com>" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  await call("/api/concerts", { method: "POST", cookie, body: { date: "2024-01-10", bands: ["Glass Harbor"], venue: "Hall A", city: "Seattle" } });
  await call("/api/concerts", { method: "POST", cookie, body: { date: futureKey(11), bands: ["Glass Harbor"], venue: "Neptune Theatre", city: "Seattle", source: "ticketmaster", externalId: "tm-saved" } });
  await call("/api/decisions", { method: "PUT", cookie, body: { candidate: { date: futureKey(1), bands: ["Tomorrow Band"], venue: "Big Hall", city: "Seattle", source: "ticketmaster", externalId: "tm-tom" }, decision: "going" } });

  res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { trackedArtists: [" Tracked Band ", "tracked band"], reminderLeadDays: 99 } });
  assert.equal(res.status, 400); // lead days validated
  res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { trackedArtists: [" Tracked Band ", "tracked band"] } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).trackedArtists, ["Tracked Band"]); // trimmed + deduped

  const tmEv = (id, name, date) => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    _embedded: {
      venues: [{ name: "Neptune Theatre", city: { name: "Seattle" }, state: { name: "Washington" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("api.resend.com")) { sent.push(JSON.parse(opts.body)); return { ok: true, status: 200 }; }
    if (u.includes("app.ticketmaster.com")) {
      const kw = new URL(u).searchParams.get("keyword");
      const events = kw === "Tracked Band" ? [tmEv("tm-new1", "Tracked Band", futureKey(10))]
        : kw === "Glass Harbor" ? [tmEv("tm-new2", "Glass Harbor", futureKey(12)), tmEv("tm-saved", "Glass Harbor", futureKey(11))]
        : [];
      return { ok: true, status: 200, json: async () => ({ _embedded: { events } }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const runCron = async () => {
    const c = { promises: [], waitUntil(p) { this.promises.push(p); } };
    await worker.scheduled({}, env, c);
    await Promise.all(c.promises);
  };
  try {
    await runCron();
    const reminder = sent.find(m => m.subject.includes("Tomorrow Band"));
    const digest = sent.find(m => m.subject.startsWith("New shows"));
    assert.ok(reminder, "going reminder sent");
    assert.ok(digest, "new-show digest sent");
    assert.match(digest.text, /Tracked Band/);
    assert.match(digest.text, /Glass Harbor/);
    assert.equal(sent.length, 2);

    await runCron(); // same day: digest gated by last-checked, reminder deduped
    assert.equal(sent.length, 2);

    // opt out of new-show alerts (reset the daily gate by hand), then no digest
    res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { newShowAlerts: false, trackedArtists: ["Tracked Band"] } });
    assert.equal(res.status, 200);
    env.DB.prefs[0].last_checked_at = 0;
    await runCron();
    assert.equal(sent.length, 2);

    // opt out of going reminders too
    res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { goingReminders: false, newShowAlerts: false } });
    assert.equal(res.status, 200);
    env.DB.reminders.length = 0; // prove the toggle, not just dedupe, blocks it
    await runCron();
    assert.equal(sent.length, 2);
  } finally { globalThis.fetch = realFetch; }
});

test("discover coverage: pagination, metro radius, all segments, songkick merge", async () => {
  const ctx = { waitUntil() {} };
  const env = {
    DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey", SONGKICK_API_KEY: "skkey", SEATGEEK_CLIENT_ID: "sgid",
    PREDICTHQ_API_KEY: "phqkey",
    VENUE_FEEDS_JSON: JSON.stringify([{ url: "https://venue.example.com/feed.ics", venue: "Feed Hall", city: "New York" }]),
  };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];

  const tmEv = (id, name, date, venue, segment = "Music", genre = "Rock") => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    classifications: [{ segment: { name: segment }, genre: { name: genre } }],
    _embedded: {
      venues: [{ name: venue, city: { name: "New York" }, state: { name: "New York" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  const evRock = tmEv("tm-rock", "Glass Harbor", futureKey(10), "Neptune Theatre");
  const evArts = tmEv("tm-arts", "Stage Play", futureKey(11), "Public Theater", "Arts & Theatre", "Drama");
  const evJazz = tmEv("tm-jazz", "Jazz Cat", futureKey(12), "Blue Note", "Music", "Jazz");
  const skEv = (id, band, venue, date) => ({
    id, displayName: `${band} at ${venue}`, type: "Concert", uri: `https://www.songkick.com/concerts/${id}`,
    start: { date, time: "20:00:00" },
    venue: { displayName: venue, city: "New York" },
    performance: [{ artist: { displayName: band }, billingIndex: 1 }],
  });
  const tmUrls = [];
  const sgEv = (id, band, date, venue) => ({
    id, title: band, short_title: band, datetime_local: `${date}T20:00:00`, time_tbd: false,
    url: `https://seatgeek.com/${id}`, stats: { lowest_price: 30, highest_price: 90 },
    venue: { name: venue, city: "New York", state: "NY", country: "US" },
    performers: [{ name: band, primary: true }], taxonomies: [{ name: "concert" }],
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes("venue.example.com/feed.ics")) return { ok: true, status: 200, text: async () => [
      "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:vf1@venue", `DTSTART;VALUE=DATE:${futureKey(13).replaceAll("-", "")}`,
      "SUMMARY:Feed Band @ Feed Hall", "LOCATION: Feed Hall, New York, NY", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n") };
    if (u.includes("api.predicthq.com")) {
      const sp = new URL(u).searchParams;
      const phEv = (id, band, date, venue) => ({
        id, title: band, category: "concerts", labels: ["concert", "music"], start: `${date}T20:00:00`,
        url: `https://predicthq.com/${id}`,
        entities: [{ name: band, type: "performer" }, { name: venue, type: "venue", address: { locality: "New York", region: "NY" } }],
      });
      const evs = sp.get("q") ? [phEv("ph1", "PHQ Band", futureKey(14), "PHQ Hall")]
        : [phEv("ph1", "PHQ Band", futureKey(14), "PHQ Hall"), phEv("ph2", "Glass Harbor", futureKey(10), "Neptune Theatre")];
      return { ok: true, status: 200, json: async () => ({ results: evs, count: evs.length }) };
    }
    if (u.includes("api.seatgeek.com")) {
      const sp = new URL(u).searchParams;
      const geo = sp.get("lat") ? [sgEv(901, "SG Band", futureKey(13), "SG Hall"), sgEv(902, "Glass Harbor", futureKey(10), "Neptune Theatre")] : [sgEv(901, "SG Band", futureKey(13), "SG Hall")];
      return { ok: true, status: 200, json: async () => ({ events: geo, meta: { total: geo.length } }) };
    }
    if (u.includes("search/locations.json")) return { ok: true, status: 200, json: async () => ({ resultsPage: { results: { location: [{ metroArea: { id: 99, displayName: "New York" } }] } } }) };
    if (u.includes("metro_areas/99/calendar.json")) return { ok: true, status: 200, json: async () => ({ resultsPage: { totalEntries: 2, results: { event: [
      skEv(555, "SK Band", "Secret Club", futureKey(13)),
      skEv(556, "Glass Harbor", "Neptune Theatre", futureKey(10)), // dup of the TM rock show
    ] } } }) };
    if (u.includes("app.ticketmaster.com")) {
      tmUrls.push(u);
      const page = Number(new URL(u).searchParams.get("page") || 0);
      const events = page === 0 ? [evRock] : [evArts, evJazz];
      return { ok: true, status: 200, json: async () => ({ _embedded: { events }, page: { totalPages: 2, number: page, totalElements: 3 } }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    res = await call("/api/discover?city=New%20York&segment=all", { cookie });
    assert.equal(res.status, 200);
    const body = await res.json();
    const venues = body.shows.map(s => s.venue);
    assert.ok(venues.includes("Public Theater"), "page-2 arts venue included when segment=all");
    assert.ok(venues.includes("Blue Note"));
    assert.ok(venues.includes("Secret Club"), "songkick-only venue merged in");
    assert.equal(venues.filter(v => v === "Neptune Theatre").length, 1, "TM/SK/SG duplicate collapsed");
    assert.ok(venues.includes("SG Hall"), "seatgeek-only venue merged in");
    assert.ok(venues.includes("PHQ Hall"), "predicthq-only venue merged in");
    assert.ok(venues.includes("Feed Hall"), "venue ICS feed merged in");

    res = await call("/api/search/predicthq?q=PHQ%20Band", { cookie });
    assert.equal(res.status, 200);
    const phResults = (await res.json()).results;
    assert.equal(phResults[0].source, "predicthq");
    assert.deepEqual(phResults[0].bands, ["PHQ Band"]);

    res = await call("/api/search/seatgeek?q=SG%20Band", { cookie });
    assert.equal(res.status, 200);
    const sgResults = (await res.json()).results;
    assert.equal(sgResults[0].source, "seatgeek");
    assert.deepEqual(sgResults[0].bands, ["SG Band"]);
    assert.equal(body.pagesFetched, 2);
    assert.match(tmUrls[0], /latlong=40\.7128%2C-74\.006/);
    assert.match(tmUrls[0], /radius=25/);
    assert.ok(!tmUrls[0].includes("city="), "metro radius replaces exact city matching");
    assert.ok(!tmUrls[0].includes("classificationName"), "no segment pre-filter on the fetch");

    res = await call("/api/discover?city=New%20York", { cookie }); // default segment=Music
    const musicOnly = (await res.json()).shows;
    assert.ok(!musicOnly.some(s => s.venue === "Public Theater"), "arts venue filtered out by segment=Music");
    assert.ok(musicOnly.some(s => s.venue === "Secret Club"));
  } finally { globalThis.fetch = realFetch; }
});

test("venue follows, onsale alerts, cadence prefs, interested in calendar feed", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey", RESEND_API_KEY: "re_x", MAIL_FROM: "Stubs <noreply@example.com>" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  await call("/api/concerts", { method: "POST", cookie, body: { date: "2024-01-10", bands: ["Glass Harbor"], venue: "Hall A", city: "Seattle" } });

  res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { trackedVenues: ["Secret Club"], digestCadence: "monthly" } });
  assert.equal(res.status, 400);
  res = await call("/api/notifications/prefs", { method: "PUT", cookie, body: { trackedVenues: ["Secret Club"], digestCadence: "weekly" } });
  assert.equal(res.status, 200);
  let prefs = (await res.json());
  assert.deepEqual(prefs.trackedVenues, ["Secret Club"]);
  assert.equal(prefs.digestCadence, "weekly");
  assert.equal(prefs.onsaleAlerts, true);

  const tmEv = (id, name, date, venue, saleStart = "") => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    sales: { public: { startDateTime: saleStart } },
    _embedded: {
      venues: [{ name: venue, city: { name: "Seattle" }, state: { name: "Washington" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  const saleSoon = new Date(Date.now() + 6 * 3600e3).toISOString();
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("api.resend.com")) { sent.push(JSON.parse(opts.body)); return { ok: true, status: 200 }; }
    if (u.includes("app.ticketmaster.com")) {
      const kw = new URL(u).searchParams.get("keyword");
      const events = kw === "Secret Club" ? [tmEv("tm-venue1", "Venue Band", futureKey(10), "Secret Club", new Date(Date.now() + 10 * 864e5).toISOString())]
        : kw === "Glass Harbor" ? [tmEv("tm-onsale", "Glass Harbor", futureKey(20), "Neptune Theatre", saleSoon)]
        : [];
      return { ok: true, status: 200, json: async () => ({ _embedded: { events } }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const runCron = async () => {
    const c = { promises: [], waitUntil(p) { this.promises.push(p); } };
    await worker.scheduled({}, env, c);
    await Promise.all(c.promises);
  };
  try {
    await runCron();
    const digest = sent.find(m => m.subject.startsWith("New shows"));
    const onsale = sent.find(m => m.subject.startsWith("On sale soon"));
    assert.ok(digest, "venue-follow digest sent");
    assert.match(digest.text, /Venue Band/);
    assert.match(digest.text, /Secret Club/);
    assert.ok(onsale, "onsale alert sent");
    assert.match(onsale.text, /Glass Harbor/);
    assert.match(onsale.text, /on sale/i);
    assert.equal(sent.length, 2);
    await runCron(); // cadence + onsale gates hold
    assert.equal(sent.length, 2);
  } finally { globalThis.fetch = realFetch; }

  // Interested picks show up in the calendar feed, prefixed; Going shows are plain concerts
  await call("/api/concerts", { method: "POST", cookie, body: { date: futureKey(5), bands: ["Going Band"], venue: "Big Hall", city: "Seattle" } });
  await call("/api/decisions", { method: "PUT", cookie, body: { candidate: { date: futureKey(6), bands: ["Interested Band"], venue: "Club", city: "Seattle", source: "ticketmaster", externalId: "tm-int1" }, decision: "interested" } });
  res = await call("/api/auth/me", { cookie });
  const feedPath = (await res.json()).feedPath;
  res = await call(feedPath);
  const ics = await res.text();
  assert.match(ics, /SUMMARY:Interested: Interested Band/);
  assert.match(ics, /SUMMARY:Going Band/);
  assert.ok(!ics.includes("Interested: Going Band"));
});

test("cloudflare email binding is preferred over resend", async () => {
  const ctx = { waitUntil() {} };
  const sent = [];
  const env = {
    DB: new FakeDB(), MAIL_FROM: "Stubs <noreply@example.com>",
    SEB: { send: async msg => { sent.push(msg); } },
  };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/providers");
  assert.equal((await res.json()).emailCode, true); // CF binding alone counts as configured

  res = await call("/api/auth/email-code/request", { method: "POST", body: { email: "cf@example.com" } });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "cf@example.com");
  assert.equal(sent[0].from.email, "noreply@example.com");
  assert.equal(sent[0].from.name, "Stubs");
  const code = sent[0].text.match(/\b(\d{6})\b/)[1];

  res = await call("/api/auth/email-code/verify", { method: "POST", body: { email: "cf@example.com", code } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).user.email, "cf@example.com");
});

test("unified search merges sources, attraction fallback, then musicbrainz fallback", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey", SEATGEEK_CLIENT_ID: "sgid", SETLISTFM_API_KEY: "sfkey" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];

  const tmEv = (id, name, date, venue) => ({
    id, name, url: `https://www.ticketmaster.com/${id}`,
    dates: { start: { localDate: date, localTime: "20:00:00" }, status: { code: "onsale" } },
    _embedded: {
      venues: [{ name: venue, city: { name: "Seattle" }, state: { name: "Washington" }, country: { name: "United States" } }],
      attractions: [{ name }],
    },
  });
  const sgEv = (id, band, date, venue) => ({
    id, title: band, short_title: band, datetime_local: `${date}T20:00:00`, time_tbd: false,
    url: `https://seatgeek.com/${id}`, venue: { name: venue, city: "Seattle", state: "WA", country: "US" },
    performers: [{ name: band, primary: true }], taxonomies: [{ name: "concert" }], stats: {},
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    const parsed = new URL(u);
    if (u.includes("app.ticketmaster.com/discovery/v2/attractions.json")) {
      return { ok: true, status: 200, json: async () => ({ _embedded: { attractions: [{ id: "attr1", name: "Obscure Band" }] } }) };
    }
    if (u.includes("app.ticketmaster.com/discovery/v2/events.json")) {
      if (parsed.searchParams.get("attractionId") === "attr1") return { ok: true, status: 200, json: async () => ({ _embedded: { events: [tmEv("tm-obscure", "Obscure Band", "2019-05-17", "Neptune Theatre")] } }) };
      const kw = parsed.searchParams.get("keyword");
      if (kw === "Glass Harbor") return { ok: true, status: 200, json: async () => ({ _embedded: { events: [tmEv("tm-glass", "Glass Harbor", futureKey(10), "Neptune Theatre")] } }) };
      return { ok: true, status: 200, json: async () => ({ _embedded: { events: [] } }) };
    }
    if (u.includes("api.seatgeek.com")) {
      const q = parsed.searchParams.get("q") || "";
      const evs = q.includes("Glass") ? [sgEv(777, "Glass Harbor", futureKey(10), "Neptune Theatre")] : [];
      return { ok: true, status: 200, json: async () => ({ events: evs }) };
    }
    if (u.includes("api.setlist.fm")) return { ok: true, status: 200, json: async () => ({ setlist: [] }) };
    if (u.includes("musicbrainz.org")) return { ok: true, status: 200, json: async () => ({ events: [{
      id: "mb1", name: "Glass Harbor", date: "2019-05-17", time: "20:00:00", area: { name: "Seattle" },
      relations: [{ type: "artist", artist: { name: "Glass Harbor" } }, { type: "venue", venue: { name: "Neptune Theatre" } }],
    }] }) };
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    // TM keyword search misses, attraction lookup finds it
    res = await call("/api/search/all?q=Obscure%20Band", { cookie });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.fallbackUsed, false);
    assert.equal(body.results[0].source, "ticketmaster");
    assert.deepEqual(body.results[0].bands, ["Obscure Band"]);

    // TM + SeatGeek same show collapses to one (Ticketmaster kept)
    res = await call("/api/search/all?q=Glass%20Harbor", { cookie });
    body = await res.json();
    assert.equal(body.results.length, 1);
    assert.equal(body.results[0].source, "ticketmaster");

    // nothing anywhere -> MusicBrainz past-show fallback
    res = await call("/api/search/all?q=No%20Such%20Act", { cookie });
    body = await res.json();
    assert.equal(body.fallbackUsed, true);
    assert.equal(body.results[0].source, "musicbrainz");
    assert.deepEqual(body.results[0].bands, ["Glass Harbor"]);
    assert.equal(body.results[0].venue, "Neptune Theatre");
    assert.equal(body.results[0].date, "2019-05-17");
  } finally { globalThis.fetch = realFetch; }
});

test("external (bandsintown) events merge into discover deduped", async () => {
  const ctx = { waitUntil() {} };
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "tmkey" };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);
  let res = await call("/api/auth/signup", { method: "POST", body: { email: "hank@example.com", password: "password-123" } });
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  const btPayload = (externalId, bands, venue, date) => JSON.stringify({
    source: "bandsintown", externalId, date, bands, title: "", venue, city: "New York", state: "NY",
    country: "United States", place: "New York, NY", url: `https://www.bandsintown.com/e/${externalId}`,
    startTime: "20:00", doorsTime: "", status: "upcoming", image: "",
  });
  env.DB.externalEvents.push(
    { source: "bandsintown", external_id: "bt1", metro_key: "newyork", date: futureKey(12), payload: btPayload("bt1", ["BT Band"], "BT Hall", futureKey(12)), fetched_at: 1 },
    { source: "bandsintown", external_id: "bt2", metro_key: "newyork", date: futureKey(10), payload: btPayload("bt2", ["Glass Harbor"], "Neptune Theatre", futureKey(10)), fetched_at: 1 },
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ _embedded: { events: [{
    id: "tm-rock", name: "Glass Harbor", url: "https://www.ticketmaster.com/tm-rock",
    dates: { start: { localDate: futureKey(10), localTime: "20:00:00" }, status: { code: "onsale" } },
    _embedded: {
      venues: [{ name: "Neptune Theatre", city: { name: "New York" }, state: { name: "New York" }, country: { name: "United States" } }],
      attractions: [{ name: "Glass Harbor" }],
    },
  }] } }) });
  try {
    res = await call("/api/discover?city=New%20York&segment=all", { cookie });
    assert.equal(res.status, 200);
    const shows = (await res.json()).shows;
    assert.ok(shows.some(s => s.venue === "BT Hall" && s.source === "bandsintown"), "bandsintown-only venue merged in");
    const neptune = shows.filter(s => s.venue === "Neptune Theatre");
    assert.equal(neptune.length, 1, "TM/Bandsintown duplicate collapsed");
    assert.equal(neptune[0].source, "ticketmaster");
  } finally { globalThis.fetch = realFetch; }
});

test("api flow: signup, concerts, dedupe, import, feed, search proxy, delete", async () => {
  const env = { DB: new FakeDB(), TICKETMASTER_API_KEY: "test-tm-key" };
  const ctx = { waitUntil() {} };
  const call = (path, opts) => worker.fetch(req(path, opts), env, ctx);

  let res = await call("/api/auth/me");
  assert.equal(res.status, 401);

  res = await call("/api/auth/signup", { method: "POST", body: { email: "Alice@Example.com", password: "hunter2-hunter2", displayName: "Alice" } });
  assert.equal(res.status, 201);
  const cookie = res.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await res.json()).user.email, "alice@example.com");

  res = await call("/api/auth/signup", { method: "POST", body: { email: "alice@example.com", password: "hunter2-hunter2" } });
  assert.equal(res.status, 409);

  const future = futureKey(30);
  const concert = { date: future, bands: ["Alpha", "Beta"], venue: "Big Hall", city: "Seattle", state: "WA", source: "ticketmaster", externalId: "tm1", startTime: "20:00", doorsTime: "19:00", url: "https://www.ticketmaster.com/alpha/event/tm1" };
  res = await call("/api/concerts", { method: "POST", cookie, body: concert });
  assert.equal(res.status, 201);
  const created = (await res.json()).concert;
  assert.deepEqual(created.bands, ["Alpha", "Beta"]);

  res = await call("/api/concerts", { method: "POST", cookie, body: concert });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).created, false); // deduped by URL

  res = await call("/api/concerts/import", {
    method: "POST", cookie,
    body: { concerts: [concert, { date: "2023-05-17", bands: ["Imported Band"], venue: "Old Hall", city: "Portland" }, { nope: true }] },
  });
  assert.deepEqual(await res.json(), { added: 1, skipped: 1, invalid: 1, total: 3 });

  res = await call("/api/concerts?q=alpha", { cookie });
  assert.equal((await res.json()).total, 1);

  // private feed by token contains the upcoming show
  res = await call("/api/auth/me", { cookie });
  const me = await res.json();
  assert.ok(me.feedPath.includes("/api/feed/"));
  res = await call(me.feedPath);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Alpha \/ Beta @ Big Hall/);

  // export.csv needs the session cookie
  res = await call("/api/concerts/export.csv", { cookie });
  assert.match(await res.text(), /Big Hall/);

  // search proxy: upstream fetch stubbed, key must come from env, never the client
  const realFetch = globalThis.fetch;
  let seenUrl = "";
  globalThis.fetch = async url => {
    seenUrl = String(url);
    return {
      ok: true, status: 200,
      json: async () => ({ _embedded: { events: [{
        id: "tm9", name: "Search Band", url: "https://www.ticketmaster.com/s/event/tm9",
        dates: { start: { localDate: future, localTime: "19:00:00" }, status: { code: "onsale" } },
        _embedded: { venues: [{ name: "V", city: { name: "Seattle" } }], attractions: [{ name: "Search Band" }] },
      }] } }),
    };
  };
  try {
    res = await call("/api/search/ticketmaster?q=Search%20Band", { cookie });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.results[0].bands[0], "Search Band");
    assert.match(seenUrl, /apikey=test-tm-key/);
    assert.match(seenUrl, /keyword=Search\+Band/);
  } finally { globalThis.fetch = realFetch; }

  // update + delete
  res = await call(`/api/concerts/${created.id}`, { method: "PUT", cookie, body: { ...concert, title: "Spring Tour" } });
  assert.equal((await res.json()).concert.title, "Spring Tour");
  res = await call(`/api/concerts/${created.id}`, { method: "DELETE", cookie });
  assert.equal(res.status, 200);
  res = await call("/api/concerts", { cookie });
  assert.equal((await res.json()).total, 1); // only the imported past show remains

  // public profile off by default
  res = await call("/api/public/alice");
  assert.equal(res.status, 404);

  // logout kills the session
  res = await call("/api/auth/logout", { method: "POST", cookie });
  assert.equal(res.status, 200);
  res = await call("/api/auth/me", { cookie });
  assert.equal(res.status, 401);
});
