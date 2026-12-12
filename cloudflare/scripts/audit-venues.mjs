#!/usr/bin/env node
// Venue-coverage audit for the Stubs API.
//
// For every metro in ../venues.json (an independent checklist of major venues),
// pages through GET /api/discover?city=<metro>&segment=all for the next 180 days
// and reports which checklist venues actually appear in the feed. A venue listed
// as "not seen" usually just has no Ticketmaster/Songkick-listed show in the
// window — the point of the audit is to catch venues that *do* have shows but
// never surface (pagination gaps, city-name mismatches, classification filters).
//
// Usage (needs a test account on the deployed API and the server's API keys set):
//   STUBS_EMAIL=you@example.com STUBS_PASSWORD=... node scripts/audit-venues.mjs [baseUrl] [Metro ...]
//   STUBS_API_BASE=https://stubs-api...workers.dev node scripts/audit-venues.mjs
//
// Note: each metro costs up to ~10 Ticketmaster calls per run; run sparingly
// (the API caches each metro's pool for 1 hour per user).

import { readFileSync } from "node:fs";

const base = (process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : process.env.STUBS_API_BASE || "https://stubs-api.sanchitcop19.workers.dev").replace(/\/$/, "");
const email = process.env.STUBS_EMAIL, password = process.env.STUBS_PASSWORD;
if (!email || !password) {
  console.error("Set STUBS_EMAIL and STUBS_PASSWORD (a test account on the API).");
  process.exit(2);
}
const wanted = process.argv.slice(3).filter(a => !a.startsWith("-"));
const venuesByMetro = JSON.parse(readFileSync(new URL("../venues.json", import.meta.url), "utf8"));
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

const login = await fetch(`${base}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (!login.ok) { console.error(`Login failed (HTTP ${login.status}).`); process.exit(2); }
const cookie = (login.headers.getSetCookie?.()[0] || "").split(";")[0];
if (!cookie) { console.error("No session cookie returned."); process.exit(2); }

const today = new Date().toISOString().slice(0, 10);
const to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
let problems = 0;

for (const [metro, checklist] of Object.entries(venuesByMetro)) {
  if (wanted.length && !wanted.some(w => norm(w) === norm(metro))) continue;
  const seen = new Map(); // norm venue -> display name
  let offset = 0, total = Infinity;
  while (offset < total) {
    const p = new URLSearchParams({ city: metro, segment: "all", from: today, to, limit: "100", offset: String(offset) });
    const r = await fetch(`${base}/api/discover?${p}`, { headers: { Cookie: cookie } });
    if (!r.ok) { console.log(`${metro}: HTTP ${r.status} — ${(await r.json().catch(() => ({}))).error || ""}`); problems++; break; }
    const j = await r.json();
    total = j.total;
    for (const s of j.shows || []) if (s.venue) seen.set(norm(s.venue), s.venue);
    offset += (j.shows || []).length;
    if (!(j.shows || []).length) break;
  }
  const covers = name => {
    const n = norm(name);
    return [...seen.keys()].some(v => v === n || v.includes(n) || n.includes(v));
  };
  const missing = checklist.filter(v => !covers(v));
  console.log(`${metro}: ${checklist.length - missing.length}/${checklist.length} checklist venues seen (${seen.size} venues in feed)`);
  if (missing.length) { problems++; console.log(`  not seen in window: ${missing.join(", ")}`); }
}
process.exit(problems ? 1 : 0);
