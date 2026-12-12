#!/usr/bin/env node
// One-time (re-runnable) population pass over the deployed API, using only
// free-tier quotas: roughly 40 metros x a few API pages each, well under
// Ticketmaster's 5,000 calls/day. Warms the shared Discover cache for every
// metro in ../venues.json (180-day window), then spot-checks the repo owner's
// most-seen artists from ../../data/concerts.csv via unified search.
//
// Usage:
//   node scripts/populate-events.mjs [baseUrl]
//   STUBS_EMAIL=you@example.com STUBS_PASSWORD=... node scripts/populate-events.mjs
//
// Without env credentials it creates a seed account (credentials saved to a
// 0600 file in the OS temp dir; path printed, password never printed).

import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = (process.argv[2] || process.env.STUBS_API_BASE || "https://stubs-api.sanchitcop19.workers.dev").replace(/\/$/, "");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// ---------- tiny CSV parser (quoted fields, CRLF) ----------
function parseCsv(text) {
  const rows = []; let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(c => c !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(c => c !== "")) rows.push(row);
  return rows;
}

let ownerCities = new Map(), ownerArtists = [];
try {
  const csvText = readFileSync(new URL("../../../data/concerts.csv", import.meta.url), "utf8").replace(/^﻿/, "");
  const rows = parseCsv(csvText);
  const head = rows[0].map(h => h.trim());
  const locIdx = head.findIndex(h => /location/i.test(h));
  const bandsIdx = head.findIndex(h => /bands seen/i.test(h));
  const artistCounts = new Map();
  for (const r of rows.slice(1)) {
    const city = (r[locIdx] || "").split(",")[0].trim();
    if (city) ownerCities.set(norm(city), (ownerCities.get(norm(city)) || 0) + 1);
    for (const b of (r[bandsIdx] || "").split(/\s+\/\s+/).map(s => s.trim()).filter(Boolean)) {
      artistCounts.set(b, (artistCounts.get(b) || 0) + 1);
    }
  }
  ownerArtists = [...artistCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([name, count]) => ({ name, count }));
} catch (e) {
  console.log(`(no owner concerts.csv found — using checklist order only: ${e.message})`);
}

// ---------- session ----------
async function loginOrSignup(email, password) {
  for (const ep of ["/api/auth/login", "/api/auth/login-or-signup"]) {
    const r = await fetch(`${base}${ep}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (r.ok) {
      const cookie = (r.headers.getSetCookie?.()[0] || "").split(";")[0];
      if (cookie) return cookie;
    }
  }
  return null;
}
let email = process.env.STUBS_EMAIL, password = process.env.STUBS_PASSWORD;
if (!email || !password) {
  email = `seed-${Date.now()}@stubs.local`;
  password = randomBytes(18).toString("base64url") + "Aa1!";
  const credsPath = join(tmpdir(), "stubs-seed-account.json");
  writeFileSync(credsPath, JSON.stringify({ email, password }, null, 2), { mode: 0o600 });
  console.log(`Seed account ${email} (credentials saved to ${credsPath})`);
}
const cookie = await loginOrSignup(email, password);
if (!cookie) { console.error("Could not log in / sign up seed account."); process.exit(2); }

// ---------- metro sweep ----------
const venuesByMetro = JSON.parse(readFileSync(new URL("../venues.json", import.meta.url), "utf8"));
const metros = Object.entries(venuesByMetro).sort((a, b) => {
  const byOwner = (ownerCities.get(norm(b[0])) || 0) - (ownerCities.get(norm(a[0])) || 0);
  return byOwner || b[1].length - a[1].length;
});
const today = new Date().toISOString().slice(0, 10);
const to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
let grandShows = 0, grandVenues = new Set(), coveredCount = 0, checklistCount = 0;

for (const [metro, checklist] of metros) {
  const seen = new Map();
  let offset = 0, total = Infinity, ok = true;
  while (offset < total) {
    const p = new URLSearchParams({ city: metro, segment: "all", from: today, to, limit: "100", offset: String(offset) });
    const r = await fetch(`${base}/api/discover?${p}`, { headers: { Cookie: cookie } }).catch(() => null);
    if (!r?.ok) { console.log(`${metro}: HTTP ${r?.status || "network"} — stopping metro`); ok = false; break; }
    const j = await r.json();
    total = j.total;
    for (const s of j.shows || []) if (s.venue) seen.set(norm(s.venue), s.venue);
    offset += (j.shows || []).length;
    if (!(j.shows || []).length) break;
  }
  const covers = name => { const n = norm(name); return [...seen.keys()].some(v => v === n || v.includes(n) || n.includes(v)); };
  const covered = checklist.filter(covers);
  coveredCount += covered.length; checklistCount += checklist.length;
  grandShows += offset;
  for (const k of seen.keys()) grandVenues.add(`${metro}:${k}`);
  console.log(`${metro.padEnd(18)} shows=${String(offset).padStart(4)} venues=${String(seen.size).padStart(3)} checklist ${covered.length}/${checklist.length}${ok ? "" : " (incomplete)"}`);
  await sleep(400);
}

// ---------- favourite-artist spot-checks ----------
const artistResults = [];
for (const a of ownerArtists) {
  const p = new URLSearchParams({ q: a.name, from: today, to, size: "5" });
  const r = await fetch(`${base}/api/search/all?${p}`, { headers: { Cookie: cookie } }).catch(() => null);
  const n = r?.ok ? ((await r.json().catch(() => ({}))).results || []).length : -1;
  artistResults.push({ name: a.name, seen: a.count, upcomingFound: n });
  console.log(`artist ${a.name} (seen ${a.count}x): ${n < 0 ? "search failed" : n ? `${n} upcoming found` : "none upcoming"}`);
  await sleep(400);
}

console.log(`\nSUMMARY metros=${metros.length} showsFetched=${grandShows} distinctVenueEntries=${grandVenues.size} checklistCovered=${coveredCount}/${checklistCount}`);
console.log(`SUMMARY artists checked=${artistResults.length} withUpcoming=${artistResults.filter(a => a.upcomingFound > 0).length}`);
