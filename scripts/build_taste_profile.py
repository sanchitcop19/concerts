#!/usr/bin/env python3
"""Build data/taste-profile.json: a taste profile from data/concerts.csv.

Reads the Concert Archives export (columns: Start Date, End Date,
Nonstandard Concert Type, Status, Concert Name, Bands Seen, Bands Not Seen,
Venue, Location, URL; dates are MM/DD/YYYY — ISO YYYY-MM-DD is also accepted)
and emits, deterministically and with no clock dependence:

    {"generatedFrom": "data/concerts.csv",
     "anchorDate": "<max valid show date, YYYY-MM-DD>" | None,
     "totalShows": <valid row count>,
     "topArtists": [{"name": ..., "count": ..., "lastDate": ...}, ...],  # top 25
     "topVenues": [{"name": ..., "city": ..., "count": ...}, ...],       # top 25
     "recentArtists": [{"name": ..., "date": ...}, ...]}

Semantics (all documented here so the shape is stable for consumers):

* A row is counted only when its Start Date parses and "Bands Seen" yields at
  least one artist whose normalized form is non-empty. Malformed rows (bad
  date, no bands) are skipped entirely: they do not contribute to
  totalShows, artist/venue counts, the anchor, or recentArtists.
  anchorDate is the max Start Date over counted rows (None when there are
  none) — never "today", so output is reproducible for a fixed CSV.
* Artist/venue grouping uses a local normalize() in the style of
  sync_setlists.norm, reimplemented here because importing sync_setlists has
  module-level side effects (env-driven limits and a TODAY constant):
  NFKD-fold to ASCII, lowercase, replace every run of non-alphanumerics with
  a single space (punctuation is stripped as a separator), collapse/trim
  whitespace, then strip one leading "the ". So "The Pineapple Thief",
  "pineapple thief" and "Pineapple Thief!" group together.
* Display names are the first-seen casing in file (CSV) order for each
  normalized key — the CSV is not assumed chronological.
* An artist is counted at most once per row even if listed twice; a venue
  is counted once per counted row that has a non-empty Venue.
* topArtists: count desc, then display name asc; lastDate is the artist's
  max show date. Capped at 25.
* topVenues: count desc, then display name asc; capped at 25. "city" is the
  raw trimmed Location string of the first-seen row for that venue (e.g.
  "Seattle, Washington, United States") — the export's Location column is
  kept whole rather than split out, by design.
* recentArtists: distinct (normalized) artists from the 20 most recent
  counted rows, rows ordered by Start Date desc with file order breaking
  date ties, bands taken in listed order within a row. "date" is that
  row's Start Date; "name" is the artist's first-seen display name.

Standard library only.
Usage:  python3 scripts/build_taste_profile.py
"""
import csv
import json
import os
import re
import sys
import unicodedata
from datetime import date, datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
OUTPUT_PATH = os.path.join(ROOT, "data", "taste-profile.json")
GENERATED_FROM = "data/concerts.csv"

TOP_LIMIT = 25
RECENT_ROWS = 20


def parse_date(s):
    """MM/DD/YYYY (or YYYY-MM-DD) -> date, else None."""
    if not isinstance(s, str) or not s.strip():
        return None
    s = s.strip()
    for fmt in ("%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def split_bands(s):
    """'A / B' -> ['A', 'B'] (mirrors sync_setlists.split_bands)."""
    if not isinstance(s, str):
        return []
    return [b.strip() for b in s.split(" / ") if b.strip()]


def normalize(name):
    """Grouping key: NFKD ASCII-fold, lowercase, punctuation to spaces,
    collapsed whitespace, one leading "the " stripped. May return ""."""
    if not isinstance(name, str):
        return ""
    folded = (unicodedata.normalize("NFKD", name)
              .encode("ascii", "ignore").decode("ascii").lower())
    key = re.sub(r"[^a-z0-9]+", " ", folded).strip()
    key = re.sub(r"\s+", " ", key)
    if key.startswith("the "):
        key = key[4:].strip()
    return key


def _text(row, column):
    value = row.get(column) if isinstance(row, dict) else None
    return value.strip() if isinstance(value, str) else ""


def build_taste_profile(rows):
    """CSV rows (mappings, in file order) -> taste profile dict."""
    # Pass 1: file order — validate rows and record first-seen display names.
    valid = []  # (file_index, date, [(key, display), ...], venue, location)
    artist_display = {}
    venue_display = {}  # key -> (display name, first-seen raw location)
    for index, row in enumerate(rows or []):
        if not isinstance(row, dict):
            continue
        show_date = parse_date(row.get("Start Date"))
        if not show_date:
            continue
        bands = []
        seen_in_row = set()
        for raw in split_bands(row.get("Bands Seen")):
            key = normalize(raw)
            if not key or key in seen_in_row:
                continue
            seen_in_row.add(key)
            if key not in artist_display:
                artist_display[key] = raw
            bands.append((key, raw))
        if not bands:
            continue
        venue = _text(row, "Venue")
        venue_key = normalize(venue) if venue else ""
        if venue_key and venue_key not in venue_display:
            venue_display[venue_key] = (venue, _text(row, "Location"))
        valid.append((index, show_date, bands, venue_key))

    # Artist counts + last seen (row order does not matter for max).
    artist_counts = {}
    artist_last = {}
    venue_counts = {}
    for _index, show_date, bands, venue_key in valid:
        for key, _raw in bands:
            artist_counts[key] = artist_counts.get(key, 0) + 1
            if key not in artist_last or show_date > artist_last[key]:
                artist_last[key] = show_date
        if venue_key:
            venue_counts[venue_key] = venue_counts.get(venue_key, 0) + 1

    top_artists = [
        {"name": artist_display[key], "count": count,
         "lastDate": artist_last[key].isoformat()}
        for key, count in artist_counts.items()
    ]
    top_artists.sort(key=lambda a: (-a["count"], a["name"]))
    top_artists = top_artists[:TOP_LIMIT]

    top_venues = [
        {"name": venue_display[key][0], "city": venue_display[key][1],
         "count": count}
        for key, count in venue_counts.items()
    ]
    top_venues.sort(key=lambda v: (-v["count"], v["name"]))
    top_venues = top_venues[:TOP_LIMIT]

    recent_rows = sorted(valid, key=lambda r: (-r[1].toordinal(), r[0]))
    recent_artists = []
    seen_recent = set()
    for _index, show_date, bands, _venue_key in recent_rows[:RECENT_ROWS]:
        for key, _raw in bands:
            if key in seen_recent:
                continue
            seen_recent.add(key)
            recent_artists.append({"name": artist_display[key],
                                   "date": show_date.isoformat()})

    anchor = max((r[1] for r in valid), default=None)
    return {
        "generatedFrom": GENERATED_FROM,
        "anchorDate": anchor.isoformat() if anchor else None,
        "totalShows": len(valid),
        "topArtists": top_artists,
        "topVenues": top_venues,
        "recentArtists": recent_artists,
    }


def load_rows(path=CSV_PATH):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def build_profile(csv_path=CSV_PATH):
    return build_taste_profile(load_rows(csv_path))


def write_profile(output_path=OUTPUT_PATH, csv_path=CSV_PATH):
    payload = build_profile(csv_path=csv_path)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False, sort_keys=True)
        f.write("\n")
    return payload


def main():
    payload = write_profile()
    print("Wrote taste profile ({} shows, anchor {}) to {}".format(
        payload["totalShows"], payload["anchorDate"], OUTPUT_PATH))
    return 0


if __name__ == "__main__":
    sys.exit(main())
