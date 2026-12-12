import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  dedupeKey, normalizeCandidate, mapTicketmasterEvent, mapSongkickEvent, mapSetlistFmEvent,
  buildICS, concertsToCsv, hashPassword, verifyPassword, generateEmailCode,
} from "../src/index.js";

// ---------- in-memory fake D1 (dispatches on the SQL the worker sends) ----------
class FakeDB {
  constructor() {
    this.users = []; this.sessions = []; this.resets = []; this.rates = new Map(); this.concerts = []; this.emailCodes = [];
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
    if (s.includes("from concerts where user_id") && s.includes("dedupe_key")) return this.concerts.filter(c => c.user_id === a[0] && c.dedupe_key === a[1]);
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
