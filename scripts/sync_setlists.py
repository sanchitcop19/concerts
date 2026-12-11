#!/usr/bin/env python3
"""Turn every past show in data/concerts.csv into a Spotify playlist of what was actually played.

For each show:
  1. setlist.fm: find the setlist of each band seen, on the show's date(s).
  2. Spotify: match each song to a track, then create/refresh a private playlist named
         "2019-05-12 · Artist / Opener @ Venue"
     The ISO date prefix means "Sort by: Alphabetical" in Your Library lists them oldest first.
  3. One extra playlist, "Concert Setlists · All Shows (oldest first)", holds every show's
     setlist back to back in chronological order.

Everything learnt is cached in data/setlists.json (setlists, song->track matches, playlist ids),
so a daily run only makes API calls for new shows or shows whose setlist hasn't appeared yet.
The cache is also distilled into data/setlist-stats.json for the dashboard ("Heard live");
`--stats-only` regenerates that file from the cache with no API calls.

Env (GitHub secrets): SETLISTFM_API_KEY, SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET,
SPOTIFY_REFRESH_TOKEN (get it once with scripts/spotify_auth.py).
Usage:  python3 scripts/sync_setlists.py [--dry-run | --stats-only]     Standard library only.
"""
import base64, csv, hashlib, json, os, re, sys, time, unicodedata, urllib.error, urllib.parse, urllib.request
from datetime import date, datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, "data", "concerts.csv")
STATE_PATH = os.path.join(ROOT, "data", "setlists.json")
STATS_PATH = os.path.join(ROOT, "data", "setlist-stats.json")
MASTER_NAME = "Concert Setlists · All Shows (oldest first)"
MAX_SETLIST_CALLS = int(os.environ.get("SETLISTFM_MAX_CALLS", "500"))  # setlist.fm allows 1440/day
RECHECK_FOUND_DAYS = 14    # setlists get corrected for a while after the show
RECHECK_MISSING_DAYS = 90  # keep looking this long for a setlist nobody has posted yet
RECHECK_EVERY_DAYS = 3
MAX_SPOTIFY_SEARCHES = int(os.environ.get("SPOTIFY_MAX_SEARCHES", "1500"))  # first run spreads over a few days
TODAY = date.today()


# ---------- pure helpers (unit tested) ----------
def parse_us_date(s):
    return datetime.strptime(s.strip(), "%m/%d/%Y").date() if s and s.strip() else None

def split_bands(s):
    return [b.strip() for b in (s or "").split(" / ") if b.strip()]

def show_dates(start, end):
    end = end if end and end >= start else start
    return [start + timedelta(days=i) for i in range((end - start).days + 1)][:7]

def load_shows(path=CSV_PATH):
    shows = []
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            start = parse_us_date(r.get("Start Date"))
            if not start or r.get("Status") != "Past" or start > TODAY:
                continue
            bands = split_bands(r.get("Bands Seen"))
            if not bands:
                continue
            key = r.get("URL") or f"{start}|{r.get('Bands Seen')}|{r.get('Venue')}"
            shows.append({"key": key, "start": start, "end": parse_us_date(r.get("End Date")),
                          "bands": bands, "venue": (r.get("Venue") or "").strip(),
                          "name": (r.get("Concert Name") or "").strip()})
    shows.sort(key=lambda s: (s["start"], s["key"]))
    return shows

