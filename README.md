# concerts

A personal dashboard for my [Concert Archives](https://www.concertarchives.org/sanchitcop19) history: shows per year, by month and day of week, most-seen artists, top venues and cities, plus a searchable list of every show.

It's one static page (`index.html`) hosted on GitHub Pages. No build step.

## How the data gets in

Concert Archives has no public API and blocks automated scraping, so the data comes from its built-in **Export to Spreadsheet** feature (hover your avatar on the website, then pick "Export to Spreadsheet"). The file is emailed to you.

The dashboard reads the first of these files it finds:

1. `data/concerts.csv`
2. `data/concerts.xlsx`
3. `data/sample.csv` (made-up demo data, shown with a yellow banner)

Column names are detected automatically (date, bands/artists, venue, city, state, country). The page footer shows which column it mapped to each field.

## How shows get into the archive

Every avenue below lands in `data/concerts.csv` automatically (the "Sync from calendar" workflow runs every 10 minutes and redeploys when anything changes). Newer rows carry four extra columns — `Source`, `External ID`, `Start Time`, `Doors Time` — appended to the original ten; older files without them still read fine, and the next sync rewrites the file with the new header.

| Avenue | CSV `Source` | Keyed by | Deletions |
|---|---|---|---|
| Concert Archives calendar (`CALENDAR_ICS_URL`) | `concertarchives` | Concert Archives URL; bands never overwritten by the feed title | Removing a show there removes the row here (safety-capped, see below) |
| Your dedicated "Concerts" calendar (`CONCERTS_CALENDAR_ICS_URL`) | `calendar` | Event UID; title must look like "Bands @ Venue" or link to ticketmaster/songkick/setlist.fm/concertarchives/bandsintown | Deleting the calendar event deletes the row |
| Ticket emails (Gmail → `data/email-shows.json`) | sender: `ticketmaster`, `axs`, `seatgeek`, `dice`, `eventbrite`, `bandsintown` | Order reference, else event id/hash from the event URL | **Never** deleted by absence; deduped against existing rows by URL, then artist + date + venue |
| Songkick attendance (`SONGKICK_API_KEY` + `SONGKICK_USERNAME`) | `songkick` | Songkick event id | **Never** deleted by absence; deduped like ticket emails |
| **Add show** in the app (`data/added.json`) | `ticketmaster`/`setlistfm` from the origin event (`tm:`/`sl:` ids), empty if typed in by hand | App-local id (the deploy merge's `ID` column) | Pruned from `added.json` once the show lands in `concerts.csv` itself |
| Manual upload / spreadsheet import | *(empty)* | — | **Never** deleted by any sync |

Safety: calendar deletions only apply to sources that appeared in a successfully fetched feed, and a run that would remove more than 10 shows in total changes nothing (`--force` overrides). A cancelled calendar event marks the show Cancelled.

### Ticket emails (Gmail → GitHub)

`automation/gmail-to-tickets.gs` is a Google Apps Script that runs in **your own Google account**, checks Gmail hourly for Ticketmaster/AXS/SeatGeek/DICE/Eventbrite order confirmations and Bandsintown "you're going" reminders, and commits only the structured show facts (artist, date/time, venue, city, event URL, order reference) to `data/email-shows.json`. Email bodies, prices paid, and payment details are never stored. `scripts/merge_email_shows.py` then merges that file into `data/concerts.csv`. The sync workflow runs calendar → ticket-email → Songkick → `added_shows.py prune`, and the email/Songkick merges also dedupe against app-added shows in `data/added.json` (skipping entries that duplicate one), so no avenue double-counts a show.

One-time setup (~5 minutes), as its **own** Apps Script project so its trigger doesn't clash with `automation/gmail-to-github.gs`:
1. Go to https://script.google.com → New project, paste in `automation/gmail-to-tickets.gs`.
2. Project Settings → Script Properties → add `GITHUB_TOKEN` (a fine-grained token with **Contents: Read and write** on only this repo) and `GITHUB_REPO` = `sanchitcop19/concerts`.
3. Run `syncTickets` once and approve the Gmail/UrlFetch permission prompts.
4. Run `installTrigger` once; it then checks every hour. Fixture tests for the parsers: `node automation/test_gmail_to_tickets.js`.

### Secrets the owner still needs to set

Under **Settings → Secrets and variables → Actions** (optional ones no-op safely when absent):
- `CALENDAR_ICS_URL` — existing Concert Archives calendar secret address (unchanged).
- `CONCERTS_CALENDAR_ICS_URL` — the same kind of secret iCal address for your own dedicated "Concerts" calendar.
- `SONGKICK_API_KEY` + `SONGKICK_USERNAME` — apply at https://www.songkick.com/api, then set both; until then the Songkick step skips.

### Subscribable calendar of upcoming shows

Every deploy also publishes `_site/data/concerts.ics` (`scripts/build_calendar_ics.py`): subscribe in Google Calendar (Other calendars → From URL) or Apple Calendar (File → New Calendar Subscription) to `https://sanchitcop19.github.io/concerts/data/concerts.ics` and upcoming shows appear with doors/start times and a reminder, with stable UIDs so nothing duplicates.

### Honest limits

- **Bandsintown and Ticketmaster "going" marks have no APIs**, and outbound writes to those services aren't possible. Bandsintown is covered by enabling its phone calendar-sync into your dedicated "Concerts" calendar above; Ticketmaster purchases are covered by the ticket emails, but a bare "going" tap on Ticketmaster itself won't sync.
- The Gmail parsers are heuristics matched to each sender's current email layouts (fixture-tested, but a sender redesign can make one miss — check `data/email-shows.json` and the script's execution logs if a bought show doesn't appear). The first run processes the last 90 days.
- Songkick only returns what its (approval-gated) calendar API exposes for events marked attending.
- If the Concert Archives feed sits behind Cloudflare's bot check, that feed fails with a warning and the other feeds still sync.
- Because ticket-email and Songkick rows are never deleted by absence, a wrong parse stays until you delete the row by hand.

### Recommended: automatic, from your calendar
Concert Archives adds every show to a Google Calendar called **Sanchit's Concert Archive**. Every 10 minutes, `.github/workflows/sync-calendar.yml` reads that calendar, merges any new or changed shows into `data/concerts.csv` (`scripts/sync_calendar.py`), and redeploys the site. You don't have to export anything.

One-time setup:
1. Find the calendar feed link Concert Archives gave you when you set up calendar sync. Look in your Concert Archives account or settings for "calendar", "sync", "iCal" or "subscribe". It usually starts with `webcal://` or `https://` and may end in `.ics`. (Google Calendar won't show it, because that calendar is an import, `…@import.calendar.google.com`.)
2. In this repo, go to **Settings → Secrets and variables → Actions → New repository secret**. Name it `CALENDAR_ICS_URL` and paste the link. `webcal://` links work as-is.
3. Under **Actions → Sync from calendar → Run workflow**, run it once now. After that it runs every 10 minutes, so a new show appears on the site about 10–15 minutes after it lands on your calendar.

Treat the feed link like a password: keep it in the secret only, never in a file. The sync adds and updates shows, marks cancelled ones Cancelled, and removes shows deleted from the calendar (safety-capped — see "How shows get into the archive" above). A dedicated "Concerts" calendar can be synced the same way via the optional `CONCERTS_CALENDAR_ICS_URL` secret.

### Option A: upload by hand
On GitHub, open `data/`, click **Add file → Upload files**, drop in the export, and rename it to `concerts.csv` (or `concerts.xlsx`). The site redeploys in about a minute.

### Option B: automatic (Gmail → GitHub)
`automation/gmail-to-github.gs` is a Google Apps Script that checks your Gmail every hour for the Concert Archives export email and commits the attachment for you. Setup steps are at the top of the file. After that, the only manual step is clicking **Export to Spreadsheet** after you log new shows.

### Option C: the robot (fully automatic, runs on your Mac)
`robot/scrape.mjs` opens your Concert Archives profile in **your own Google Chrome**, reads every show, saves `data/concerts.csv` in the same columns as the official export, and pushes it. It runs on your computer rather than in the cloud because Concert Archives blocks cloud servers.

One-time setup (needs [Node.js](https://nodejs.org) and Google Chrome):
```sh
git clone https://github.com/sanchitcop19/concerts.git && cd concerts
bash robot/install-mac.sh             # installs and schedules a daily run at 7:23pm
node robot/scrape.mjs --headed        # first run: watch it work and click Cloudflare's checkbox if asked
```
- Log: `~/Library/Logs/concert-robot.log`
- Run it now: `launchctl kickstart gui/$(id -u)/com.concerts.robot`
- Uninstall: `bash robot/install-mac.sh remove`
- If it says "Found no shows", it saved `robot/debug.html`. Share that file so the parser can be adjusted.
- Safety net: it won't overwrite the CSV if it suddenly finds 20%+ fewer shows (e.g. a half-loaded page).
- Limitation: it can't see whether a show was cancelled, so cancelled shows count as attended. The manual export doesn't have this problem.

### Adding shows in the app
Tap **Add show** (bottom right, on the website and in the iPhone app). Search the event database by artist, venue or city, pick the show, check the details and save. Anything not in the database can be added by hand.

- **Event database** (`data/events/`): built daily by `.github/workflows/build-events.yml` (`scripts/build_events.py`) for the cities you go to shows in most (worked out from your history; nearby cities like Tacoma count as Seattle). Covers 24 months back and 12 months ahead: upcoming concerts and comedy from Ticketmaster (`TICKETMASTER_API_KEY` secret), past shows from setlist.fm (`SETLISTFM_API_KEY`, backfilled over the first few days).
- **Where added shows go**: `data/added.json`, committed straight from the page with the GitHub API, so they appear everywhere after the next deploy (about a minute; the device that added it shows it right away). The calendar sync never touches this file. When you later log the same show on Concert Archives, the sync drops the added copy so it isn't counted twice.
- **One-time setup per device**: the first save asks for a GitHub token. Create a fine-grained one at https://github.com/settings/personal-access-tokens/new with access to only this repo (Repository access: **Only select repositories** → this repo; resource owner: your account) and exactly one permission, **Contents: Read and write** — no other permissions. The link in the app pre-fills this and a **90-day expiry**; the app only accepts fine-grained `github_pat_…` tokens, not classic `ghp_…` ones. It's stored only on that device (Safari and the iPhone app each need it once).
- **Treat the token as a repo credential**: anyone who has it can read and write this repo's contents, so don't share it, screenshot it, or commit it. When it expires (after 90 days — GitHub emails a warning first) the app says the token wasn't accepted; make a new one the same way and paste it in. To rotate or revoke early, go to https://github.com/settings/personal-access-tokens, **Revoke** the old token, then create its replacement and enter it on each device when the app asks.
- Added shows can be removed from their show page.

## Multi-user version (Cloudflare)

Everything below is the personal, single-user site on GitHub Pages. For other people to have their own accounts and concert lists, there is a separate Cloudflare edition: a Worker API + D1 database (`cloudflare/`) and a public web app (`webapp/`) with sign-up, per-user private concerts, import, live Ticketmaster/Songkick/setlist.fm search (keys server-side), public-profile opt-in, and a private calendar-feed link per user. Setup is in [cloudflare/README.md](cloudflare/README.md); the iOS app switches to it by changing the one `STUBS_SITE_URL` line in `ios/project.yml`.

## iPhone app
Two ways to get it on your phone:

**Quick: Add to Home Screen.** Open the site in Safari, tap Share, then **Add to Home Screen**. It gets the app icon and opens full-screen.

**Real app (Xcode).** `ios/` holds a small SwiftUI app with four tabs: **Home** (show count and the next 2 weeks), **Stats** (all-time numbers and charts), **Years** (a year picker with that year in review) and **Shows** (search and every show). Each tab is the live site opened with `?view=home|stats|years|shows`, so data and design updates appear without a new build. Pages don't bounce, and each tab refreshes when you come back to the app. Swipe back works on artist, venue and concert pages, Concert Archives links open in Safari, and it falls back to the last copy it loaded when you're offline.
```sh
brew install xcodegen          # one time
cd ios && xcodegen             # creates Concerts.xcodeproj
open Concerts.xcodeproj
```
In Xcode, open the **Concerts** target, go to **Signing & Capabilities**, and pick your team. Plug in your iPhone (turn on Settings → Privacy & Security → Developer Mode the first time), choose it as the run destination, and press ▶. To install without a cable, use **Product → Archive → Distribute App → TestFlight**.

**Home screen widget.** The app comes with a widget: long-press your home screen, tap **+**, search **Stubs**. Small shows your next show with a countdown ("Tomorrow", "In 6 days"), medium shows your total plus the next 3 shows, and there are lock screen versions too. Tap a show to open it in the app. It reads `data/widget.json`, which the deploy writes from `data/concerts.csv` (`scripts/build_widget_json.py`), and checks for new data about once an hour.

The app icon is drawn by `icons/make_icons.py` (`python3 icons/make_icons.py` regenerates every size).

## One-time GitHub Pages setup
Repo **Settings → Pages → Source: GitHub Actions**. Every push to `master` then deploys via `.github/workflows/deploy.yml`.

## Run locally
```sh
python3 -m http.server
# open http://localhost:8000
```

## MCP server (ask your AI about these concerts)
`mcp/server.py` is a small [MCP](https://modelcontextprotocol.io) server (stdio, Python standard library only — nothing to install, no API keys) that lets an MCP client such as Claude Code, Cursor or Claude Desktop query the same `data/concerts.csv` the dashboard uses.

Tools: `search_concerts` (by artist, venue, city, year, status or free text), `concert_stats` (shows per year, most-seen artists/venues/cities), `upcoming_concerts`, and `get_setlist` (the setlist for one show, when `data/setlists.json` exists). Resources: `concerts://stats`, `concerts://recent`, `concerts://upcoming`.

This repo ships a ready-made `.mcp.json` for Claude Code, so opening the repo in Claude Code picks the server up automatically. For other clients, register:

```json
{
  "mcpServers": {
    "concerts": { "command": "python3", "args": ["mcp/server.py"] }
  }
}
```

Run it by hand to check it answers (it speaks JSON-RPC on stdin/stdout, so just Ctrl-C out):
```sh
python3 mcp/server.py
```
Set `CONCERTS_CSV` to read a different file; otherwise `data/concerts.csv` is used, falling back to `data/sample.csv`.

## Setlists → Spotify
`.github/workflows/sync-setlists.yml` runs daily. For every past show it pulls the setlist from [setlist.fm](https://www.setlist.fm), matches each song on Spotify, and keeps a private playlist named `YYYY-MM-DD · Artist @ Venue`. In Spotify, go to **Your Library → Playlists → Sort: Alphabetical** and they're listed oldest first. There's also **Concert Setlists · All Shows (oldest first)**, which plays every setlist in order. Results are cached in `data/setlists.json`. The first run spreads over a few days because of API limits.

One-time setup (4 repo secrets under **Settings → Secrets and variables → Actions**):
1. `SETLISTFM_API_KEY`: apply at https://www.setlist.fm/settings/api (approval is instant).
2. `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET`: create an app at https://developer.spotify.com/dashboard with redirect URI `http://127.0.0.1:8888/callback` and "Web API" ticked.
3. `SPOTIFY_REFRESH_TOKEN`: on your computer, run `SPOTIFY_CLIENT_ID=… SPOTIFY_CLIENT_SECRET=… python3 scripts/spotify_auth.py`, log in, and copy the printed token.
4. Go to **Actions → Sync setlists to Spotify → Run workflow**.
