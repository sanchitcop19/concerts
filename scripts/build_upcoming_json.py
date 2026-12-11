#!/usr/bin/env python3
"""Build data/upcoming.json: the upcoming-shows feed from data/concerts.csv.

Reads the Concert Archives export (columns: Start Date, End Date,
Nonstandard Concert Type, Status, Concert Name, Bands Seen, Bands Not Seen,
Venue, Location, URL; dates are MM/DD/YYYY, as parsed by
sync_setlists.load_shows) and emits every show whose start date is today or
later, sorted by date then artists:

    {"generatedFrom": "data/concerts.csv",
     "shows": [{"id": ..., "date": "YYYY-MM-DD", "endDate": "YYYY-MM-DD" | None,
                "artists": [...], "title": ..., "venue": "", "city": "",
                "state": "", "country": "", "url": ""}]}

`id` mirrors sync_setlists.load_shows' key logic: the show URL when present,
else "<start>|<Bands Seen>|<Venue>". Rows with an unparseable start date or
no bands seen are skipped. Standard library only.

Usage:  python3 scripts/build_upcoming_json.py
"""
import csv
import json
import os
import sys
from datetime import date, datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
OUTPUT_PATH = os.path.join(ROOT, "data", "upcoming.json")
GENERATED_FROM = "data/concerts.csv"


def parse_us_date(s):
    """MM/DD/YYYY -> date, else None (mirrors sync_setlists.parse_us_date)."""
    if not isinstance(s, str) or not s.strip():
        return None
    try:
        return datetime.strptime(s.strip(), "%m/%d/%Y").date()
    except ValueError:
        return None


def split_bands(s):
    """'A / B' -> ['A', 'B'] (mirrors sync_setlists.split_bands)."""
    if not isinstance(s, str):
        return []
    return [b.strip() for b in s.split(" / ") if b.strip()]


def parse_location(location):
    """Location -> (city, state, country).

    Export locations are "City, State, Country" (empty components dropped).
    A two-component location is "City, Country" (e.g. "Delhi, India" — the
    only two-component form in the data); one component is the city alone.
    With more than three components the last is taken as the country.
    """
    if not isinstance(location, str):
        return "", "", ""
    parts = [p.strip() for p in location.split(",") if p.strip()]
    if len(parts) >= 3:
        return parts[0], parts[1], parts[-1]
    if len(parts) == 2:
        return parts[0], "", parts[1]
    if len(parts) == 1:
        return parts[0], "", ""
    return "", "", ""


def _text(row, column):
    value = row.get(column) if isinstance(row, dict) else None
    return value.strip() if isinstance(value, str) else ""


def _coerce_today(today):
    if isinstance(today, datetime):
        return today.date()
    if isinstance(today, date):
        return today
    return date.today()


def build_upcoming_shows(rows, today=None):
    """CSV rows (mappings) -> upcoming show dicts, start >= today.

    Sorted by date, then artists (then title, then id, so the order is fully
    deterministic). Malformed rows — unparseable start date, or no bands
    seen — are skipped, as are rows before `today` (injectable for tests;
    default date.today()). An unparseable End Date, or one before the start
    date, yields endDate=None rather than dropping the show.
    """
    today = _coerce_today(today)
    shows = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        start = parse_us_date(row.get("Start Date"))
        if not start or start < today:
            continue
        artists = split_bands(row.get("Bands Seen"))
        if not artists:
            continue
        end = parse_us_date(row.get("End Date"))
        end = end if end and end >= start else None
        url = _text(row, "URL")
        city, state, country = parse_location(row.get("Location"))
        shows.append({
            # sync_setlists.load_shows key logic: URL, else "start|Bands Seen|Venue".
            "id": url or "{}|{}|{}".format(start.isoformat(),
                                            row.get("Bands Seen") or "",
                                            row.get("Venue") or ""),
            "date": start.isoformat(),
            "endDate": end.isoformat() if end else None,
            "artists": artists,
            "title": _text(row, "Concert Name"),
            "venue": _text(row, "Venue"),
            "city": city,
            "state": state,
            "country": country,
            "url": url,
        })
    shows.sort(key=lambda s: (s["date"], s["artists"], s["title"], s["id"]))
    return shows


def load_rows(path=CSV_PATH):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def build_upcoming(csv_path=CSV_PATH, today=None):
    return {"generatedFrom": GENERATED_FROM,
            "shows": build_upcoming_shows(load_rows(csv_path), today=today)}


def write_upcoming(output_path=OUTPUT_PATH, csv_path=CSV_PATH, today=None):
    payload = build_upcoming(csv_path=csv_path, today=today)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False, sort_keys=True)
        f.write("\n")
    return payload


def main():
    payload = write_upcoming()
    print("Wrote {} upcoming show(s) to {}".format(len(payload["shows"]), OUTPUT_PATH))
    return 0


if __name__ == "__main__":
    sys.exit(main())
