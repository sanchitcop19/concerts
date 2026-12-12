#!/usr/bin/env python3
"""Merge ticket-email shows (data/email-shows.json) into data/concerts.csv.

automation/gmail-to-tickets.gs watches the owner's Gmail for order
confirmations and "you're going" reminders and commits structured show facts
to data/email-shows.json (an array; see that file for the entry schema). This
script merges those entries into the CSV. scripts/sync_songkick.py reuses the
same merge for Songkick attendance entries.

Source scheme (one consistent rule): the CSV Source is the sender —
ticketmaster, axs, seatgeek, dice, eventbrite, bandsintown — or "songkick"
for Songkick, or "ticket-email" for an entry with no sender. External ID is
the sender-stable identifier from the entry (order reference, or event id /
hash when there is no order). Calendar sync never deletes these rows (their
sources never appear in a calendar feed) and this merge never deletes
anything by absence either: the mailbox/API window is not the truth about
whether a show happened.

Dedupe, in order:
  1. (Source, External ID) — the same sender's entry again: update facts.
  2. URL — the same event page as an existing row (Concert Archives, manual,
     calendar, another sender): fill gaps, never duplicate.
  3. Fuzzy artist + date + venue — same Start Date, a band in common
     (normalized containment, as in sync_calendar), and a venue that matches
     (or, when either venue is missing, an exact band match).
  4. App-added shows (data/added.json, loaded by main() from the CSV's
     directory): an entry matching one by URL or fuzzy artist+date+venue is
     skipped — the app-added copy stays canonical (it still deploys via
     added_shows.merge, and the sync workflow's prune step removes it only
     once the show lands in concerts.csv itself). Merge order in the
     workflow is calendar -> email/Songkick -> prune, so csv-level dedupe
     plus this check means no show is ever double-counted.
Bands and Source of a matched row are kept unless the row is owned by the
entry's own source (then a corrected title from that sender wins).

Usage: python3 scripts/merge_email_shows.py [--json path] [--csv path] [--dry-run]
Missing/invalid JSON file: missing is a clean no-op; invalid fails loudly.
Standard library only.
"""
import csv, io, json, os, re, sys
from datetime import date, datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sync_calendar as cal  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
JSON_PATH = os.path.join(ROOT, "data", "email-shows.json")
HEADERS = cal.HEADERS


def parse_entry_date(value):
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(str(value).strip(), fmt).date()
        except (ValueError, TypeError):
            pass
    return None


def hhmm(value):
    m = re.match(r"^(\d{1,2}):(\d{2})", str(value or "").strip())
    return f"{int(m.group(1)):02d}:{m.group(2)}" if m and int(m.group(1)) < 24 else ""


def normalize_entry(raw, default_source=None):
    """One raw JSON entry -> internal dict, or None if it can't be a show."""
    if not isinstance(raw, dict):
        return None
    artist = str(raw.get("artist") or raw.get("title") or raw.get("name") or "").strip()
    show_date = parse_entry_date(raw.get("date") or raw.get("startDate") or "")
    if not artist or show_date is None:
        return None
    source = re.sub(r"[^a-z0-9-]", "-", str(raw.get("source") or default_source or "").strip().lower()).strip("-")
    if not source:
        source = "ticket-email"
    ext = str(raw.get("externalId") or raw.get("external_id") or raw.get("id") or "").strip()
    venue = str(raw.get("venue") or "").strip()
    city = str(raw.get("city") or "").strip()
    location = str(raw.get("location") or "").strip() or city
    if not ext:
        ext = "-".join(p for p in [cal.norm(artist), show_date.isoformat(), cal.norm(venue)] if p)
    return {
        "source": source,
        "externalId": ext,
        "artist": artist,
        "date": show_date,
        "time": hhmm(raw.get("time") or raw.get("startTime") or ""),
        "doors": hhmm(raw.get("doors") or raw.get("doorsTime") or ""),
        "venue": venue,
        "location": location,
        "url": str(raw.get("url") or raw.get("eventUrl") or raw.get("uri") or "").strip(),
    }


def _fuzzy(existing, entry, matched_sources):
    want = [cal.norm(b) for b in cal.split_bands(entry["artist"])]
    want = [w for w in want if w]
    ev = cal.norm(entry["venue"])
    for r in existing:
        if entry["source"] in matched_sources.get(id(r), set()):
            continue
        if r.get("Start Date") != entry["date"].strftime("%m/%d/%Y"):
            continue
        have = [cal.norm(b) for b in cal.split_bands(r.get("Bands Seen") or r.get("Concert Name"))]
        have = [h for h in have if h]
        if not any(w == h or w in h or h in w for w in want for h in have):
            continue
        rv = cal.norm(r.get("Venue"))
        if ev and rv:
            if ev == rv or ev in rv or rv in ev:
                return r
            continue
        # A venue is missing on one side: require an exact headliner match.
        if want and have and want[0] == have[0]:
            return r
    return None


