#!/usr/bin/env python3
"""Pull shows from calendar feeds into data/concerts.csv.

Up to two feeds merge in one run, decided per event:

  * CALENDAR_ICS_URL — Concert Archives' own calendar ("Sanchit's Concert
    Archive"): every event carries a concertarchives.org URL. Merged BY that
    URL, exactly as before: bands are never overwritten (the event title mixes
    in "bands not seen" and uses the event name for festivals), a CANCELLED
    event marks the show Cancelled (an existing Rescheduled status is kept),
    and shows deleted on Concert Archives are removed here.
  * CONCERTS_CALENDAR_ICS_URL — your own dedicated "Concerts" Google/Apple
    calendar: an event counts as a show when its title looks like
    "Bands @ Venue" or its description/URL links to a ticket/setlist page
    (ticketmaster / songkick / setlist.fm / concertarchives / bandsintown).
    These rows are tagged Source=calendar and keyed by the event UID
    (External ID), so editing or deleting the event in your calendar updates
    the site. Start/doors times come from DTSTART and "Doors 7pm" notes
    (lookup_times.doors_from_text). Bandsintown's phone calendar-sync into
    this calendar covers "going" marks there — there is no Bandsintown API.

Either feed may also contain events of the other kind (a Concert Archives
link in the dedicated calendar is still a Concert Archives show); the source
is decided per event by event_url().

Deletions are per-source: a row is removed only when its Source appears in a
successfully fetched feed and it is missing from it. MAX_REMOVALS still caps
the total across all feeds in a run — more missing shows than that looks like
a truncated feed, so nothing changes (pass --force to remove them anyway).
Rows with no source/UID (manual entries, spreadsheet imports) are never
deleted by a calendar sync — and neither are Source=ticket-email senders or
Source=songkick rows, whose sources never appear in a calendar feed.

CSV header: the original 10 columns plus Source, External ID, Start Time and
Doors Time appended. Reading tolerates both old and new headers (missing
columns read as ""); writing always uses the new header.

Usage:  CALENDAR_ICS_URL=... [CONCERTS_CALENDAR_ICS_URL=...]
        python3 scripts/sync_calendar.py [--ics local.ics [--ics other.ics]] [--dry-run] [--force]
Standard library only.
"""
import copy, csv, io, os, re, sys, urllib.error, urllib.request
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lookup_times import doors_from_text  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
HEADERS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status", "Concert Name",
           "Bands Seen", "Bands Not Seen", "Venue", "Location", "URL",
           "Source", "External ID", "Start Time", "Doors Time"]
HOME_TZ = ZoneInfo("America/Los_Angeles")
MAX_REMOVALS = 10  # more missing shows than this in one run looks like a truncated feed, not deletions
CA_URL = re.compile(r"https://www\.concertarchives\.org/[^\s\"<>\\]+")
ANY_URL = re.compile(r"https?://[^\s\"<>\\]+")
LINK_HINT = re.compile(r"ticketmaster|songkick|setlist\.fm|concertarchives|bandsintown", re.I)


class FeedError(Exception):
    """A feed could not be fetched or is not a calendar."""


# ---------- iCal parsing ----------
def unfold(text):
    """iCal wraps long lines with a leading space on the continuation line."""
    return re.sub(r"\r?\n[ \t]", "", text).splitlines()

def unescape(v):
    return v.replace("\\n", "\n").replace("\\N", "\n").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")

def parse_date_time(name, value):
    """DTSTART;VALUE=DATE:20261115 | DTSTART;TZID=America/New_York:20261115T200000 | DTSTART:...Z
    Returns (date, "HH:MM" or None). For UTC times the local (home-tz) date/time
    is returned: a late-evening Pacific show is already "tomorrow" in UTC."""
    if len(value) == 8:  # all-day event
        return datetime.strptime(value, "%Y%m%d").date(), None
    dt = datetime.strptime(value.rstrip("Z")[:15], "%Y%m%dT%H%M%S")
    if value.endswith("Z"):
        local = dt.replace(tzinfo=timezone.utc).astimezone(HOME_TZ)
        return local.date(), local.strftime("%H:%M")
    return dt.date(), dt.strftime("%H:%M")  # TZID / floating: the wall-clock time is the show time

