#!/usr/bin/env python3
"""MCP server that exposes this repo's concert history to AI clients.

    python3 mcp/server.py            # speaks MCP over stdio (newline-delimited JSON-RPC)

Tools: search_concerts, concert_stats, upcoming_concerts, get_setlist.
Resources: concerts://stats, concerts://recent, concerts://upcoming.

Data comes from data/concerts.csv (or data/sample.csv when that is absent),
the same files the dashboard reads. Set CONCERTS_CSV to point at another
CSV; both the Concert Archives export columns and the sample/demo columns
are understood. Setlists come from data/setlists.json (the cache written by
scripts/sync_setlists.py) when present. Standard library only, no network.
"""
import csv
import json
import os
import sys
from collections import Counter
from datetime import date, datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER_INFO = {"name": "concerts", "version": "1.0.0"}
FALLBACK_PROTOCOL = "2024-11-05"
CANCELLED = ("cancelled", "canceled", "rescheduled", "postponed")


def col(row, *names):
    for n in names:
        v = (row.get(n) or "").strip()
        if v:
            return v
    return ""


def parse_date(s):
    for fmt in ("%m/%d/%Y", "%Y-%m-%d", "%m/%d/%y"):
        try:
            return datetime.strptime((s or "").strip(), fmt).date()
        except ValueError:
            pass
    return None


def split_bands(s):
    out = []
    for part in (s or "").replace("|", ";").replace(" / ", ";").split(";"):
        part = part.strip()
        if part and part not in out:
            out.append(part)
    return out


def default_csv_path():
    if os.environ.get("CONCERTS_CSV"):
        return os.environ["CONCERTS_CSV"]
    for name in ("concerts.csv", "sample.csv"):
        path = os.path.join(ROOT, "data", name)
        if os.path.exists(path):
            return path
    return os.path.join(ROOT, "data", "concerts.csv")


def load_concerts(path=None):
    """Read a concerts CSV (either schema) into normalized dicts, oldest first."""
    path = path or default_csv_path()
    concerts = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            d = parse_date(col(row, "Start Date", "Date"))
            end = parse_date(col(row, "End Date"))
            bands = split_bands(col(row, "Bands Seen", "Bands", "Bands Not Seen"))
            location = col(row, "Location")
            city = col(row, "City") or (location.split(",")[0].strip() if location else "")
            concerts.append({
                "date": d.isoformat() if d else "",
                "end_date": end.isoformat() if end else "",
                "bands": bands,
                "bands_not_seen": split_bands(col(row, "Bands Not Seen"))
                if col(row, "Bands Seen", "Bands") else [],
                "concert_name": col(row, "Concert Name"),
                "venue": col(row, "Venue"),
                "city": city,
                "location": location or ", ".join(
                    x for x in (city, col(row, "State"), col(row, "Country")) if x),
                "status": col(row, "Status"),
                "url": col(row, "URL"),
                "_d": d,
            })
    concerts.sort(key=lambda c: (c["_d"] is None, c["_d"] or date.min, c["bands"]))
    return concerts


def _public(concert):
    return {k: v for k, v in concert.items() if not k.startswith("_")}


def _matches(text, needle):
    return not needle or needle.lower() in (text or "").lower()


def search_concerts(concerts, query="", artist="", venue="", city="", year=None,
                    status="", limit=50, offset=0):
    limit = max(1, min(int(limit or 50), 500))
    offset = max(0, int(offset or 0))
    out = []
    for c in concerts:
        haystack = " ".join([c["concert_name"], c["venue"], c["location"],
                             " ".join(c["bands"] + c["bands_not_seen"])])
        if not _matches(haystack, query):
            continue
        if artist and not any(_matches(b, artist) for b in c["bands"] + c["bands_not_seen"]):
            continue
        if not _matches(c["venue"], venue) or not _matches(c["city"] or c["location"], city):
            continue
        if status and c["status"].lower() != status.lower():
            continue
        if year is not None and (not c["_d"] or c["_d"].year != int(year)):
            continue
        out.append(c)
    return {"total": len(out), "limit": limit, "offset": offset,
            "concerts": [_public(c) for c in out[offset:offset + limit]]}