def added_show_rows(added_path):
    """data/added.json (app-added shows) -> minimal pseudo-rows for dedupe
    matching only. Missing/invalid file -> no rows (never blocks the merge)."""
    try:
        with open(added_path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    rows = []
    for s in (data.get("shows") or []) if isinstance(data, dict) else []:
        if not isinstance(s, dict):
            continue
        d = parse_entry_date(s.get("date") or "")
        bands = " / ".join(b for b in (s.get("bands") or []) if b) or (s.get("title") or "")
        if d is None or not str(bands).strip():
            continue
        rows.append({
            "Start Date": d.strftime("%m/%d/%Y"),
            "Bands Seen": str(bands),
            "Concert Name": s.get("title") or "",
            "Venue": s.get("venue") or "",
            "URL": s.get("url") or "",
        })
    return rows


def merge_entries(existing, raw_entries, today=None, default_source=None, added_rows=None):
    """Merge normalized entries into existing CSV rows (in place).
    Returns (added, updated, skipped). Never removes a row. Entries matching
    an added_rows (app-added) show are counted as skipped, not duplicated."""
    today = today or datetime.now(cal.HOME_TZ).date()
    cal.normalize_rows(existing)
    entries, skipped = [], 0
    seen = {}
    for raw in raw_entries or []:
        e = normalize_entry(raw, default_source)
        if e is None:
            skipped += 1
            continue
        seen[(e["source"], e["externalId"])] = e  # later duplicate wins
    entries = list(seen.values())

    by_ext = {(cal.row_source(r), r["External ID"]): r for r in existing
              if r.get("External ID") and cal.row_source(r)}
    by_url = {r["URL"]: r for r in existing if r.get("URL")}
    added_rows = added_rows or []
    added_by_url = {r["URL"]: r for r in added_rows if r.get("URL")}
    matched_sources = {}

    def mark(row, source):
        matched_sources.setdefault(id(row), set()).add(source)

    added = updated = 0
    for e in entries:
        row = by_ext.get((e["source"], e["externalId"])) if e["externalId"] else None
        if row is None and e["url"]:
            row = by_url.get(e["url"])
        if row is None:
            row = _fuzzy(existing, e, matched_sources)
        if row is None and added_rows:
            if (e["url"] and e["url"] in added_by_url) or _fuzzy(added_rows, e, {}):
                skipped += 1  # already represented by an app-added show
                continue
        if row is None:
            row = {h: "" for h in HEADERS}
            row.update({
                "Start Date": e["date"].strftime("%m/%d/%Y"),
                "Status": "Upcoming" if e["date"] >= today else "Past",
                "Bands Seen": e["artist"],
                "Venue": e["venue"],
                "Location": e["location"],
                "URL": e["url"],
                "Source": e["source"],
                "External ID": e["externalId"],
                "Start Time": e["time"],
                "Doors Time": e["doors"],
            })
            existing.append(row)
            by_ext[(e["source"], e["externalId"])] = row
            if e["url"]:
                by_url[e["url"]] = row
            mark(row, e["source"])
            added += 1
            continue
        mark(row, e["source"])
        before = dict(row)
        owned = cal.row_source(row) == e["source"]
        row["Start Date"] = e["date"].strftime("%m/%d/%Y")
        if e["venue"]:
            row["Venue"] = e["venue"]
        if e["location"]:
            row["Location"] = e["location"]
        if e["time"]:
            row["Start Time"] = e["time"]
        if e["doors"]:
            row["Doors Time"] = e["doors"]
        if e["url"] and (owned or not row.get("URL")):
            row["URL"] = e["url"]
        if e["artist"] and (owned or not (row.get("Bands Seen") or "").strip()):
            row["Bands Seen"] = e["artist"]
        if row.get("Status", "").lower() not in ("cancelled", "rescheduled"):
            row["Status"] = "Upcoming" if cal.sort_key(row) >= today else "Past"
        updated += row != before

    for r in existing:
        if r.get("Status") == "Upcoming" and cal.sort_key(r) < today:
            r["Status"] = "Past"
    existing.sort(key=cal.sort_key, reverse=True)
    return added, updated, skipped


def merge_email_shows(existing, raw_entries, today=None, added_rows=None):
    """Ticket-email entries: per-sender Source comes from the entry itself,
    falling back to ticket-email when a sender is missing."""
    return merge_entries(existing, raw_entries, today=today,
                         default_source="ticket-email", added_rows=added_rows)


def render_csv(rows):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=HEADERS, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    w.writerows(rows)
    return buf.getvalue()


def load_entries(path):
    """None when the file is absent (clean no-op), else the entry list."""
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and isinstance(data.get("shows"), list):
        return data["shows"]
    if isinstance(data, list):
        return data
    raise ValueError("expected a JSON array of show entries")


def _arg(args, flag):
    return args[args.index(flag) + 1] if flag in args and args.index(flag) + 1 < len(args) else None


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    json_path = _arg(args, "--json") or JSON_PATH
    csv_path = _arg(args, "--csv") or CSV_PATH
    try:
        entries = load_entries(json_path)
    except (OSError, ValueError) as e:
        print(f"email-shows: could not read {json_path}: {e}", file=sys.stderr)
        return 2
    if entries is None:
        print(f"email-shows: {json_path} not present, skipping")
        return 0
    existing = cal.read_existing(csv_path)
    added_path = _arg(args, "--added") or os.path.join(os.path.dirname(os.path.abspath(csv_path)), "added.json")
    added, updated, skipped = merge_email_shows(existing, entries,
                                                added_rows=added_show_rows(added_path))
    print(f"email shows: {len(entries)} entries · added {added} · updated {updated} · "
          f"skipped {skipped} · total {len(existing)}")
    if "--dry-run" in args:
        return 0
    text = render_csv(existing)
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