def parse_date(name, value):
    return parse_date_time(name, value)[0]

def parse_ics(text):
    events, cur = [], None
    for line in unfold(text):
        if line == "BEGIN:VEVENT":
            cur = {}
        elif line == "END:VEVENT":
            if cur is not None:
                events.append(cur)
            cur = None
        elif cur is not None and ":" in line:
            name, value = line.split(":", 1)
            key = name.split(";", 1)[0].upper()
            if key == "DTSTART":
                cur["date"], cur["time"] = parse_date_time(name, value)
            elif key in ("SUMMARY", "LOCATION", "DESCRIPTION", "URL", "STATUS", "UID"):
                cur[key.lower()] = unescape(value).strip()
    return events

def event_url(ev):
    """Concert Archives link if there is one, else the event's own URL, else a link in the notes."""
    m = CA_URL.search(ev.get("url", "") + " " + ev.get("description", ""))
    if m:
        return m.group(0).rstrip(".,);")
    if ev.get("url"):
        return ev["url"]
    m = ANY_URL.search(ev.get("description", ""))
    return m.group(0).rstrip(".,);") if m else ""

def is_concert_event(ev):
    if "date" not in ev or not ev.get("summary"):
        return False
    if CA_URL.search(ev.get("url", "") + " " + ev.get("description", "")):
        return True
    if " @ " in ev["summary"]:
        return True
    return bool(LINK_HINT.search(ev.get("description", "") + " " + ev.get("url", "")))

def to_row(ev):
    """Turn one calendar event into a CSV row (or None if it isn't a show)."""
    if not is_concert_event(ev):
        return None
    url = event_url(ev)
    source = "concertarchives" if "concertarchives.org" in url else "calendar"
    summary = ev["summary"]
    bands, venue = (summary.rsplit(" @ ", 1) + [""])[:2] if " @ " in summary else (summary, "")
    location = ev.get("location", "")
    if venue and location.startswith(venue + ","):
        location = location[len(venue) + 1:].strip()
    start_t = ev.get("time") or ""
    doors_t = doors_from_text(ev.get("description", "")) or ""
    if doors_t == start_t:
        doors_t = ""
    return {
        "Start Date": ev["date"].strftime("%m/%d/%Y"),
        "Status": "Cancelled" if ev.get("status", "").upper() == "CANCELLED"
                  else "Upcoming" if ev["date"] >= datetime.now(HOME_TZ).date() else "Past",
        "Bands Seen": bands.strip(),
        "Venue": venue.strip(),
        "Location": location,
        "URL": url,
        "Source": source,
        "External ID": "" if source == "concertarchives" else ev.get("uid", ""),
        "Start Time": start_t,
        "Doors Time": doors_t,
    }


# ---------- merge ----------
def sort_key(row):
    try:
        return datetime.strptime(row["Start Date"], "%m/%d/%Y").date()
    except (ValueError, TypeError, KeyError):
        return date.min

def norm(s):
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())

def row_source(row):
    """A row's source. Old-header/imported rows have no Source column; a
    Concert Archives URL still identifies them as concertarchives."""
    src = ((row.get("Source") or "") if isinstance(row, dict) else "").strip().lower()
    if src:
        return src
    return "concertarchives" if "concertarchives.org" in ((row.get("URL") or "") if isinstance(row, dict) else "") else ""

def split_bands(s):
    return [b.strip() for b in re.split(r"\s+/\s+|\s*[;|]\s*", s or "") if b.strip()]

def normalize_rows(rows):
    """Fill missing columns (old 10-column header) with "" in place; also
    turn None values (short CSV rows) into ""."""
    for r in rows:
        for h in HEADERS:
            if r.get(h) is None:
                r[h] = ""
            r.setdefault(h, "")
    return rows

