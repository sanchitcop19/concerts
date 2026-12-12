#!/usr/bin/env python3
"""Merge Songkick attendance ("going") into data/concerts.csv.

    SONGKICK_API_KEY=... SONGKICK_USERNAME=... python3 scripts/sync_songkick.py

GET https://api.songkick.com/api/3.0/users/{username}/calendar.json?reason=attendance
(per_page=50, paged until totalEntries is covered) and merge each event as
Source=songkick, External ID = the Songkick event id, deduped exactly like
ticket-email rows (scripts/merge_email_shows.py: by source+id, then URL,
then fuzzy artist+date+venue). Rows are NEVER deleted by absence — the
attendance calendar is a window, not the truth; a show you attended and
later un-marked stays in the archive.

Without both SONGKICK_API_KEY and SONGKICK_USERNAME this is a clean no-op
(exit 0, CSV untouched), so the workflow step can run unconditionally until
the owner applies for a key at https://www.songkick.com/api and sets the
secrets. Standard library only.
"""
import json, os, re, sys, urllib.error, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import merge_email_shows as email_merge  # noqa: E402
import sync_calendar as cal  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
API_BASE = "https://api.songkick.com/api/3.0"
PER_PAGE = 50
MAX_PAGES = 100


class SongkickError(Exception):
    pass


def calendar_url(username, api_key, page=1, per_page=PER_PAGE):
    q = urllib.parse.urlencode({
        "reason": "attendance", "apikey": api_key, "per_page": per_page, "page": page,
    })
    return f"{API_BASE}/users/{urllib.parse.quote(str(username), safe='')}/calendar.json?{q}"


def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": "stubs-concerts-songkick-sync",
                                               "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        raise SongkickError(f"HTTP {e.code} fetching the Songkick calendar. Check SONGKICK_API_KEY/SONGKICK_USERNAME.")
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise SongkickError(f"could not fetch the Songkick calendar: {e}")


def fetch_page(username, api_key, page):
    return get_json(calendar_url(username, api_key, page))


def _events_and_meta(payload):
    if not isinstance(payload, dict):
        raise SongkickError("Songkick calendar response was not a JSON object.")
    results_page = payload.get("resultsPage") or {}
    status = results_page.get("status")
    if status and status != "ok":
        raise SongkickError(f"Songkick calendar returned status {status!r}. Check the API key.")
    results = results_page.get("results") or {}
    events = results.get("event") or []
    if isinstance(events, dict):
        events = [events]
    return events, results_page.get("totalEntries"), results_page.get("perPage"), results_page.get("page")


def _artist(ev):
    perfs = ev.get("performance") or []
    def bill(p):
        try:
            return int(p.get("billingIndex"))
        except (AttributeError, TypeError, ValueError):
            return 999
    names = []
    for p in sorted(perfs, key=bill):
        name = ((p.get("artist") or {}).get("displayName") or "").strip()
        if name and name not in names:
            names.append(name)
    if names:
        return " / ".join(names)
    display = (ev.get("displayName") or "").strip()
    return display.split(" at ")[0].strip() if " at " in display else display


def _time_of(start):
    t = str(start.get("time") or "").strip()
    if re.match(r"^\d{1,2}:\d{2}", t):
        h, m = t[:5].split(":")
        return f"{int(h):02d}:{m}"
    dt = str(start.get("datetime") or "")
    m = re.search(r"T(\d{1,2}):(\d{2})", dt)
    return f"{int(m.group(1)):02d}:{m.group(2)}" if m else ""


def entry_from_event(ev):
    """One Songkick calendar event -> merge entry dict, or None."""
    if not isinstance(ev, dict) or ev.get("id") in (None, ""):
        return None
    start = ev.get("start") or {}
    raw_date = str(start.get("date") or "").strip()
    if not raw_date and start.get("datetime"):
        raw_date = str(start["datetime"])[:10]
    if email_merge.parse_entry_date(raw_date) is None:
        return None
    artist = _artist(ev)
    if not artist:
        return None
    venue = ev.get("venue") or {}
    city = ((venue.get("city") or {}).get("displayName") or
            (ev.get("location") or {}).get("city") or "")
    return {
        "source": "songkick",
        "id": str(ev["id"]),
        "artist": artist,
        "date": raw_date,
        "time": _time_of(start),
        "venue": (venue.get("displayName") or "").strip(),
        "city": str(city).strip(),
        "url": (ev.get("uri") or "").strip(),
    }


def entries_from_payload(payload):
    events, _, _, _ = _events_and_meta(payload)
    out = []
    for ev in events:
        e = entry_from_event(ev)
        if e:
            out.append(e)
    return out


def fetch_entries(username, api_key, get_page=None):
    """Page through the attendance calendar; entries deduped by event id."""
    if get_page is None:
        get_page = lambda page: fetch_page(username, api_key, page)  # noqa: E731
    entries, seen = [], set()
    page = 1
    while page <= MAX_PAGES:
        events, total, per_page, cur_page = _events_and_meta(get_page(page))
        cur = cur_page if isinstance(cur_page, int) and cur_page > 0 else page
        per = per_page if isinstance(per_page, int) and per_page > 0 else PER_PAGE
        for ev in events:
            e = entry_from_event(ev)
            if e and e["id"] not in seen:
                seen.add(e["id"])
                entries.append(e)
        if not events:
            break
        if isinstance(total, int) and cur * per >= total:
            break
        if not isinstance(total, int) and len(events) < per:
            break
        page += 1
    return entries


def merge_songkick(existing, entries, today=None, added_rows=None):
    return email_merge.merge_entries(existing, entries, today=today,
                                     default_source="songkick", added_rows=added_rows)


def _arg(args, flag):
    return args[args.index(flag) + 1] if flag in args and args.index(flag) + 1 < len(args) else None


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    username = os.environ.get("SONGKICK_USERNAME", "").strip()
    api_key = os.environ.get("SONGKICK_API_KEY", "").strip()
    if not username or not api_key:
        print("songkick: SONGKICK_API_KEY/SONGKICK_USERNAME not set, skipping")
        return 0
    csv_path = _arg(args, "--csv") or CSV_PATH
    try:
        entries = fetch_entries(username, api_key)
    except SongkickError as e:
        print(f"songkick: {e}", file=sys.stderr)
        return 2
    existing = cal.read_existing(csv_path)
    added_path = _arg(args, "--added") or os.path.join(os.path.dirname(os.path.abspath(csv_path)), "added.json")
    added, updated, skipped = merge_songkick(existing, entries,
                                             added_rows=email_merge.added_show_rows(added_path))
    print(f"songkick: {len(entries)} entries · added {added} · updated {updated} · "
          f"skipped {skipped} · total {len(existing)}")
    if "--dry-run" in args:
        return 0
    text = email_merge.render_csv(existing)
    old = ""
    if os.path.exists(csv_path):
        with open(csv_path, encoding="utf-8") as f:
            old = f.read()
    if text != old:
        with open(csv_path, "w", encoding="utf-8", newline="") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
