# Stubs for everyone (Cloudflare edition)

The multi-user version of the site, running entirely on Cloudflare — no Supabase:

- **`../webapp/`** — the website people open (sign up, their concerts, add/import, calendar feed). Deploy it with **Cloudflare Pages**.
- **`src/index.js`** — the API (a **Worker**). Accounts, sessions, concerts in **D1** (Cloudflare's database), and live Ticketmaster/Songkick/setlist.fm search with the API keys kept server-side.
- **`schema.sql`** — the database tables (users, sessions, concerts, password resets, rate limits).

The personal site at the repo root (`index.html` on GitHub Pages, with `data/concerts.csv`) is unchanged and stays yours alone. This folder is the public product.

Concerts are **private by default**. A user can optionally turn on a public page (`/api/public/<slug>`). Passwords are hashed (PBKDF2), session tokens are stored hashed, and each user gets a secret calendar-feed link they can rotate.

## Set it up (about 15 minutes, once)

You need a free Cloudflare account and [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-configuration/):

```sh
npm install -g wrangler   # or use npx wrangler everywhere below
wrangler login
cd cloudflare              # this folder
```

1. **Create the database and load the tables**
   ```sh
   wrangler d1 create stubs
   # paste the database_id it prints into wrangler.toml (replacing REPLACE_WITH_YOUR_D1_DATABASE_ID)
   wrangler d1 execute stubs --remote --file=schema.sql
   ```

2. **Add the API keys (server-side secrets, never in the app)**
   Get free keys: [Ticketmaster](https://developer.ticketmaster.com/), [SeatGeek](https://seatgeek.github.io/) (create a SeatGeek account, request a `client_id` on the developers page — instant, no redirect URI needed), [PredictHQ](https://www.predicthq.com) (free account → API Tools → API Tokens → Create Token; note free-tier location/date subscription limits), [Songkick](https://www.songkick.com/developer) (by application — optional; SeatGeek covers most of the same indie inventory), [setlist.fm](https://www.setlist.fm/settings/api). Then:
   ```sh
   wrangler secret put TICKETMASTER_API_KEY
   wrangler secret put SEATGEEK_CLIENT_ID    # second inventory source (merged into Discover)
   wrangler secret put PREDICTHQ_API_KEY     # third inventory source (merged into Discover)
   wrangler secret put SONGKICK_API_KEY      # optional, only if approved
   wrangler secret put SETLISTFM_API_KEY
   ```
   Optional extra inventory: any public venue/promoter iCal feed can be merged into Discover by setting the `VENUE_FEEDS_JSON` variable (Worker settings → Variables, or `[vars]` in `wrangler.toml`) to a JSON array like `[{"url":"https://venue.example.com/calendar.ics","venue":"Neptune Theatre","city":"Seattle"}]` — no code change needed; feeds are fetched per Discover call (results cached 1h) and deduped.
   Optional password-reset email (free [Resend](https://resend.com) account, domain verified): `wrangler secret put RESEND_API_KEY` and `wrangler secret put MAIL_FROM`. Without these, reset requests still return success but no email is sent. The same Resend setup powers passwordless email-code sign-in. **Or skip Resend entirely:** once a custom domain is on Cloudflare DNS, enable **Email Service** for it in the dashboard, uncomment the `send_email` binding in `wrangler.toml`, set `MAIL_FROM` (e.g. `Stubs <noreply@yourdomain.com>`), and redeploy — the Worker automatically prefers Cloudflare Email Service when the binding is present.
   Optional calendar linking (users paste a secret iCal link; we store it encrypted): generate a key with `openssl rand -base64 32` and `wrangler secret put FEED_ENCRYPTION_KEY`, pasting the generated value when prompted.
   Optional one-click Google sign-in: in [Google Cloud Console](https://console.cloud.google.com/apis/credentials) create an OAuth 2.0 Web client with authorized redirect URI `https://stubs-api.sanchitcop19.workers.dev/api/auth/google/callback` (your deployed Worker URL + that path), then `wrangler secret put GOOGLE_CLIENT_ID` and `wrangler secret put GOOGLE_CLIENT_SECRET`. `APP_BASE_URL` in `wrangler.toml` is already set to the Pages site for the post-login redirect.
   Optional “Connect Spotify” (per-user OAuth; top artists seed recommendations): create an app at [developer.spotify.com](https://developer.spotify.com/dashboard) with redirect URI `https://stubs-api.sanchitcop19.workers.dev/api/spotify/callback`, then `wrangler secret put SPOTIFY_CLIENT_ID` and `wrangler secret put SPOTIFY_CLIENT_SECRET`. Each user's Spotify tokens are stored encrypted (same `FEED_ENCRYPTION_KEY`).

3. **Deploy the API**
   ```sh
   wrangler deploy
   ```
   Note the `*.workers.dev` URL it prints.

4. **Deploy the website**
   Cloudflare dashboard → **Workers & Pages → Create → Pages → Upload assets**, upload the `webapp/` folder. Then either:
   - **Simplest (separate domains):** in `webapp/config.js` set `window.STUBS_API_BASE` to your Worker URL, and in `wrangler.toml` set `ALLOWED_ORIGINS` to your Pages origin (e.g. `https://stubs.pages.dev`), then `wrangler deploy` again.
   - **Same domain (nicer):** attach your domain to the Pages project, then add a **Workers Route** `yourdomain.com/api/*` → the `stubs-api` Worker. Leave `STUBS_API_BASE` empty and `ALLOWED_ORIGINS` empty.

5. **Try it:** open the site, sign up, add a concert by search, by hand, or by importing a Concert Archives CSV. Done.

Optional extras:

- **Cloudflare Access login** instead of passwords: protect the `/api/*` route with Access, set `CF_ACCESS_ENABLED = "1"` in `wrangler.toml`, redeploy. Anyone who passes Access is signed in automatically by email; password accounts with the same email keep working.
- **iPhone app:** in `ios/project.yml` set `STUBS_SITE_URL` to your app's domain, run `cd ios && xcodegen`, rebuild. (Until then the app keeps opening the personal site, as before.)

## Venue coverage audit

`venues.json` is an independent checklist of major venues per metro (Seattle, New York, Chicago, Los Angeles in depth, plus ~35 other metros). Once the Ticketmaster/Songkick keys are set, verify coverage against the live API:

```sh
STUBS_EMAIL=you@example.com STUBS_PASSWORD=... node scripts/audit-venues.mjs            # all metros
STUBS_EMAIL=you@example.com STUBS_PASSWORD=... node scripts/audit-venues.mjs "" Seattle "New York"
```

It logs in, pages through each metro's Discover feed (180 days, all segments), and reports which checklist venues never appear. A venue can be legitimately absent if it has no listed shows in the window — the audit catches the systematic gaps (pagination, city matching, classification filters), which the fetcher is built to avoid: all TM pages (cap 10×100), no classification pre-filter, 25-mile metro radius instead of exact city strings, and Songkick's separate inventory merged in when configured.

## Populating extra inventory from Bandsintown (optional, Apify)

Bandsintown has the deepest indie-venue coverage but no public multi-artist API (artist keys are single-artist; platform access is partnership-only). The packaged route is the community Apify actor (`aitorsm--bandsintown-events`): instant token at apify.com, pay-per-result (~$10 per 1,000 events; free-plan credits cover a few hundred). `scripts/populate-bandsintown.mjs` pulls city listings (owner's cities first, capped per metro), normalizes them, and loads them into the `external_events` D1 table, which Discover merges deduped against Ticketmaster/SeatGeek/PredictHQ. Re-run weekly or whenever you want a refresh — rows upsert by Bandsintown event ID.

```sh
APIFY_TOKEN=... node scripts/populate-bandsintown.mjs --metros=8 --max-per-metro=150   # from cloudflare/
APIFY_TOKEN=... node scripts/populate-bandsintown.mjs Seattle "New York"               # specific metros
```

## Run it locally

```sh
cd cloudflare
wrangler d1 execute stubs --local --file=schema.sql
wrangler dev            # terminal 1: API on http://localhost:8787 (add ALLOWED_ORIGINS=http://localhost:8000 to .dev.vars)
python3 -m http.server 8000 --directory ../webapp   # terminal 2
# in webapp/config.js set window.STUBS_API_BASE = "http://localhost:8787" for local testing only
node --test tests/worker.test.mjs   # API tests (fake in-memory D1, no Cloudflare account needed)
```

## Cost

Cloudflare's free tiers (Workers requests, D1 size, Pages bandwidth) cover a small public launch; the API keys above are free at personal scale. Mind Ticketmaster/setlist.fm daily limits — search is rate-limited per user in the Worker.

## API at a glance

| Route | What | Login needed |
|---|---|---|
| `POST /api/auth/login-or-signup` | one-form sign-in: logs in existing users, creates the account otherwise | — |
| `POST /api/auth/email-code/request`, `/verify` | passwordless 6-digit email code (also creates the account on first use) | — |
| `POST /api/auth/signup`, `/login`, `/logout`, `/reset-request`, `/reset` | accounts & sessions (cookie) | — |
| `GET /api/auth/me` · `PUT /api/me/profile` · `POST /api/me/feed-token/rotate` | me, public slug, calendar link | yes |
| `GET/POST /api/concerts`, `POST /api/concerts/import`, `PUT/DELETE /api/concerts/:id` | my concerts (deduped per user) | yes |
| `GET /api/concerts/export.csv` | download my concerts | yes |
| `GET /api/auth/google/start`, `/callback` | one-click Google sign-in | — |
| `GET/PUT/DELETE /api/calendar`, `POST /api/calendar/sync` | connected calendar feed (encrypted at rest; hourly cron sync) | yes |
| `GET /api/feed/:token.ics` | subscribable calendar (token is the secret) | token |
| `GET /api/public/:slug` | public profile if opted in | — |
| `GET /api/search/all?q=&from=&to=` | unified search: merges Ticketmaster (with attraction-lookup fallback) + SeatGeek + PredictHQ + Songkick when configured, deduped; if all empty, falls back to setlist.fm + MusicBrainz past shows | yes |
| `GET /api/search/ticketmaster\|songkick\|seatgeek\|predicthq\|setlistfm?q=&from=&to=` | live search, keys server-side | yes |
| `GET /api/spotify/connect`, `/callback`, `/status`; `DELETE /api/spotify` | link Spotify (top artists → recommendations), tokens encrypted | yes |
| `GET /api/recommendations?refresh=1` | taste profile (concert history + Spotify) + scored upcoming shows near your cities, 6h cached | yes |
| `POST /api/concerts/:id/setlist-playlist` | build (once, then reuse) a private Spotify playlist from that show’s setlist.fm setlist; needs the user’s Spotify connection + `SETLISTFM_API_KEY` | yes |
| `GET /api/discover?city=&lat=&long=&q=&genre=&segment=&maxPrice=&weekend=&sort=&from=&to=` | browse upcoming shows: filters, genre facets, sorts (date/name/venue/city/genre/price); lat/long = near-me; exhaustive TM pagination + 25-mile metro radius, Songkick inventory merged when its key is set | yes |
| `GET/PUT /api/decisions` | interested / going / hidden decisions per show (hidden steers Discover + Recommendations) | yes |
| `GET/PUT /api/notifications/prefs` | notification settings: Going reminders (toggle + 0–7 day lead), new-show alerts (toggle + instant/daily/weekly cadence), on-sale alerts, tracked artists, tracked venues, alert cities | yes |
