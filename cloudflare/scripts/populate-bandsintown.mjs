#!/usr/bin/env node
// Populate `external_events` in D1 from Bandsintown city listings, fetched
// via the Apify Bandsintown actor's HTTP API (instant token from apify.com,
// pay-per-result ~$10/1,000 rows; free Apify credits cover a few hundred).
// Rows merge into Discover deduped against Ticketmaster/SeatGeek/PredictHQ.
//
// Usage (from the cloudflare/ folder, needs wrangler login):
//   APIFY_TOKEN=... node scripts/populate-bandsintown.mjs [--metros=8] [--max-per-metro=150] [Metro ...]
// Metros run in owner-history order first (../../data/concerts.csv when present),
// so a small free-credit budget lands where it matters most.

import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const token = process.env.APIFY_TOKEN || process.env.APOIFY_TOKEN;
if (!token) { console.error("Set APIFY_TOKEN (apify.com → Settings → API tokens)."); process.exit(2); }

const args = process.argv.slice(2);
const opt = name => { const a = args.find(x => x.startsWith(`--${name}=`)); return a ? Number(a.split("=")[1]) : null; };
const maxPerMetro = opt("max-per-metro") || 150;
const maxMetros = opt("metros") || Infinity;
const metroFilter = args.filter(a => !a.startsWith("--")).map(s => s.toLowerCase().replace(/[^a-z0-9]+/g, ""));
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Owner's usual cities first (same tiny CSV reader as populate-events.mjs).
function ownerCityCounts() {
  try {
    const text = readFileSync(new URL("../../../data/concerts.csv", import.meta.url), "utf8").replace(/^﻿/, "");
    const rows = []; let row = [], field = "", inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch; }
      else if (ch === '"') inQ = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(field); field = ""; if (row.some(c => c !== "")) rows.push(row); row = []; }
      else field += ch;
    }
    const head = rows[0].map(h => h.trim());
    const locIdx = head.findIndex(h => /location/i.test(h));
    const counts = new Map();
    for (const r of rows.slice(1)) {
      const city = (r[locIdx] || "").split(",")[0].trim();
      if (city) counts.set(norm(city), (counts.get(norm(city)) || 0) + 1);
    }
    return counts;
  } catch (e) { return new Map(); }
}

const venuesByMetro = JSON.parse(readFileSync(new URL("../venues.json", import.meta.url), "utf8"));
const ownerCounts = ownerCityCounts();
let metros = Object.entries(venuesByMetro)
  .filter(([name]) => !metroFilter.length || metroFilter.includes(norm(name)))
  .sort((a, b) => ((ownerCounts.get(norm(b[0])) || 0) - (ownerCounts.get(norm(a[0])) || 0)) || b[1].length - a[1].length)
  .slice(0, maxMetros);

const today = new Date().toISOString().slice(0, 10);
const to = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
const escSql = s => String(s ?? "").replaceAll("'", "''");
const statements = [];
let totalRows = 0;

for (const [metro] of metros) {
  const url = `https://aitorsm--bandsintown-events.apify.actor/events?${new URLSearchParams({
    city: `${metro}, US`, dateFrom: today, dateTo: to, maxItems: String(maxPerMetro),
  })}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
  if (!r?.ok) { console.log(`${metro}: HTTP ${r?.status || "network"} — skipped`); continue; }
  const j = await r.json().catch(() => ({}));
  const rows = (j.results || []).filter(x => !x.recordType || x.recordType === "event");
  let added = 0;
  for (const row of rows) {
    const date = String(row.startsAt || "").slice(0, 10);
    const artist = row.artistName || "";
    if (!date || (!artist && !row.title)) continue;
    const lineup = Array.isArray(row.lineup) ? row.lineup.map(x => (typeof x === "string" ? x : x.name)).filter(Boolean) : [];
    const bands = lineup.length ? lineup : (artist ? [artist] : []);
    const [cityPart = "", statePart = ""] = String(row.venueLocation || "").split(",").map(s => s.trim());
    const candidate = {
      source: "bandsintown", externalId: String(row.eventId || `${artist}|${date}|${row.venueName || ""}`),
      date, bands, title: row.title && row.title !== artist ? row.title : "",
      venue: row.venueName || "", city: cityPart, state: statePart, country: "United States",
      place: [cityPart, statePart].filter(Boolean).join(", "),
      url: row.eventUrl || row.ticketUrl || "", startTime: String(row.startsAt || "").slice(11, 16),
      doorsTime: "", status: "upcoming", image: row.imageUrl || "",
    };
    statements.push(`INSERT INTO external_events (source,external_id,metro_key,date,payload,fetched_at) VALUES ('bandsintown','${escSql(candidate.externalId)}','${escSql(norm(metro))}','${escSql(date)}','${escSql(JSON.stringify(candidate))}',${Date.now()}) ON CONFLICT(source,external_id) DO UPDATE SET metro_key = excluded.metro_key, date = excluded.date, payload = excluded.payload, fetched_at = excluded.fetched_at;`);
    added++;
  }
  totalRows += rows.length;
  console.log(`${metro}: ${rows.length} events (${added} usable)`);
  await sleep(300);
}

if (!statements.length) { console.log("No rows to write."); process.exit(0); }
const sqlPath = join(tmpdir(), `stubs-bandsintown-${Date.now()}.sql`);
writeFileSync(sqlPath, statements.join("\n"));
const cloudflareDir = fileURLToPath(new URL("..", import.meta.url));
const res = spawnSync("wrangler", ["d1", "execute", "stubs", "--remote", "--file", sqlPath], { cwd: cloudflareDir, stdio: "inherit" });
unlinkSync(sqlPath);
console.log(`\nWrote ${statements.length} rows to D1 (results fetched: ${totalRows}, est. cost at $10/1000: $${(totalRows * 0.01).toFixed(2)})`);
process.exit(res.status || 0);
