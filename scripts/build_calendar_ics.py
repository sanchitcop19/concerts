#!/usr/bin/env python3
"""Publish upcoming shows as a subscribable iCalendar feed.

    python3 scripts/build_calendar_ics.py data/concerts.csv _site/data/concerts.ics [times.json]

Subscribe in Google Calendar (Other calendars -> From URL) or Apple Calendar
(File -> New Calendar Subscription) to https://sanchitcop19.github.io/concerts/data/concerts.ics
and the shows — with doors/start times and a reminder — stay in your calendar without you
copying anything. UIDs are stable per show (the Concert Archives slug, or
"<source>-<external id>" for other sources, via build_widget_json.show_id), so edits and
re-downloads don't duplicate events. The feed rebuilds on every deploy, so updating the
site updates the calendar. Times written in the CSV (Start Time / Doors Time) win over
times.json (the Ticketmaster lookup), which is the fallback for older rows.
"""
import csv, json, os, re, sys
from datetime import datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_widget_json import TZ, col, parse_date, show_id, split_bands  # noqa: E402

SKIP_STATUSES = ("cancelled", "canceled", "rescheduled", "postponed")


def esc_text(s):
    return (s or "").replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def fold(line):
    """iCalendar lines are at most 75 octets; continuation lines start with a space."""
    out, cur = [], ""
    for ch in line:
        if len((cur + ch).encode("utf-8")) > 75:
            out.append(cur)
            cur = " " + ch
        else:
            cur += ch
    out.append(cur)
    return out


def hhmm(t):
    return t if t and re.match(r"^\d\d:\d\d", t) else ""


def event_lines(row, times, today):
    status = col(row, "Status").lower()
    if status in SKIP_STATUSES:
        return None
    d = parse_date(col(row, "Start Date", "Date"))
    if not d or d < today:
        return None
    bands = split_bands(col(row, "Bands Seen", "Concert Name", "Bands Not Seen"))
    venue = col(row, "Venue")
    title = col(row, "Concert Name") or " / ".join(bands)
    if bands and bands[0] not in title:
        title = " / ".join(bands)
    summary = title + (f" @ {venue}" if venue else "")
    sid = show_id(row) or re.sub(r"[^a-z0-9-]+", "-", f"{d}-{title}".lower()).strip("-")
    t = times.get(sid, {})
    start_t = hhmm(col(row, "Start Time")) or hhmm(t.get("start", ""))
    doors_t = hhmm(col(row, "Doors Time")) or hhmm(t.get("doors", ""))
    lines = ["BEGIN:VEVENT", f"UID:{sid}@stubs.concerts", f"SUMMARY:{esc_text(summary)}"]
    if start_t:
        h, m = map(int, start_t[:5].split(":"))
        start = datetime(d.year, d.month, d.day, h, m)
        lines.append("DTSTART:" + start.strftime("%Y%m%dT%H%M%S"))
        lines.append("DTEND:" + (start + timedelta(hours=3)).strftime("%Y%m%dT%H%M%S"))
    else:
        lines.append("DTSTART;VALUE=DATE:" + d.strftime("%Y%m%d"))
        lines.append("DTEND;VALUE=DATE:" + (d + timedelta(days=1)).strftime("%Y%m%d"))
    location = ", ".join(p for p in [venue, col(row, "Location")] if p)
    if location:
        lines.append("LOCATION:" + esc_text(location))
    notes = []
    if doors_t:
        notes.append(f"Doors {doors_t}")
    if start_t and start_t != doors_t:
        notes.append(f"Show {start_t}")
    url = col(row, "URL") or t.get("url", "")
    if t.get("url") and t["url"] != url:
        notes.append(t["url"])
    if url:
        notes.append(url)
    if notes:
        lines.append("DESCRIPTION:" + esc_text("\n".join(notes)))
    lines.append("BEGIN:VALARM")
    lines.append("ACTION:DISPLAY")
    lines.append("DESCRIPTION:" + esc_text(summary))
    trigger = -60
    if doors_t and start_t and doors_t != start_t:
        dh, dm = map(int, doors_t[:5].split(":"))
        sh, sm = map(int, start_t[:5].split(":"))
        gap = (sh * 60 + sm) - (dh * 60 + dm)
        if 0 < gap <= 12 * 60:
            trigger = -gap
    lines.append(f"TRIGGER:-PT{abs(trigger)}M")
    lines.append("END:VALARM")
    lines.append("END:VEVENT")
    return lines


def build_ics(rows, times, today=None):
    today = today or datetime.now(TZ).date()
    lines = ["BEGIN:VCALENDAR", "PRODID:-//Stubs Concerts//EN", "VERSION:2.0", "CALSCALE:GREGORIAN"]
    count = 0
    for row in rows:
        ev = event_lines(row, times, today)
        if ev:
            lines.extend(ev)
            count += 1
    lines.append("END:VCALENDAR")
    folded = [f for line in lines for f in fold(line)]
    return "\r\n".join(folded) + "\r\n", count


def main(src, dst, times_path=None):
    times = {}
    if times_path:
        try:
            with open(times_path, encoding="utf-8") as f:
                times = json.load(f)
        except (OSError, ValueError):
            pass
    with open(src, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    text, count = build_ics(rows, times)
    with open(dst, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    print(f"concerts.ics: {count} upcoming shows")


if __name__ == "__main__":
    main(*sys.argv[1:4])
