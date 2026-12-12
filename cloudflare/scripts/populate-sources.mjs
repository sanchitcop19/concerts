#!/usr/bin/env node
// Populate `external_events` in D1 from FREE sources only — no paid APIs, no
// approval-gated partners:
//   1. The deployed API's own Discover pool (Ticketmaster + SeatGeek +
//      PredictHQ + Songkick when keys are set), snapshotted per metro.
//   2. Fever city pages (feverup.com/en/<city>) — events embedded in the
//      Angular server-state JSON in the HTML.
//   3. Eventbrite city pages — schema.org JSON-LD event lists.
//   4. AXS + Bandsintown city pages — attempted; both bot-wall plain fetches
//      (Cloudflare/Akamai challenges), so they report "blocked" and skip.
// Rows upsert by (source, external_id) and prune expired ones first, so the
// weekly GitHub Actions cadence (see .github/workflows/populate-events.yml)
// keeps the table fresh inside free tiers. Storage guard: --max-rows caps
// total writes per run (default 20000; D1 free storage is 5 GB).
//
// Usage (from cloudflare/, needs wrangler login):
//   node scripts/populate-sources.mjs [--metros=12] [--max-rows=20000] [--sources=api,fever,eventbrite,axs,bandsintownweb] [Metro ...]
//   STUBS_EMAIL=... STUBS_PASSWORD=... node scripts/populate-sources.mjs   (else a seed account is created)

import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const args = process.argv.slice(2);
const opt = name => { const a = args.find(x => x.startsWith(`--${name}=`)); return a ? a.split("=")[1] : null; };
const maxRows = Number(opt("max-rows")) || 20000;
const concurrency = Math.max(1, Number(opt("concurrency")) || 3);
const maxMetros = Number(opt("metros")) || Infinity;
const sources = new Set((opt("sources") || "api,fever,eventbrite,axs,bandsintownweb").split(",").map(s => s.trim()).filter(Boolean));
const metroFilter = args.filter(a => !a.startsWith("--") && !/^(https?:)?\/\//.test(a)).map(norm);
const base = (process.env.STUBS_API_BASE || "https://stubs-api.sanchitcop19.workers.dev").replace(/\/$/, "");
const cloudflareDir = fileURLToPath(new URL("..", import.meta.url));

// ---------- tiny CSV reader for owner-city ordering ----------
function parseCsv(text) {
  const rows = []; let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch; }
    else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(field); field = ""; if (row.some(c => c !== "")) rows.push(row); row = []; }
    else field += ch;
  }
  row.push(field);
  if (row.some(c => c !== "")) rows.push(row);
  return rows;
}
const ownerCities = new Map();
try {
  const rows = parseCsv(readFileSync(new URL("../../../data/concerts.csv", import.meta.url), "utf8").replace(/^﻿/, ""));
  const locIdx = rows[0].map(h => h.trim()).findIndex(h => /location/i.test(h));
  for (const r of rows.slice(1)) {
    const city = (r[locIdx] || "").split(",")[0].trim();
    if (city) ownerCities.set(norm(city), (ownerCities.get(norm(city)) || 0) + 1);
  }
} catch (e) { /* ordering only */ }