def norm(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", s)
    s = re.sub(r"\s-\s.*$", " ", s)  # "Song - Remastered 2011"
    s = s.replace("&", "and")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()

def playlist_name(show):
    title = show["name"] or " / ".join(show["bands"])
    name = f"{show['start'].isoformat()} · {title}"
    if show["venue"]:
        name += f" @ {show['venue']}"
    return name if len(name) <= 100 else name[:99] + "…"

def _artist_name(value):
    """Artist given as {'name': str}, a plain string, or anything else -> stripped name or ''."""
    name = value.get("name") if isinstance(value, dict) else value
    return name.strip() if isinstance(name, str) else ""

def songs_from_setlist(sl):
    """setlist.fm setlist JSON -> [{'name','artist'}] in played order, skipping tape/intro music.

    Tolerant of malformed shapes: a non-dict setlist yields [], non-string song
    names are skipped, only a literal `tape is True` is tape music (the string
    "false" is not), and `cover` may be {'name': str} or a plain string. Artist
    resolution is the setlist artist, falling back to a song artist, then a
    per-set artist, then "" — so artist=None never crashes.
    """
    if not isinstance(sl, dict):
        return []
    out = []
    setlist_artist = _artist_name(sl.get("artist"))
    sets_obj = sl.get("sets")
    set_list = sets_obj.get("set") if isinstance(sets_obj, dict) else []
    if not isinstance(set_list, (list, tuple)):
        set_list = []
    for st in set_list:
        if not isinstance(st, dict):
            continue
        song_list = st.get("song")
        if not isinstance(song_list, (list, tuple)):
            continue
        set_artist = _artist_name(st.get("artist"))
        for song in song_list:
            if not isinstance(song, dict):
                continue
            raw_name = song.get("name")
            if not isinstance(raw_name, str):
                continue
            name = raw_name.strip()
            if not name or song.get("tape") is True or name.startswith("@"):
                continue
            cover_raw = song.get("cover")
            if isinstance(cover_raw, dict):
                cover_raw = cover_raw.get("name")
            cover = cover_raw.strip() if isinstance(cover_raw, str) and cover_raw.strip() else None
            artist = setlist_artist or _artist_name(song.get("artist")) or set_artist
            out.append({"name": name, "artist": artist, **({"cover": cover} if cover else {})})
    return out

def pick_setlist(results, band, dates):
    """Best setlist.fm result for this band on one of these dates (prefers exact name, most songs).

    A non-list `results` (None included) yields None.
    """
    if not isinstance(results, list):
        return None
    want = {d.strftime("%d-%m-%Y") for d in dates}
    cands = [s for s in results if isinstance(s, dict) and s.get("eventDate") in want]
    exact = [s for s in cands if norm(_artist_name(s.get("artist"))) == norm(band)]
    cands = exact or cands
    return max(cands, key=lambda s: len(songs_from_setlist(s)), default=None)

def pick_track(items, song, artist):
    """First Spotify result whose title and artist both match; else first with a matching artist."""
    ns, na = norm(song), norm(artist)
    def artists(t): return [norm(a.get("name")) for a in t.get("artists", [])]
    for t in items:
        if norm(t.get("name")) == ns and na in artists(t):
            return t["uri"]
    for t in items:
        if na in artists(t) and (ns in norm(t.get("name")) or norm(t.get("name")) in ns):
            return t["uri"]
    return None

def needs_check(entry, show_start, today=TODAY):
    if not entry or "checked" not in entry:
        return True
    age = (today - show_start).days
    since = (today - date.fromisoformat(entry["checked"])).days
    found = any(s.get("songs") for s in entry.get("sets", []))
    limit = RECHECK_FOUND_DAYS if found else RECHECK_MISSING_DAYS
    return age <= limit and since >= RECHECK_EVERY_DAYS

def track_key(song):
    return f"{norm(song['artist'])}|{norm(song['name'])}"

def _iso_date(value):
    """Single stats date coercion -> date, else None.

    Accepts date/datetime objects (a datetime becomes its .date()) and
    strings: surrounding whitespace is stripped and a datetime string is
    truncated at "T" to its date part before the strict ISO parse. Any
    other type, or an unparseable string, is None (undated).
    """
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if not isinstance(value, str):
        return None
    value = value.strip().partition("T")[0]
    if not value:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None

# Stats-only identity (build_setlist_stats aggregation). Deliberately separate
# from track_key/norm, which Spotify matching (pick_track) keeps using unchanged.
_STATS_TRANSLATE = str.maketrans({
    "Æ": "AE", "æ": "ae", "Œ": "OE", "œ": "oe", "ß": "ss", "ẞ": "SS",
    "Ø": "O", "ø": "o", "Ð": "D", "ð": "d", "Þ": "Th", "þ": "th",
    "Ł": "L", "ł": "l", "Đ": "D", "đ": "d",
    "Ĳ": "IJ", "ĳ": "ij", "Ħ": "H", "ħ": "h", "Ŧ": "T", "ŧ": "t",
    "Ŋ": "N", "ŋ": "n", "ı": "i",
})

def _stats_base(s):
    """Translate-map, then NFKD ascii-fold and lower-case; non-strings -> "".

    Letters with no map entry above and no NFKD decomposition to ASCII are
    dropped by encode("ascii", "ignore") rather than transliterated.
    """
    if not isinstance(s, str):
        return ""
    s = s.translate(_STATS_TRANSLATE)  # ligatures NFKD does not decompose (Æ -> AE)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return s.replace("&", " and ")  # pad & first, so "A&B" == "A & B" == "a and b"

def _stats_title_norm(name):
    """Stats title identity: feat segments removed, every other token preserved.

    Parenthetical/bracketed feat segments ("Song (feat. B)") are dropped, so
    they converge with the bare title. Bare feat segments ("Song feat. B")
    are dropped only when a non-empty alphanumeric prefix precedes them —
    a leading "Featuring ..." is title text, not a credit, so "Featuring
    You" and "Featuring Me" stay distinct and non-empty (and if removal
    would empty the title entirely, the unmodified tokenised title is used
    instead). Bare removal runs up to the next '(' or '[', a " - " dash
    suffix, or the end of the title, so "Song feat. B - Acoustic" keeps
    "acoustic", matching the bracketed "(Acoustic)" case. A standalone
    "pt" token (after tokenisation, so "Pt." included) is rewritten to
    "part" — "Pt. 2" and "Part 2" converge, while "pt" inside a larger
    token is untouched. All other parenthetical, bracketed and dash-suffix
    content is preserved as tokens — "(Part 1)" vs "(Part 2)" and
    "(Acoustic)" vs "(Live)" are distinct songs.
    """
    def tokens(text):
        return ["part" if tok == "pt" else tok
                for tok in re.sub(r"[^a-z0-9]+", " ", text).split()]

    s = _stats_base(name)
    unmodified = " ".join(tokens(s))
    s = re.sub(r"[\(\[]\s*(?:featuring|feat\.?|ft\.?)\b[^)\]]*[\)\]]", " ", s)
    # Bare feat: captured prefix must contain an alphanumeric token (group 1
    # is kept verbatim); the dropped segment stops before a " - " suffix.
    s = re.sub(r"([^\n]*?[a-z0-9][^\n]*?)\b(?:featuring|feat\.?|ft\.?)\b"
               r"(?:(?!\s-\s)[^\(\[])*", r"\1", s)
    return " ".join(tokens(s)) or unmodified

def _stats_artist_norm(artist):
    """Stats artist identity: ascii-folded tokens, & padded, leading 'the ' stripped."""
    tokens = re.sub(r"[^a-z0-9]+", " ", _stats_base(artist)).split()
    if len(tokens) > 1 and tokens[0] == "the":
        tokens = tokens[1:]
    return " ".join(tokens)

def stats_key(artist, name):
    """Aggregation key for build_setlist_stats only; track_key is unchanged for Spotify."""
    return f"{_stats_artist_norm(artist)}|{_stats_title_norm(name)}"

def show_uris(entry, tracks):
    return [tracks[track_key(s)] for st in entry.get("sets", []) for s in st.get("songs", [])
            if tracks.get(track_key(s))]

def digest(name, uris):
    return hashlib.sha1((name + "\n" + "\n".join(uris)).encode()).hexdigest()[:16]

TOP_SONGS_LIMIT = 10
RAREST_LIMIT = 20
DROUGHTS_LIMIT = 20
LONGEST_GAPS_LIMIT = 20

def build_setlist_stats(state, shows=None):
    """Distil cached state (data/setlists.json) + load_shows() output into dashboard stats.

    Pure: no I/O, no API calls, and tolerant of missing/empty/malformed state: a
    non-dict `state` (or non-dict state["shows"]) yields empty stats, a non-list
    `shows` is ignored and non-dict shows entries are skipped, and entries with
    non-string keys are skipped.
    A song's "count" is the number of distinct shows it was heard at ("plays" counts
    every occurrence, e.g. a reprise); there is deliberately no duplicate "show_count".
    Pseudo-entries ("@Tape"/"@Info"-style names, or `tape is True` — the string
    "false" does not count) are not songs and are excluded from every count. A song
    whose name is not a string, whose artist is present but not a string, or which
    has no usable artist anywhere (song artist missing/whitespace-only falls back
    to the stripped set artist) is skipped entirely — from per-show sets and from
    every aggregate alike. Entry dates and the `shows` fallback date are both
    coerced by the single _iso_date helper at this boundary (strings are
    stripped, datetime strings are truncated at "T" to the date part, and
    date/datetime objects are accepted via .date()): an invalid or absent
    date becomes undated ("" internally, null in output), so dates,
    first_heard/last_heard, debut and last are derived only from valid dates.
    Entries sort chronologically for dated entries, undated first. The emitted
    shape and "version" are unchanged (version stays 1 and pre-existing keys
    keep their names), but aggregation semantics changed in the ways the NOTE
    below enumerates.
    Aggregation identity is stats-specific (stats_key; track_key/norm and hence
    Spotify matching are unchanged): names/artists are ascii-folded (NFKD, plus
    ligature mapping such as Æ->AE that NFKD alone misses), "&" is padded to
    " and " before tokenising ("A&B" == "A & B"), a leading "the " is stripped
    from the artist, and feat segments are removed from titles — parenthetical/
    bracketed ("Song (feat. B)") and bare ("Song feat. B", only with a
    non-empty title prefix before the feat marker and up to the next "(" or
    "[" or " - " dash suffix or end of title, so a leading "Featuring ..."
    is kept as title text and "Song feat. B - Acoustic" keeps "acoustic") —
    so those forms converge with the bare title. Every other token is
    preserved, including other parenthetical/bracketed and dash-suffix
    content: "(Part 1)" vs "(Part 2)" and "(Acoustic)" vs "(Live)" are
    distinct songs, while a standalone "pt" token is rewritten to "part" so
    "Pt. 2" and "Part 2" converge. NOTE: this changes
    aggregation semantics under version=1 (some variants now merge, some now
    split relative to track_key); the emitted shape is unchanged. Display
    name/artist casing prefers the first dated occurrence when one exists
    (undated entries sort first but do not set canonical casing); per-show
    "debuts" use the raw name as played at the debut show.
    Emitted shape:
      shows: {show_key: {"date", "id" (URL slug, for the dashboard),
                         "sets": [{"artist", "songs": [names]}], "debuts": [names first heard here, as played]}}
      songs: [{name, artist, count, plays, dates, first_heard, last_heard, max_gap_days,
               debut_show: {key, date}, last_show: {key, date}}]
             sorted most-heard first; "cover_artist" is present only when the cached song
             carries cover info naming a different artist (see songs_from_setlist).
             "last_heard"/"last_show" mirror "first_heard"/"debut_show": last_heard is
             null when the song has no dated occurrence, and last_show prefers the most
             recent dated show, falling back to the last show overall (date null).
             "max_gap_days" is the largest gap in days between consecutive distinct
             hearing dates (see longest_gaps below), and null when the song has fewer
             than 2 distinct dated hearing dates.
      covers: the subset of songs with "cover_artist", most-heard first
      most_heard: top TOP_SONGS_LIMIT of songs
      most_heard_by_artist: {artist: {"count", "songs": [names tied at that artist's max]}}
             grouped by stats-norm artist, keyed by its first-seen display casing
             (first dated occurrence's casing when one exists, else first seen)
      rarest_witness: songs heard at exactly 1 show, latest first_heard first, then
             song name, then artist (both ascending), capped at RAREST_LIMIT
      droughts: songs heard at >= 2 distinct shows with a dated last occurrence, longest
             drought first (then song name, then artist), capped at DROUGHTS_LIMIT; each
             entry is {song, artist, last_heard, days_since, count}. "days_since" is
             measured to the dataset anchor: the maximum of (a) the dates of shows
             actually counted in the output (per-show entries with at least one
             counted song; an entry's date is its validated state date, or its
             `shows` fallback when it has no valid date) and (b) `shows`-argument
             dates only for keys NOT present in state — so a ghost show present
             only in `shows` can anchor, while pseudo-only/empty-sets state
             entries and a `shows` date conflicting with a present state key
             cannot skew the anchor. Never the wall clock, so regenerating
             `--stats-only` from the same cache is deterministic. Songs with no dated
             occurrence are excluded (a drought cannot be computed honestly for them).
      longest_gaps: songs with >= 2 distinct hearing dates, largest gap between
             consecutive distinct hearing dates first (then song name, then artist —
             both case-insensitive, matching the `songs`/`droughts` sorts), capped at
             LONGEST_GAPS_LIMIT; each entry is {song, artist, gap_days, from_date,
             to_date, count} for that song's maximum gap, where "count" is the song's
             distinct-show count (as in `droughts`). Gap semantics: only distinct
             dated hearing dates are considered — undated occurrences are excluded
             exactly as in `droughts`, and multiple plays (or shows) on the same date
             count once per date, so a same-day repeat never creates a 0-day gap nor
             splits one. If a song's maximum gap occurs more than once, the earliest
             gap wins (first maximum in chronological order). Derived solely from the
             input dates — never the wall clock — so output is deterministic.
      totals: {shows_with_setlists, distinct_songs, song_plays, distinct_covers,
               songs_heard_twice_plus}; distinct_covers counts distinct
              (stats title, stats cover-artist) pairs, so the same cover
              performed by different artists counts once
    """
    if not isinstance(state, dict):
        state = {}
    state_shows = state.get("shows")
    if not isinstance(state_shows, dict):
        state_shows = {}
    # Keys present in state (even malformed entries) block a `shows` date from
    # anchoring as a ghost below; see the drought-anchor computation.
    state_present_keys = {k for k in state_shows if isinstance(k, str)}

    dates_by_key = {}
    for show in shows if isinstance(shows, (list, tuple)) else []:
        if not isinstance(show, dict):
            continue
        key = show.get("key")
        if not isinstance(key, str) or not key:
            continue
        for candidate in (show.get("start"), show.get("date")):
            parsed = _iso_date(candidate)  # single coercion, same as entry dates below
            if parsed is not None:
                dates_by_key[key] = parsed.isoformat()
                break
    entries = []
    for key, entry in state_shows.items():
        if not isinstance(key, str) or not isinstance(entry, dict):
            continue
        parsed = _iso_date(entry.get("date"))  # invalid => undated (or shows fallback)
        date_iso = parsed.isoformat() if parsed is not None else dates_by_key.get(key) or ""
        entries.append((date_iso, key, entry))
    entries.sort(key=lambda x: (x[0], x[1]))  # chronological (undated first), then key

    def _max_gap(dates):
        # (gap_days, from_date, to_date) for the largest gap between consecutive
        # distinct dates in `dates` (already the sorted distinct set for a song),
        # or None when fewer than 2 dates parse. Strict ">" keeps the earliest gap
        # when the maximum ties. Unparseable dates are skipped, as in droughts.
        best = prev = None
        for iso in dates:
            d = _iso_date(iso)
            if d is None:
                continue
            if prev is not None:
                gap = (d - prev[0]).days
                if best is None or gap > best[0]:
                    best = (gap, prev[1], iso)
            prev = (d, iso)
        return best

    per_show, agg = {}, {}
    debut_order, debut_seen = {}, {}
    artist_display = {}  # stats artist norm -> (display casing, seen dated?)
    for date_iso, key, entry in entries:
        sets_out = []
        raw_sets = entry.get("sets")
        if not isinstance(raw_sets, (list, tuple)):
            raw_sets = []
        for st in raw_sets:
            if not isinstance(st, dict):
                continue
            raw_set_artist = st.get("artist")
            set_artist = raw_set_artist.strip() if isinstance(raw_set_artist, str) else ""
            names = []
            raw_songs = st.get("songs")
            if not isinstance(raw_songs, (list, tuple)):
                raw_songs = []
            for song in raw_songs:
                if not isinstance(song, dict):
                    continue
                raw_name = song.get("name")
                if not isinstance(raw_name, str):
                    continue
                name = raw_name.strip()
                if not name or song.get("tape") is True or name.startswith("@"):
                    continue
                raw_artist = song.get("artist")
                if raw_artist is not None and not isinstance(raw_artist, str):
                    continue  # non-string artist: skip the song entirely (never crash)
                artist = raw_artist.strip() if isinstance(raw_artist, str) else ""
                if not artist:
                    artist = set_artist  # whitespace/missing song artist -> stripped set artist
                if not artist:
                    continue  # no usable artist anywhere: skip from per-show too (consistent)
                names.append(name)
                tk = stats_key(artist, name)
                anorm = _stats_artist_norm(artist)
                display = artist_display.get(anorm)
                if display is None:
                    artist_display[anorm] = (artist, bool(date_iso))
                elif not display[1] and date_iso:
                    artist_display[anorm] = (artist, True)  # prefer first dated casing
                rec = agg.get(tk)
                if rec is None:
                    rec = agg[tk] = {"name": name, "artist": artist, "debut_name": name,
                                     "show_keys": set(),
                                     "plays": 0, "dates": set(),
                                     "first_key": key, "first_date": date_iso or None,
                                     "first_dated_key": key if date_iso else None,
                                     "first_dated_date": date_iso or None,
                                     "last_key": key, "last_date": date_iso or None,
                                     "last_dated_key": key if date_iso else None,
                                     "last_dated_date": date_iso or None, "cover_artist": None}
                elif date_iso and rec["first_dated_key"] is None:
                    # Entries are chronological, so the first dated occurrence is the earliest dated one.
                    # Undated entries sort first, so adopt this occurrence's casing/raw name
                    # as canonical and as the name as played at the (dated) debut.
                    rec["first_dated_key"], rec["first_dated_date"] = key, date_iso
                    rec["name"], rec["artist"], rec["debut_name"] = name, artist, name
                rec["last_key"], rec["last_date"] = key, date_iso or None
                if date_iso:
                    # Chronological order: each dated occurrence supersedes the previous,
                    # so this ends as the most recent dated show (max date, then max key).
                    rec["last_dated_key"], rec["last_dated_date"] = key, date_iso
                rec["show_keys"].add(key)
                rec["plays"] += 1
                if date_iso:
                    rec["dates"].add(date_iso)
                seen = debut_seen.setdefault(key, set())
                if tk not in seen:
                    seen.add(tk)
                    debut_order.setdefault(key, []).append(tk)
                cover = song.get("cover")
                if isinstance(cover, dict):
                    cover = cover.get("name")
                if isinstance(cover, str) and not rec["cover_artist"]:
                    cover = cover.strip()
                    if cover and _stats_artist_norm(cover) != _stats_artist_norm(artist):
                        rec["cover_artist"] = cover
            if names:
                sets_out.append({"artist": set_artist, "songs": names})
        if sets_out:
            slug = key.rstrip("/").rsplit("/", 1)[-1] if isinstance(key, str) and "://" in key else None
            per_show[key] = {"date": date_iso or None, "id": slug, "sets": sets_out, "debuts": []}

    # Drought anchor: max(per-show counted dates, `shows` dates for keys NOT present
    # in state). Counted dates are exactly the dates emitted in per_show above, so
    # pseudo-only/empty entries (never counted) cannot anchor, and a conflicting
    # `shows` date for a present state key is ignored in favour of the state date.
    # A ghost key present only in `shows` still anchors (documented behaviour).
    # Never date.today(): the anchor is a property of the dataset.
    anchor_candidates = [p["date"] for p in per_show.values() if p["date"]]
    anchor_candidates += [iso for k, iso in dates_by_key.items() if k not in state_present_keys]
    anchor = max((_iso_date(iso) for iso in anchor_candidates if _iso_date(iso) is not None),
                 default=None)

    def debut_of(r):
        if r["first_dated_key"] is not None:
            return r["first_dated_key"], r["first_dated_date"]
        return r["first_key"], r["first_date"]

    def last_of(r):  # mirrors debut_of: prefer the most recent dated show
        if r["last_dated_key"] is not None:
            return r["last_dated_key"], r["last_dated_date"]
        return r["last_key"], r["last_date"]

    songs, debut_key_by_tk = [], {}
    for tk, r in agg.items():
        debut_key, debut_date = debut_of(r)
        last_key, last_date = last_of(r)
        debut_key_by_tk[tk] = debut_key
        song_dates = sorted(r["dates"])
        gap = _max_gap(song_dates)  # distinct dates only: same-day repeats count once
        song = {"name": r["name"], "artist": r["artist"], "count": len(r["show_keys"]),
                "plays": r["plays"], "dates": song_dates,
                "first_heard": song_dates[0] if song_dates else None,
                "last_heard": song_dates[-1] if song_dates else None,
                "max_gap_days": gap[0] if gap else None,
                "debut_show": {"key": debut_key, "date": debut_date},
                "last_show": {"key": last_key, "date": last_date}}
        if r["cover_artist"]:
            song["cover_artist"] = r["cover_artist"]
        songs.append(song)
    songs.sort(key=lambda x: (-x["count"], -x["plays"], x["name"].lower(), x["artist"].lower()))

    for show_key, played in debut_order.items():
        if show_key in per_show:
            # Raw name as played at the debut show (tracked per occurrence), not
            # necessarily the canonical aggregate name.
            per_show[show_key]["debuts"] = [agg[tk].get("debut_name", agg[tk]["name"]) for tk in played
                                            if debut_key_by_tk.get(tk) == show_key]
    covers = [song for song in songs if "cover_artist" in song]

    by_artist = {}
    for song in songs:
        by_artist.setdefault(_stats_artist_norm(song["artist"]), []).append(song)
    most_by_artist = {}
    for anorm in sorted(by_artist, key=lambda k: artist_display.get(k, (by_artist[k][0]["artist"],))[0].lower()):
        display_artist = artist_display.get(anorm, (by_artist[anorm][0]["artist"],))[0]
        best = max(s["count"] for s in by_artist[anorm])
        most_by_artist[display_artist] = {"count": best,
                                          "songs": [s["name"] for s in by_artist[anorm] if s["count"] == best]}

    # Latest first_heard first; within the same date, song then artist ascending.
    # Separate stable sorts so the date reversal does not reverse the tie-breaks.
    rarest = [s for s in songs if s["count"] == 1]
    rarest.sort(key=lambda x: (x["name"].lower(), x["artist"].lower()))
    rarest.sort(key=lambda x: (x["first_heard"] or ""), reverse=True)
    # Droughts: >= 2 distinct shows and a dated last occurrence (undated songs are
    # excluded — no honest days_since). Longest drought first; ties broken by song
    # name, then artist (both case-insensitive, matching the `songs` sort above).
    droughts = []
    if anchor is not None:
        for s in songs:
            if s["count"] < 2 or not s["last_heard"]:
                continue
            last = _iso_date(s["last_heard"])
            if last is None:
                continue
            droughts.append({"song": s["name"], "artist": s["artist"],
                             "last_heard": s["last_heard"],
                             "days_since": (anchor - last).days, "count": s["count"]})
        droughts.sort(key=lambda x: (-x["days_since"], x["song"].lower(), x["artist"].lower()))
        droughts = droughts[:DROUGHTS_LIMIT]
    # Longest gaps: >= 2 distinct hearing dates (undated excluded, same-day repeats
    # count once per date — see _max_gap). Largest gap first; ties broken by song
    # name, then artist (both case-insensitive, matching the sorts above).
    longest_gaps = []
    for song in songs:
        gap = _max_gap(song["dates"])
        if gap is None:
            continue
        longest_gaps.append({"song": song["name"], "artist": song["artist"],
                             "gap_days": gap[0], "from_date": gap[1], "to_date": gap[2],
                             "count": song["count"]})
    longest_gaps.sort(key=lambda x: (-x["gap_days"], x["song"].lower(), x["artist"].lower()))
    longest_gaps = longest_gaps[:LONGEST_GAPS_LIMIT]
    return {"version": 1, "shows": per_show, "songs": songs, "covers": covers,
            "most_heard": songs[:TOP_SONGS_LIMIT], "most_heard_by_artist": most_by_artist,
            "rarest_witness": rarest[:RAREST_LIMIT], "droughts": droughts,
            "longest_gaps": longest_gaps,
            "totals": {"shows_with_setlists": len(per_show), "distinct_songs": len(songs),
                       "song_plays": sum(s["plays"] for s in songs),
                       # Distinct (stats title, stats cover-artist) pairs: the same
                       # cover performed by two artists counts once.
                       "distinct_covers": len({stats_key(c["cover_artist"], c["name"]) for c in covers}),
                       "songs_heard_twice_plus": sum(1 for s in songs if s["count"] >= 2)}}


# ---------- HTTP ----------
def http(method, url, headers=None, body=None, form=None, tries=5):
    data = None
    headers = dict(headers or {})
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    for attempt in range(tries):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                wait = int(e.headers.get("Retry-After") or 0) or 2 ** attempt
                time.sleep(min(wait, 60))
                continue
            if e.code == 404:
                return 404, {}
            raise RuntimeError(f"{method} {url.split('?')[0]} -> {e.code}: {e.read()[:300]!r}")
    raise RuntimeError(f"{method} {url.split('?')[0]} kept failing")


class SetlistFM:
    def __init__(self, key):
        self.h = {"x-api-key": key, "Accept": "application/json", "User-Agent": "concerts-setlist-sync"}
        self.calls = 0

    def search(self, band, d):
        self.calls += 1
        time.sleep(0.6)  # API limit: 2 requests/second
        q = urllib.parse.urlencode({"artistName": band, "date": d.strftime("%d-%m-%Y")})
        _, j = http("GET", f"https://api.setlist.fm/rest/1.0/search/setlists?{q}", self.h)
        return j.get("setlist", []) or []


class Spotify:
    API = "https://api.spotify.com/v1"

    def __init__(self, cid, secret, refresh):
        auth = base64.b64encode(f"{cid}:{secret}".encode()).decode()
        _, j = http("POST", "https://accounts.spotify.com/api/token", {"Authorization": f"Basic {auth}"},
                    form={"grant_type": "refresh_token", "refresh_token": refresh})
        self.h = {"Authorization": f"Bearer {j['access_token']}"}

    def call(self, method, path, body=None):
        return http(method, self.API + path, self.h, body=body)

    def search_track(self, song, artist):
        for q in (f'track:"{song}" artist:"{artist}"', f"{song} {artist}"):
            _, j = self.call("GET", "/search?" + urllib.parse.urlencode({"q": q, "type": "track", "limit": 10}))
            uri = pick_track(j.get("tracks", {}).get("items", []), song, artist)
            if uri:
                return uri
        return None

    def create_playlist(self, name, desc):
        _, j = self.call("POST", "/me/playlists", {"name": name, "public": False, "description": desc})
        return j["id"]

    def update_details(self, pid, name, desc):
        return self.call("PUT", f"/playlists/{pid}", {"name": name, "description": desc})[0] != 404

    def replace_items(self, pid, uris):
        for kind in ("items", "tracks"):  # /items is current; /tracks is the older name
            status, _ = self.call("PUT", f"/playlists/{pid}/{kind}", {"uris": uris[:100]})
            if status == 404:
                continue
            for i in range(100, len(uris), 100):
                self.call("POST", f"/playlists/{pid}/{kind}", {"uris": uris[i:i + 100]})
            return True
        return False


# ---------- sync ----------
def load_state():
    try:
        with open(STATE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {"shows": {}, "tracks": {}, "playlists": {}}

def save_state(st):
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(st, f, indent=1, ensure_ascii=False, sort_keys=True)
        f.write("\n")

def save_setlist_stats(stats, path=STATS_PATH):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(stats, f, indent=1, ensure_ascii=False, sort_keys=True)
        f.write("\n")

def write_setlist_stats(state, shows=None, path=STATS_PATH):
    stats = build_setlist_stats(state, shows)
    save_setlist_stats(stats, path)
    return stats

def fetch_setlists(shows, state, sfm):
    for show in shows:
        entry = state["shows"].get(show["key"])
        if not needs_check(entry, show["start"]):
            continue
        dates = show_dates(show["start"], show["end"])
        if sfm.calls + len(show["bands"]) * len(dates) > MAX_SETLIST_CALLS:
            print(f"setlist.fm budget reached ({sfm.calls} calls); the rest continue next run.")
            return
        sets = []
        for band in show["bands"]:
            best = None
            for d in dates:
                best = pick_setlist(sfm.search(band, d), band, dates)
                if best:
                    break
            if best:
                sets.append({"artist": band, "setlist_id": best["id"], "url": best.get("url"),
                             "songs": songs_from_setlist(best)})
        state["shows"][show["key"]] = {"date": show["start"].isoformat(), "sets": sets,
                                      "checked": TODAY.isoformat()}
        print(f"{show['start']} {' / '.join(show['bands'])}: {sum(len(s['songs']) for s in sets)} songs")

def match_tracks(state, sp):
    searched = 0
    for entry in state["shows"].values():
        for st in entry.get("sets", []):
            for song in st.get("songs", []):
                k = track_key(song)
                if k in state["tracks"]:
                    continue
                if searched >= MAX_SPOTIFY_SEARCHES:
                    print("Spotify search budget reached; the rest continue next run.")
                    return
                searched += 1
                uri = sp.search_track(song["name"], song["artist"])
                if not uri and song.get("cover"):
                    uri = sp.search_track(song["name"], song["cover"])
                state["tracks"][k] = uri

def sync_playlist(sp, state, key, name, desc, uris):
    pl = state["playlists"].get(key, {})
    h = digest(name + desc, uris)
    if pl.get("hash") == h:
        return
    pid = pl.get("id")
    if not pid or not sp.update_details(pid, name, desc):
        pid = sp.create_playlist(name, desc)
    sp.replace_items(pid, uris)
    state["playlists"][key] = {"id": pid, "hash": h}
    print(f"playlist ✓ {name} ({len(uris)} tracks)")

def build_playlists(shows, state, sp):
    master = []
    for show in shows:  # oldest first, so creation order is chronological too
        entry = state["shows"].get(show["key"])
        if not entry:
            continue
        uris = show_uris(entry, state["tracks"])
        if not uris:
            continue
        links = " ".join(s["url"] for s in entry["sets"] if s.get("url"))
        sync_playlist(sp, state, show["key"], playlist_name(show), f"Setlist via setlist.fm. {links}"[:300], uris)
        master += uris
    if master:
        sync_playlist(sp, state, "__master__", MASTER_NAME,
                      "Every show's setlist, oldest first. Auto-updated daily.", master[:10000])

def main():
    dry = "--dry-run" in sys.argv
    if "--stats-only" in sys.argv:  # regenerate the dashboard stats from cache; no API calls
        try:
            shows = load_shows()
        except FileNotFoundError:
            shows = []
        write_setlist_stats(load_state(), shows)
        return 0
    need = ["SETLISTFM_API_KEY", "SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET", "SPOTIFY_REFRESH_TOKEN"]
    missing = [n for n in need if not os.environ.get(n)]
    if missing:
        print(f"::warning::Missing secrets: {', '.join(missing)}. Skipping setlist sync.")
        return 0
    shows, state = load_shows(), load_state()
    try:
        fetch_setlists(shows, state, SetlistFM(os.environ["SETLISTFM_API_KEY"]))
        if dry:
            return 0
        sp = Spotify(os.environ["SPOTIFY_CLIENT_ID"], os.environ["SPOTIFY_CLIENT_SECRET"],
                     os.environ["SPOTIFY_REFRESH_TOKEN"])
        match_tracks(state, sp)
        build_playlists(shows, state, sp)
    finally:
        if not dry:
            save_state(state)  # keep partial progress even if a later step fails
            write_setlist_stats(state, shows)
    return 0

if __name__ == "__main__":
    sys.exit(main())