def merge(existing, cal_rows, force=False, fetched_sources=None):
    """Merge calendar rows into existing CSV rows (in place).

    fetched_sources: sources proven present in a successfully fetched feed;
    deletions only apply to those sources. When None (direct/legacy calls),
    the sources present in cal_rows count as fetched — and an empty cal_rows
    means the feed was fetched and empty, so every sourced row is missing
    (the original single-feed semantics)."""
    normalize_rows(existing)
    for c in cal_rows:
        normalize_rows([c])
        src = row_source(c)
        if src:
            c["Source"] = src
    # Snapshot so a refused run (safety cap) changes nothing at all.
    snapshot = copy.deepcopy(existing)

    by_url = {r["URL"]: r for r in existing if r.get("URL") and row_source(r) == "concertarchives"}
    by_ext = {(row_source(r), r["External ID"]): r for r in existing
              if r.get("External ID") and row_source(r)}
    matched, matched_sources = set(), {}

    def mark(row, src):
        matched.add(id(row))
        matched_sources.setdefault(id(row), set()).add(src)

    def fuzzy(c):
        if not c.get("Venue") or not c.get("Bands Seen"):
            return None
        src = row_source(c)
        want_bands = {norm(b) for b in split_bands(c["Bands Seen"])}
        for r in existing:
            # A row already matched by an event of this same source is taken;
            # a different source's event (e.g. this run's CA feed vs the
            # dedicated calendar) may still claim it, filling times in.
            if id(r) in matched and src in matched_sources.get(id(r), set()):
                continue
            if r.get("Start Date") != c["Start Date"]:
                continue
            # Calendar-owned rows are keyed by UID only; a fuzzy hit is for
            # matching a calendar event against a CA / imported / manual row.
            if row_source(r) == "calendar" and r.get("External ID"):
                continue
            if norm(r.get("Venue")) != norm(c["Venue"]):
                continue
            have = {norm(b) for b in split_bands(r.get("Bands Seen") or r.get("Concert Name"))}
            if any(w and h and (w == h or w in h or h in w) for w in want_bands for h in have):
                return r
        return None

    added = updated = 0
    for c in cal_rows:
        src = row_source(c)
        row = None
        if src == "concertarchives" and c.get("URL"):
            row = by_url.get(c["URL"])
        if row is None and c.get("External ID") and src:
            row = by_ext.get((src, c["External ID"]))
        if row is None:
            row = fuzzy(c)
        if row is None and c["Status"] == "Cancelled":
            continue  # never add a show that's already cancelled
        if row is None:
            row = {h: "" for h in HEADERS}
            row.update({k: c.get(k, "") for k in HEADERS})
            existing.append(row)
            if row.get("URL") and row_source(row) == "concertarchives":
                by_url[row["URL"]] = row
            if row.get("External ID") and row_source(row):
                by_ext[(row_source(row), row["External ID"])] = row
            mark(row, src)
            added += 1
            continue
        mark(row, src)
        before = dict(row)
        src_before = row_source(row)
        was_calendar = src_before == "calendar"
        for k in ("Start Date", "Venue", "Location"):
            if c.get(k):
                row[k] = c[k]
        # Bands: the Concert Archives export beats its calendar title, but a
        # calendar-owned row follows the calendar title (edit in one place).
        if was_calendar and c.get("Bands Seen"):
            row["Bands Seen"] = c["Bands Seen"]
        if not was_calendar and src_before != "concertarchives" and c.get("URL"):
            row["URL"] = c["URL"]
        elif was_calendar and not row.get("URL") and c.get("URL"):
            row["URL"] = c["URL"]
        # A previously sourceless (manual/import) row matched to a calendar
        # event adopts that event's UID identity, so later calendar edits and
        # deletions track it. Sourced rows keep their identity untouched.
        if not src_before and src == "calendar" and c.get("External ID"):
            row["Source"] = "calendar"
            row["External ID"] = c["External ID"]
            by_ext[("calendar", c["External ID"])] = row
        for k in ("Start Time", "Doors Time"):
            if c.get(k):
                row[k] = c[k]
        if row.get("Status", "").lower() not in ("cancelled", "rescheduled"):
            row["Status"] = c["Status"]
        updated += row != before

    # Shows owned by a successfully fetched source that are no longer in it
    # were deleted there.
    if fetched_sources is None:
        owned = {row_source(c) for c in cal_rows if row_source(c)} or \
                {row_source(r) for r in existing if row_source(r)}
    else:
        owned = set(fetched_sources)
    gone = [r for r in existing if id(r) not in matched and row_source(r) and row_source(r) in owned]
    if len(gone) > MAX_REMOVALS and not force:
        existing[:] = snapshot
        sys.exit(f"{len(gone)} shows are missing from the calendar feed; that looks like a broken feed, "
                 "so nothing was changed. Run with --force if they really were deleted.")
    for r in gone:
        print(f"removed: {r['Start Date']} {r['Bands Seen'] or r['Concert Name']} @ {r['Venue']}")
    gone_ids = {id(r) for r in gone}
    # gone rows are the live dicts (snapshot is a separate copy), so filter by
    # identity against the live list, not by snapshot ids.
    existing[:] = [r for r in existing if id(r) not in gone_ids]

    # Shows that slipped into the past since the last run
    today = datetime.now(HOME_TZ).date()
    for r in existing:
        if r.get("Status") == "Upcoming" and sort_key(r) < today:
            r["Status"] = "Past"
    existing.sort(key=sort_key, reverse=True)
    return added, updated, len(gone)