// ---------- metro slug/timezone maps ----------
const TZ = {
  "new york": "America/New_York", "seattle": "America/Los_Angeles", "chicago": "America/Chicago",
  "los angeles": "America/Los_Angeles", "houston": "America/Chicago", "phoenix": "America/Phoenix",
  "philadelphia": "America/New_York", "san antonio": "America/Chicago", "san diego": "America/Los_Angeles",
  "dallas": "America/Chicago", "san jose": "America/Los_Angeles", "austin": "America/Chicago",
  "denver": "America/Denver", "boston": "America/New_York", "san francisco": "America/Los_Angeles",
  "washington dc": "America/New_York", "nashville": "America/Chicago", "las vegas": "America/Los_Angeles",
  "portland": "America/Los_Angeles", "atlanta": "America/New_York", "miami": "America/New_York",
  "minneapolis": "America/Chicago", "detroit": "America/Detroit", "charlotte": "America/New_York",
  "raleigh": "America/New_York", "columbus": "America/New_York", "cleveland": "America/New_York",
  "pittsburgh": "America/New_York", "st. louis": "America/Chicago", "kansas city": "America/Chicago",
  "cincinnati": "America/New_York", "sacramento": "America/Los_Angeles", "orlando": "America/New_York",
  "tampa": "America/New_York", "salt lake city": "America/Denver", "richmond": "America/New_York",
  "milwaukee": "America/Chicago", "baltimore": "America/New_York", "new orleans": "America/Chicago",
  "memphis": "America/Chicago",
};
const EB_SLUGS = {
  "new york": "ny--new-york", "seattle": "wa--seattle", "chicago": "il--chicago", "los angeles": "ca--los-angeles",
  "houston": "tx--houston", "phoenix": "az--phoenix", "philadelphia": "pa--philadelphia", "san antonio": "tx--san-antonio",
  "san diego": "ca--san-diego", "dallas": "tx--dallas", "san jose": "ca--san-jose", "austin": "tx--austin",
  "denver": "co--denver", "boston": "ma--boston", "san francisco": "ca--san-francisco", "washington dc": "dc--washington",
  "nashville": "tn--nashville", "las vegas": "nv--las-vegas", "portland": "or--portland", "atlanta": "ga--atlanta",
  "miami": "fl--miami", "minneapolis": "mn--minneapolis", "detroit": "mi--detroit", "charlotte": "nc--charlotte",
  "raleigh": "nc--raleigh", "columbus": "oh--columbus", "cleveland": "oh--cleveland", "pittsburgh": "pa--pittsburgh",
  "st. louis": "mo--st-louis", "kansas city": "mo--kansas-city", "cincinnati": "oh--cincinnati", "sacramento": "ca--sacramento",
  "orlando": "fl--orlando", "tampa": "fl--tampa", "salt lake city": "ut--salt-lake-city", "richmond": "va--richmond",
  "milwaukee": "wi--milwaukee", "baltimore": "md--baltimore", "new orleans": "la--new-orleans", "memphis": "tn--memphis",
};
const slugify = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------- candidate normalization ----------
const sha1 = s => createHash("sha256").update(s).digest("hex").slice(0, 24);
function finishCandidate(c) {
  if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.date || "")) return null;
  if (!c.bands?.length && !c.title) return null;
  if (!c.externalId) c.externalId = sha1(`${c.date}|${norm(c.venue)}|${(c.bands || []).map(norm).sort().join("+")}|${c.title || ""}`);
  c.place = c.place || [c.city, c.state || c.country].filter(Boolean).join(", ");
  c.status = c.date > new Date().toISOString().slice(0, 10) ? "upcoming" : "past";
  return c;
}
function collectLdEvents(html) {
  const out = [];
  const visit = o => {
    if (Array.isArray(o)) { o.forEach(visit); return; }
    if (o && typeof o === "object") {
      const t = o["@type"];
      if (t === "Event" || (Array.isArray(t) && t.includes("Event"))) out.push(o);
      if (o["@graph"]) visit(o["@graph"]);
      if (o.itemListElement) visit(o.itemListElement);
      if (o.item) visit(o.item);
      if (o.subEvent) visit(o.subEvent);
      for (const v of Object.values(o)) if (v && typeof v === "object" && (Array.isArray(v) || v["@type"] || v["@graph"] || v.itemListElement)) visit(v);
    }
  };
  for (const m of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(m[1])); } catch (e) { /* skip bad blocks */ }
  }
  return out;
}
function candidateFromLd(ev, source, metroLabel) {
  const name = ev.name || "";
  const start = String(ev.startDate || ev.startdate || "");
  const date = start.slice(0, 10);
  const loc = ev.location || {};
  const venue = typeof loc === "string" ? loc.split(",")[0].trim() : (loc.name || "");
  const addr = (loc && typeof loc === "object" && loc.address) || {};
  const perfRaw = ev.performer ? [].concat(ev.performer) : [];
  const bands = perfRaw.map(p => (typeof p === "string" ? p : p.name)).filter(Boolean);
  return finishCandidate({
    source, externalId: String(ev["@id"] || ev.url || ""), date,
    startTime: /T/.test(start) ? start.slice(11, 16) : "",
    bands, title: bands.includes(name) ? "" : name,
    venue, city: addr.addressLocality || metroLabel, state: addr.addressRegion || "",
    country: addr.addressCountry || "", url: ev.url || (ev.offers?.url || ""),
  });
}
function feverCandidates(html, metroLabel) {
  const m = html.match(/<script[^>]*id="serverapp-state"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return [];
  let data;
  try { data = JSON.parse(m[1]); } catch (e) { return []; }
  const tz = TZ[metroLabel.toLowerCase()] || "UTC";
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const out = [], seen = new Set();
  const visit = o => {
    if (Array.isArray(o)) { o.forEach(visit); return; }
    if (o && typeof o === "object") {
      if (o.first_active_session_date && o.name && o.location) {
        const key = String(o.plan_id || o.plan_group_id || `${o.name}|${o.first_active_session_date}`);
        if (!seen.has(key)) {
          seen.add(key);
          const d = new Date(o.first_active_session_date);
          if (!isNaN(d)) {
            const parts = Object.fromEntries(fmt.formatToParts(d).map(p => [p.type, p.value]));
            out.push(finishCandidate({
              source: "fever", externalId: key,
              date: `${parts.year}-${parts.month}-${parts.day}`, startTime: `${parts.hour}:${parts.minute}`,
              bands: [], title: o.name, venue: o.location.name || "",
              city: o.location.city_name || metroLabel, state: "", country: "",
              url: o.plan_id ? `https://feverup.com/m/${o.plan_id}` : "",
            }));
          }
        }
      }
      for (const v of Object.values(o)) if (v && typeof v === "object") visit(v);
    }
  };
  visit(data);
  return out.filter(Boolean);
}

// ---------- D1 write (per-metro flush so progress survives a kill) ----------
const escSql = s => String(s ?? "").replaceAll("'", "''");
function flushSql(statements) {
  if (!statements.length) return true;
  const p = join(tmpdir(), `stubs-populate-${Date.now()}.sql`);
  writeFileSync(p, statements.join("\n"));
  const res = spawnSync("wrangler", ["d1", "execute", "stubs", "--remote", "--file", p], { cwd: cloudflareDir, stdio: "inherit" });
  unlinkSync(p);
  return res.status === 0;
}
function upsertStmt(metroKey, c) {
  const payload = JSON.stringify(c);
  return `INSERT INTO external_events (source,external_id,metro_key,date,payload,fetched_at) VALUES ('${escSql(c.source)}','${escSql(c.externalId)}','${escSql(metroKey)}','${escSql(c.date)}','${escSql(payload)}',${Date.now()}) ON CONFLICT(source,external_id) DO UPDATE SET metro_key = excluded.metro_key, date = excluded.date, payload = excluded.payload, fetched_at = excluded.fetched_at;`;
}

// ---------- session ----------
async function loginOrSignup(email, password) {
  for (const ep of ["/api/auth/login", "/api/auth/login-or-signup"]) {
    const r = await fetch(`${base}${ep}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    }).catch(() => null);
    if (r?.ok) return (r.headers.getSetCookie?.()[0] || "").split(";")[0] || null;
  }
  return null;
}
let email = process.env.STUBS_EMAIL, password = process.env.STUBS_PASSWORD;
if (!email || !password) {
  email = `seed-${Date.now()}@stubs.local`;
  password = randomBytes(18).toString("base64url") + "Aa1!";
  const credsPath = join(tmpdir(), "stubs-seed-account.json");
  writeFileSync(credsPath, JSON.stringify({ email, password }, null, 2), { mode: 0o600 });
  console.log(`Seed account ${email} (credentials in ${credsPath})`);
}
const cookie = await loginOrSignup(email, password);
console.log(cookie ? "Logged in." : "WARNING: no session — API source will fail, web sources still run.");

// Prune expired rows first (storage guard) + count what we start with.
spawnSync("wrangler", ["d1", "execute", "stubs", "--remote", "--yes", "--command", "DELETE FROM external_events WHERE date < date('now','-7 days');"], { cwd: cloudflareDir, stdio: "ignore" });

const venuesByMetro = JSON.parse(readFileSync(new URL("../venues.json", import.meta.url), "utf8"));
const metros = Object.entries(venuesByMetro)
  .filter(([name]) => !metroFilter.length || metroFilter.includes(norm(name)))
  .sort((a, b) => ((ownerCities.get(norm(b[0])) || 0) - (ownerCities.get(norm(a[0])) || 0)) || b[1].length - a[1].length)
  .slice(0, maxMetros);
const today = new Date().toISOString().slice(0, 10);
const to180 = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
let written = 0;
const sourceCounts = {};

async function fetchText(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html,*/*" } }).catch(() => null);
  if (!r) return { status: 0, text: "" };
  return { status: r.status, text: await r.text().catch(() => "") };
}

let metroIdx = 0;
let flushChain = Promise.resolve();
const enqueueFlush = stmts => {
  const run = flushChain.then(() => flushSql(stmts));
  flushChain = run.catch(() => {});
  return run;
};
async function processMetro([metro, checklist]) {
  if (written >= maxRows) { console.log(`Row cap ${maxRows} reached — skipping ${metro}.`); return; }
  const metroKey = norm(metro);
  const candidates = [];
  const seenVenueNorms = new Set();

  // 1) Live API pool snapshot (Ticketmaster + SeatGeek + PredictHQ + Songkick merged server-side)
  if (sources.has("api") && cookie) {
    try {
      let offset = 0, total = Infinity;
      while (offset < total && written + candidates.length < maxRows) {
        const p = new URLSearchParams({ city: metro, segment: "all", from: today, to: to180, limit: "100", offset: String(offset) });
        const r = await fetch(`${base}/api/discover?${p}`, { headers: { Cookie: cookie } }).catch(() => null);
        if (!r?.ok) break;
        const j = await r.json().catch(() => ({}));
        total = j.total;
        for (const s of j.shows || []) {
          const { decision, genre, segment, priceMin, priceMax, currency, ticketStatus, score, reasons, matchedSeeds, ...cand } = s;
          const finished = finishCandidate({ ...cand, source: s.source || "ticketmaster" });
          if (finished) candidates.push(finished);
        }
        offset += (j.shows || []).length;
        if (!(j.shows || []).length) break;
      }
    } catch (e) { console.log(`${metro}: api source failed (${e.message})`); }
  }

  // 2) Fever city page (server-state JSON)
  if (sources.has("fever")) {
    const { status, text } = await fetchText(`https://feverup.com/en/${slugify(metro)}`);
    if (status === 200 && text) candidates.push(...feverCandidates(text, metro));
    else console.log(`${metro}: fever HTTP ${status} — skipped`);
  }

  // 3) Eventbrite city page (JSON-LD)
  if (sources.has("eventbrite") && EB_SLUGS[metro.toLowerCase()]) {
    const { status, text } = await fetchText(`https://www.eventbrite.com/d/${EB_SLUGS[metro.toLowerCase()]}/events/`);
    if (status === 200 && text) for (const ev of collectLdEvents(text)) {
      const c = candidateFromLd(ev, "eventbrite", metro);
      if (c) candidates.push(c);
    } else console.log(`${metro}: eventbrite HTTP ${status} — skipped`);
  }

  // 4) AXS city page (bot-walled for plain fetches — attempted, usually blocked)
  if (sources.has("axs")) {
    const { status, text } = await fetchText(`https://www.axs.com/city/${slugify(metro)}`);
    if (status === 200 && text && !text.includes("Just a moment")) {
      for (const ev of collectLdEvents(text)) { const c = candidateFromLd(ev, "axs", metro); if (c) candidates.push(c); }
    } else console.log(`${metro}: axs HTTP ${status} — blocked/skipped`);
  }

  // 5) Bandsintown web city page (usually bot-walled for plain fetches)
  if (sources.has("bandsintownweb")) {
    const eb = EB_SLUGS[metro.toLowerCase()];
    const btSlug = eb ? `${eb.split("--")[1]}-${eb.split("--")[0]}` : slugify(metro);
    const { status, text } = await fetchText(`https://www.bandsintown.com/c/${btSlug}/events`);
    if (status === 200 && text) for (const ev of collectLdEvents(text)) {
      const c = candidateFromLd(ev, "bandsintownweb", metro);
      if (c) candidates.push(c);
    } else console.log(`${metro}: bandsintown-web HTTP ${status} — blocked/skipped`);
  }

  // Dedupe + write this metro's rows now (progress survives interruption).
  const stmts = [], dedupe = new Set();
  for (const c of candidates) {
    if (written + stmts.length >= maxRows) break;
    const k = `${c.source}:${c.externalId}`;
    if (dedupe.has(k)) continue;
    dedupe.add(k);
    stmts.push(upsertStmt(metroKey, c));
    sourceCounts[c.source] = (sourceCounts[c.source] || 0) + 1;
    if (c.venue) seenVenueNorms.add(norm(c.venue));
  }
  const okFlush = await enqueueFlush(stmts);
  written += okFlush ? stmts.length : 0;
  const covered = checklist.filter(name => {
    const n = norm(name);
    return [...seenVenueNorms].some(v => v === n || v.includes(n) || n.includes(v));
  });
  console.log(`${metro}: candidates=${candidates.length} written=${okFlush ? stmts.length : 0} venues=${seenVenueNorms.size} checklist ${covered.length}/${checklist.length}`);
  await sleep(300);
}
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (metroIdx < metros.length) {
    const entry = metros[metroIdx++];
    await processMetro(entry);
  }
}));
console.log(`\nSUMMARY rowsWritten=${written} bySource=${JSON.stringify(sourceCounts)} (all sources free; no paid APIs used)`);