def upcoming_concerts(concerts, today=None, limit=12):
    today = today or date.today()
    out = [c for c in concerts if c["_d"] and c["_d"] >= today
           and c["status"].lower() not in CANCELLED]
    out.sort(key=lambda c: (c["_d"], c["bands"]))
    return {"today": today.isoformat(), "total": len(out),
            "concerts": [_public(c) for c in out[:max(1, min(int(limit or 12), 100))]]}


def concert_stats(concerts, today=None):
    live = [c for c in concerts if c["status"].lower() not in CANCELLED]
    artists, venues, cities, years = Counter(), Counter(), Counter(), Counter()
    for c in live:
        artists.update(c["bands"])
        if c["venue"]:
            venues[c["venue"]] += 1
        if c["city"]:
            cities[c["city"]] += 1
        if c["_d"]:
            years[str(c["_d"].year)] += 1
    dates = [c["_d"] for c in live if c["_d"]]
    recent = sorted(live, key=lambda c: (c["_d"] or date.min), reverse=True)[:10]
    return {
        "total_shows": len(live),
        "first_show": min(dates).isoformat() if dates else None,
        "last_show": max(dates).isoformat() if dates else None,
        "by_year": dict(sorted(years.items())),
        "by_status": dict(Counter(c["status"] or "Past" for c in live)),
        "top_artists": [{"artist": k, "shows": v} for k, v in artists.most_common(15)],
        "top_venues": [{"venue": k, "shows": v} for k, v in venues.most_common(15)],
        "top_cities": [{"city": k, "shows": v} for k, v in cities.most_common(15)],
        "recent": [_public(c) for c in recent],
    }


def find_setlist(state_path, concert):
    """Look up a show in the sync_setlists.py cache; graceful when absent."""
    if not concert:
        raise ValueError("concert is required: pass a show from search_concerts")
    try:
        with open(state_path, encoding="utf-8") as f:
            state = json.load(f)
    except (OSError, ValueError):
        return {"found": False, "note": "no setlist cache (data/setlists.json) available"}
    shows = state.get("shows") or {}
    keys = [concert.get("url", ""), ""]
    if concert.get("date"):
        keys[1] = "{}|{}|{}".format(concert["date"], " / ".join(concert.get("bands") or []),
                                     concert.get("venue", ""))
    for key in keys:
        entry = shows.get(key) if key else None
        if entry:
            return {"found": True, "concert": _public(concert) if "_d" in concert else concert,
                    "sets": entry.get("sets") or []}
    return {"found": False, "note": "no setlist cached for this show"}


TOOLS = [
    {"name": "search_concerts",
     "description": "Search the concert history by artist, venue, city, year, status or free text.",
     "inputSchema": {"type": "object", "properties": {
         "query": {"type": "string", "description": "Free text matched against bands, venue, city and concert name"},
         "artist": {"type": "string"}, "venue": {"type": "string"}, "city": {"type": "string"},
         "year": {"type": "integer"}, "status": {"type": "string", "description": "e.g. Past, Upcoming, Cancelled"},
         "limit": {"type": "integer", "default": 50}, "offset": {"type": "integer", "default": 0}}}},
    {"name": "concert_stats",
     "description": "All-time totals: shows per year, most-seen artists/venues/cities, most recent shows.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "upcoming_concerts",
     "description": "Shows dated today or later, soonest first.",
     "inputSchema": {"type": "object", "properties": {
         "limit": {"type": "integer", "default": 12}}}},
    {"name": "get_setlist",
     "description": "Setlist (songs per set) for one show, from the setlist cache when available. "
                    "Pass a concert object returned by search_concerts.",
     "inputSchema": {"type": "object", "properties": {
         "concert": {"type": "object"}}, "required": ["concert"]}},
]