# ---------- fetching ----------
def fetch_feed_text(url):
    """Fetch one ICS feed; raises FeedError with a human-readable message."""
    if url.lower().startswith("webcal://"):  # calendar apps' scheme for the same https feed
        url = "https://" + url[len("webcal://"):]
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; concerts-calendar-sync)",
                                               "Accept": "text/calendar, */*"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            text = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode("utf-8", "replace")
        except Exception:
            body = ""
        if "Just a moment" in body or "cf-" in body:
            raise FeedError(f"HTTP {e.code}: the feed is behind Cloudflare's bot check and blocked this server.")
        raise FeedError(f"HTTP {e.code} fetching the calendar feed. Check the link.")
    except (urllib.error.URLError, OSError) as e:
        raise FeedError(f"could not fetch the calendar feed: {e}")
    if "BEGIN:VCALENDAR" not in text:
        raise FeedError("that link didn't return a calendar. Check the feed link.")
    return text


def read_existing(path=None):
    with open(path or CSV_PATH, newline="", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))

def write_existing(rows, path=None):
    path = path or CSV_PATH
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=HEADERS, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    w.writerows(rows)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(buf.getvalue())


def main():
    args = sys.argv[1:]
    ics_files = []
    i = 0
    while i < len(args):
        if args[i] == "--ics" and i + 1 < len(args):
            ics_files.append(args[i + 1])
            i += 2
        else:
            i += 1

    texts, failures = [], []
    if ics_files:
        for path in ics_files:
            try:
                with open(path, encoding="utf-8") as f:
                    text = f.read()
            except OSError as e:
                sys.exit(f"could not read {path}: {e}")
            if "BEGIN:VCALENDAR" not in text:
                sys.exit("That link didn't return a calendar. Check the feed link.")
            texts.append(text)
    else:
        urls = [os.environ.get("CALENDAR_ICS_URL", "").strip(),
                os.environ.get("CONCERTS_CALENDAR_ICS_URL", "").strip()]
        urls = [u for u in urls if u]
        if not urls:
            sys.exit("Set CALENDAR_ICS_URL (the Concert Archives calendar feed link) and/or "
                     "CONCERTS_CALENDAR_ICS_URL (your own Concerts calendar feed link).")
        for url in urls:
            try:
                texts.append(fetch_feed_text(url))
            except FeedError as e:
                failures.append(str(e))
                print(f"warning: one calendar feed failed ({e}); continuing with any other feed.",
                      file=sys.stderr)
        if not texts:
            sys.exit("; ".join(failures))

    cal_rows = []
    for text in texts:
        cal_rows.extend(r for r in map(to_row, parse_ics(text)) if r)
    existing = read_existing()
    if cal_rows == [] and existing:
        sys.exit("Calendar had no concert events; leaving the data alone.")

    fetched_sources = {row_source(c) for c in cal_rows if row_source(c)}
    added, updated, removed = merge(existing, cal_rows, force="--force" in args,
                                    fetched_sources=fetched_sources)
    print(f"calendar: {len(texts)} feed(s), {len(cal_rows)} shows · added {added} · "
          f"updated {updated} · removed {removed} · total {len(existing)}")
    if "--dry-run" in args:
        return
    write_existing(existing)


if __name__ == "__main__":
    main()
