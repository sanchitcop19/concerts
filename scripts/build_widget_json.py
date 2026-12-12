#!/usr/bin/env python3
"""Write the small JSON file the iPhone home screen widget reads.

    python3 scripts/build_widget_json.py data/concerts.csv _site/data/widget.json [times.json]

It holds how many shows you've been to and the next upcoming ones. The widget
counts any of those that have since passed, so the number stays right between deploys.
Start/doors times come from times.json (scripts/lookup_times.py) when given.
"""
import csv, json, re, sys
from datetime import date, datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("America/Los_Angeles")


def col(row, *names):
    for n in names:
        v = (row.get(n) or "").strip()
        if v:
            return v
    return ""


def parse_date(s):
    for fmt in ("%m/%d/%Y", "%Y-%m-%d", "%m/%d/%y"):
        try:
            return datetime.strptime(s.strip(), fmt).date()
        except ValueError:
            pass
    return None


def split_bands(s):
    out = []
    for part in s.replace("|", ";").replace(" / ", ";").split(";"):
        part = part.strip()
        if part and part not in out:
            out.append(part)
    return out


def show_id(row):
    """The dashboard's per-show id (#/show/<id>) for a CSV row. Mirrors index.html exactly:
    an explicit ID column (shows added in the app, via added_shows.merge) wins; Concert
    Archives shows keep their URL slug (widget links and setlist keys depend on it);
    other sources use "<source>-<external id>". Tolerates old-header rows with no
    Source/External ID columns (falls back to the URL slug)."""
    explicit = col(row, "ID")
    if explicit:
        return explicit
    url = col(row, "URL")
    slug = url.rstrip("/").split("/")[-1] if url else ""
    if slug and "concertarchives.org" in url:
        return slug
    ext = col(row, "External ID")
    if ext:
        src = re.sub(r"[^a-z0-9-]+", "-", col(row, "Source").lower()).strip("-") or "show"
        return f"{src}-{ext}"
    return slug


def main(src, dst, times_path=None):
    times = {}
    if times_path:
        try:
            with open(times_path, encoding="utf-8") as f:
                times = json.load(f)
        except (OSError, ValueError):
            pass
    today = datetime.now(TZ).date()
    attended, upcoming = 0, []
    with open(src, newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            d = parse_date(col(row, "Start Date", "Date"))
            status = col(row, "Status").lower()
            if status in ("cancelled", "canceled", "rescheduled", "postponed"):
                continue
            future = d is not None and d >= today
            if status == "upcoming" or (not status and future):
                if not future:
                    continue  # stale "Upcoming"; the calendar sync flips these to Past
                bands = split_bands(col(row, "Bands Seen", "Concert Name", "Bands Not Seen"))
                location = col(row, "Location")
                sid = show_id(row)  # ID column (app-added shows) wins inside show_id
                t = times.get(sid, {})
                # Times written into the CSV (calendar/email rows) beat the Ticketmaster lookup.
                t = {**t, **{k: t2 for k, t2 in
                             (("start", col(row, "Start Time")), ("doors", col(row, "Doors Time"))) if t2}}
                upcoming.append({
                    "date": d.isoformat(),
                    "title": bands[0] if bands else col(row, "Concert Name") or "Concert",
                    "with": bands[1:],
                    "venue": col(row, "Venue"),
                    "city": location.split(",")[0].strip() if location else "",
                    "id": sid,
                    **{k: t[k] for k in ("start", "doors") if t.get(k)},
                })
            elif status == "past" or (not status and d is not None):
                attended += 1
    upcoming.sort(key=lambda s: s["date"])
    out = {"generated": datetime.now(TZ).isoformat(timespec="seconds"),
           "attended": attended, "upcoming": upcoming[:12]}
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"widget.json: {attended} shows attended, {len(upcoming)} upcoming")


if __name__ == "__main__":
    main(*sys.argv[1:4])