RESOURCES = [
    {"uri": "concerts://stats", "name": "Concert stats", "mimeType": "application/json"},
    {"uri": "concerts://recent", "name": "10 most recent shows", "mimeType": "application/json"},
    {"uri": "concerts://upcoming", "name": "Upcoming shows", "mimeType": "application/json"},
]


class Context:
    def __init__(self, csv_path=None, state_path=None, today=None):
        self.csv_path = csv_path or default_csv_path()
        self.state_path = state_path or os.path.join(ROOT, "data", "setlists.json")
        self.today = today or date.today()
        self._concerts = None

    @property
    def concerts(self):
        if self._concerts is None:
            self._concerts = load_concerts(self.csv_path)
        return self._concerts

    def call_tool(self, name, args):
        args = args or {}
        if name == "search_concerts":
            return search_concerts(self.concerts, **{k: args[k] for k in
                ("query", "artist", "venue", "city", "year", "status", "limit", "offset") if k in args})
        if name == "concert_stats":
            return concert_stats(self.concerts, self.today)
        if name == "upcoming_concerts":
            return upcoming_concerts(self.concerts, self.today, limit=args.get("limit", 12))
        if name == "get_setlist":
            return find_setlist(self.state_path, args.get("concert"))
        raise KeyError(name)

    def read_resource(self, uri):
        if uri == "concerts://stats":
            return concert_stats(self.concerts, self.today)
        if uri == "concerts://recent":
            return {"concerts": concert_stats(self.concerts, self.today)["recent"]}
        if uri == "concerts://upcoming":
            return upcoming_concerts(self.concerts, self.today)
        raise KeyError(uri)


def _ok(msg_id, result):
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def _err(msg_id, code, message):
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}}


def handle_message(msg, ctx=None):
    """One JSON-RPC request -> response dict, or None for notifications."""
    ctx = ctx or Context()
    msg_id = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if msg_id is None:
        return None  # notification (e.g. notifications/initialized): no reply
    try:
        if method == "initialize":
            version = params.get("protocolVersion")
            return _ok(msg_id, {
                "protocolVersion": version if isinstance(version, str) else FALLBACK_PROTOCOL,
                "capabilities": {"tools": {}, "resources": {}},
                "serverInfo": SERVER_INFO})
        if method == "ping":
            return _ok(msg_id, {})
        if method == "tools/list":
            return _ok(msg_id, {"tools": TOOLS})
        if method == "tools/call":
            try:
                result = ctx.call_tool(params.get("name"), params.get("arguments"))
            except (KeyError, ValueError, TypeError) as e:
                return _ok(msg_id, {"isError": True, "content": [
                    {"type": "text", "text": "error: {}".format(e)}]})
            return _ok(msg_id, {"content": [
                {"type": "text", "text": json.dumps(result, ensure_ascii=False)}]})
        if method == "resources/list":
            return _ok(msg_id, {"resources": RESOURCES})
        if method == "resources/read":
            uri = params.get("uri", "")
            try:
                data = ctx.read_resource(uri)
            except KeyError:
                return _err(msg_id, -32002, "resource not found: {}".format(uri))
            return _ok(msg_id, {"contents": [{"uri": uri, "mimeType": "application/json",
                                               "text": json.dumps(data, ensure_ascii=False)}]})
        if method == "prompts/list":
            return _ok(msg_id, {"prompts": []})
    except Exception as e:  # never die on one bad message
        return _err(msg_id, -32603, "internal error: {}".format(e))
    return _err(msg_id, -32601, "method not found: {}".format(method))


def main(stdin=None, stdout=None):
    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    ctx = Context()
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        response = handle_message(msg, ctx)
        if response is not None:
            stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            stdout.flush()


if __name__ == "__main__":
    main()
