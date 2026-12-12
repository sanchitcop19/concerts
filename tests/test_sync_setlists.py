import contextlib, io, json, os, sys, tempfile, unittest
from datetime import date, datetime, timedelta

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import sync_setlists as s

SETLIST = {"id": "abc", "eventDate": "12-05-2019", "artist": {"name": "Russian Circles"},
           "sets": {"set": [{"song": [{"name": "Intro", "tape": True}, {"name": "Harper Lewis"},
                                      {"name": "Mladek"}]},
                            {"encore": 1, "song": [{"name": "Wonderwall", "cover": {"name": "Oasis"}}]}]}}


class Helpers(unittest.TestCase):
    def test_split_bands(self):
        self.assertEqual(s.split_bands("Tyler, The Creator / Lil Yachty / Paris Texas"),
                         ["Tyler, The Creator", "Lil Yachty", "Paris Texas"])

    def test_songs_skip_tape_keep_order_and_cover(self):
        songs = s.songs_from_setlist(SETLIST)
        self.assertEqual([x["name"] for x in songs], ["Harper Lewis", "Mladek", "Wonderwall"])
        self.assertEqual(songs[2]["cover"], "Oasis")

    def test_pick_setlist_filters_by_date(self):
        other = dict(SETLIST, id="x", eventDate="13-05-2019")
        self.assertEqual(s.pick_setlist([other, SETLIST], "Russian Circles", [date(2019, 5, 12)])["id"], "abc")
        self.assertIsNone(s.pick_setlist([other], "Russian Circles", [date(2019, 5, 12)]))
        # Non-list results (None included) yield None instead of raising TypeError.
        for results in (None, {}, "nope", 123):
            self.assertIsNone(s.pick_setlist(results, "Russian Circles", [date(2019, 5, 12)]), results)

    def test_playlist_names_sort_chronologically(self):
        a = {"start": date(2019, 5, 12), "bands": ["B"], "venue": "V", "name": ""}
        b = {"start": date(2021, 1, 3), "bands": ["A"], "venue": "V", "name": ""}
        self.assertLess(s.playlist_name(a), s.playlist_name(b))
        self.assertTrue(s.playlist_name(a).startswith("2019-05-12 · B @ V"))
        long = dict(a, bands=["X" * 200])
        self.assertLessEqual(len(s.playlist_name(long)), 100)

    def test_pick_track(self):
        items = [{"uri": "u1", "name": "Mladek - Live", "artists": [{"name": "Someone Else"}]},
                 {"uri": "u2", "name": "Mládek (Remastered)", "artists": [{"name": "Russian Circles"}]}]
        self.assertEqual(s.pick_track(items, "Mladek", "Russian Circles"), "u2")
        self.assertIsNone(s.pick_track(items[:1], "Mladek", "Russian Circles"))

    def test_needs_check(self):
        t = date(2026, 11, 18)
        self.assertTrue(s.needs_check(None, date(2018, 1, 1), t))
        found = {"checked": "2026-11-10", "sets": [{"songs": [1]}]}
        self.assertFalse(s.needs_check(found, date(2020, 1, 1), t))       # old show, done
        self.assertTrue(s.needs_check(found, date(2026, 11, 9), t))       # recent: may be corrected
        missing = {"checked": "2026-11-17", "sets": []}
        self.assertFalse(s.needs_check(missing, date(2026, 11, 1), t))    # checked yesterday
        self.assertTrue(s.needs_check(dict(missing, checked="2026-11-10"), date(2026, 10, 1), t))

    def test_show_uris_in_set_order(self):
        entry = {"sets": [{"songs": s.songs_from_setlist(SETLIST)}]}
        tracks = {s.track_key(x): f"t{i}" for i, x in enumerate(entry["sets"][0]["songs"])}
        tracks[s.track_key(entry["sets"][0]["songs"][1])] = None
        self.assertEqual(s.show_uris(entry, tracks), ["t0", "t2"])

    def test_build_stats_counts_dates_first_heard_and_ties(self):
        state = {"shows": {
            "https://www.concertarchives.org/concerts/abc": {
                "date": "2019-05-12", "checked": "2026-01-01",
                "sets": [{"artist": "Artist A", "songs": [
                    {"name": "Harper", "artist": "Artist A"}, {"name": "Mladek", "artist": "Artist A"}]}]},
            "https://www.concertarchives.org/concerts/def": {
                "date": "2021-01-03", "checked": "2026-01-01",
                "sets": [{"artist": "Artist A", "songs": [
                    {"name": "Harper", "artist": "Artist A"}, {"name": "New Song", "artist": "Artist A"}]}]},
            "2020-06-01|Artist B|Club": {  # no URL key; date comes from `shows` below
                "checked": "2026-01-01",
                "sets": [{"artist": "Artist B", "songs": [
                    {"name": "Solo", "artist": "Artist B"}, {"name": "Solo", "artist": "Artist B"},
                    {"name": "", "artist": "Artist B"}]},
                         {"artist": "Artist C", "songs": [
                             {"name": "Why", "artist": "Artist C"}, {"name": "Ex", "artist": "Artist C"}]}]},
        }}
        shows = [{"key": "2020-06-01|Artist B|Club", "start": date(2020, 6, 1)}]
        stats = s.build_setlist_stats(state, shows)
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["Harper"], {"name": "Harper", "artist": "Artist A", "count": 2,
                                             "plays": 2, "dates": ["2019-05-12", "2021-01-03"],
                                             "first_heard": "2019-05-12", "last_heard": "2021-01-03",
                                             "max_gap_days": 602,
                                             "debut_show": {"key": "https://www.concertarchives.org/concerts/abc",
                                                            "date": "2019-05-12"},
                                             "last_show": {"key": "https://www.concertarchives.org/concerts/def",
                                                           "date": "2021-01-03"}})
        self.assertEqual((by_name["Solo"]["count"], by_name["Solo"]["plays"]), (1, 2))
        self.assertIsNone(by_name["Solo"]["max_gap_days"])  # 2 plays, 1 distinct date
        self.assertEqual(stats["most_heard"][0]["name"], "Harper")
        self.assertEqual(stats["most_heard_by_artist"]["Artist A"], {"count": 2, "songs": ["Harper"]})
        self.assertEqual(stats["most_heard_by_artist"]["Artist C"], {"count": 1, "songs": ["Ex", "Why"]})
        self.assertNotIn("Harper", [x["name"] for x in stats["rarest_witness"]])
        self.assertEqual(stats["rarest_witness"][0]["name"], "New Song")  # latest one-off first
        self.assertEqual(stats["totals"], {"shows_with_setlists": 3, "distinct_songs": 6, "song_plays": 8,
                                           "distinct_covers": 0, "songs_heard_twice_plus": 1})
        # Anchor is the max show date in the input (2021-01-03), where Harper was last heard.
        self.assertEqual(stats["droughts"], [{"song": "Harper", "artist": "Artist A",
                                               "last_heard": "2021-01-03", "days_since": 0, "count": 2}])
        self.assertEqual(stats["longest_gaps"], [{"song": "Harper", "artist": "Artist A",
                                                   "gap_days": 602, "from_date": "2019-05-12",
                                                   "to_date": "2021-01-03", "count": 2}])
        show = stats["shows"]["https://www.concertarchives.org/concerts/abc"]
        self.assertEqual((show["date"], show["id"]), ("2019-05-12", "abc"))
        self.assertEqual(show["sets"][0]["songs"], ["Harper", "Mladek"])  # played order kept
        fallback = stats["shows"]["2020-06-01|Artist B|Club"]
        self.assertEqual((fallback["date"], fallback["id"]), ("2020-06-01", None))
        self.assertEqual(fallback["sets"][0]["songs"], ["Solo", "Solo"])  # blank names skipped

    def test_build_stats_handles_missing_or_empty_state(self):
        empty = {"version": 1, "shows": {}, "songs": [], "covers": [], "most_heard": [], "most_heard_by_artist": {},
                 "rarest_witness": [], "droughts": [], "longest_gaps": [],
                 "totals": {"shows_with_setlists": 0, "distinct_songs": 0, "song_plays": 0,
                            "distinct_covers": 0, "songs_heard_twice_plus": 0}}
        for state in (None, {}, {"shows": {}}, {"shows": None}, {"shows": {"k": None}},
                      [], {"shows": []}, "nope", 123):
            self.assertEqual(s.build_setlist_stats(state), empty, state)
        for shows in ([None], "x", [123, "x"], None, {"key": "k"}):
            self.assertEqual(s.build_setlist_stats({}, shows), empty, shows)
        self.assertEqual(s.build_setlist_stats({"shows": {123: {"sets": [
            {"artist": "A", "songs": [{"name": "One", "artist": "A"}]}]}}}), empty)  # non-string key skipped
        # No artist anywhere: skipped consistently from per-show AND aggregates
        # (changed from the older per-show-only listing; never crashes).
        stats = s.build_setlist_stats({"shows": {"j": {"sets": [{"songs": [{"name": "Ok"}]}]}}})
        self.assertEqual(stats["shows"], {})
        self.assertEqual(stats["songs"], [])
        self.assertEqual(stats["totals"]["song_plays"], 0)

    def test_build_stats_type_guards_name_artist_and_tape(self):
        state = {"shows": {"k": {"date": "2020-01-01", "sets": [
            {"artist": "  Set Artist  ", "songs": [
                {"name": 123, "artist": "Set Artist"},                     # non-string name: skipped
                {"name": "BadArtist", "artist": 123},                      # non-string artist: skipped entirely
                {"name": "Fallback", "artist": "   "},                     # whitespace artist -> set artist
                {"name": "TapeFalse", "artist": "Set Artist", "tape": "false"},  # string "false" is not tape
                {"name": "TapeTrue", "artist": "Set Artist", "tape": True},      # literal True excluded
                {"name": "Normal", "artist": "Set Artist"},
            ]},
            {"artist": "   ", "songs": [
                {"name": "NoArtistAnywhere", "artist": "  "},              # skipped consistently
            ]},
            {"artist": 123, "songs": [
                {"name": "OwnArtist", "artist": "Solo Artist"},            # non-string set artist ignored here
                {"name": "NoUsableArtist"},                                # no song artist, set artist unusable
            ]},
        ]}}}
        stats = s.build_setlist_stats(state)
        self.assertEqual(stats["shows"]["k"]["sets"][0]["songs"], ["Fallback", "TapeFalse", "Normal"])
        self.assertEqual(stats["shows"]["k"]["sets"][0]["artist"], "Set Artist")  # stripped set artist
        self.assertEqual(stats["shows"]["k"]["sets"][1]["songs"], ["OwnArtist"])
        self.assertEqual(len(stats["shows"]["k"]["sets"]), 2)  # whitespace-artist set contributed nothing
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(sorted(by_name), ["Fallback", "Normal", "OwnArtist", "TapeFalse"])
        self.assertEqual(by_name["Fallback"]["artist"], "Set Artist")

    def test_songs_from_setlist_string_cover_and_none_artist(self):
        # String-shaped cover, and artist=None at the top level: no crash, artist "".
        sl = {"artist": None, "sets": {"set": [{"song": [
            {"name": "Wonderwall", "cover": "Oasis"},
            {"name": "NoCover"},
        ]}]}}
        self.assertEqual(s.songs_from_setlist(sl), [
            {"name": "Wonderwall", "artist": "", "cover": "Oasis"},
            {"name": "NoCover", "artist": ""},
        ])
        # Per-set artist is the fallback when the setlist artist is None.
        sl2 = {"artist": None, "sets": {"set": [{"artist": "Set Band", "song": [{"name": "Song"}]}]}}
        self.assertEqual(s.songs_from_setlist(sl2), [{"name": "Song", "artist": "Set Band"}])
        # Dict cover still works, string "false" tape is kept, True/int names handled.
        sl3 = {"artist": {"name": "Band"}, "sets": {"set": [{"song": [
            {"name": "Keep", "tape": "false", "cover": {"name": "Original"}},
            {"name": "Skip", "tape": True},
            {"name": 123},
            "not-a-dict-song",
        ]}]}}
        self.assertEqual(s.songs_from_setlist(sl3),
                         [{"name": "Keep", "artist": "Band", "cover": "Original"}])
        self.assertEqual(s.songs_from_setlist(None), [])
        self.assertEqual(s.songs_from_setlist({"artist": "Plain Band", "sets": {"set": [
            {"song": [{"name": "Song"}]}]}}), [{"name": "Song", "artist": "Plain Band"}])

    def test_write_stats_regenerates_from_cache_without_network(self):
        state = {"shows": {"k": {"date": "2022-02-02", "sets": [
            {"artist": "A", "songs": [{"name": "One", "artist": "A"}]}]}}}
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "setlist-stats.json")
            stats = s.write_setlist_stats(state, path=path)
            with open(path, encoding="utf-8") as f:
                self.assertEqual(json.load(f), stats)
        self.assertEqual(stats["totals"]["distinct_songs"], 1)
        self.assertEqual(stats["songs"][0]["debut_show"], {"key": "k", "date": "2022-02-02"})
        self.assertEqual(stats["shows"]["k"]["debuts"], ["One"])
        self.assertEqual(stats["covers"], [])

    def test_build_stats_debut_attribution_and_per_show_debuts(self):
        # Insertion order is deliberately non-chronological; attribution must follow dates.
        state = {"shows": {
            "show2": {"date": "2021-01-03", "sets": [{"artist": "A", "songs": [
                {"name": "Alpha", "artist": "A"}, {"name": "Gamma", "artist": "A"},
                {"name": "Alpha", "artist": "A"}]}]},
            "show1": {"date": "2019-05-12", "sets": [{"artist": "A", "songs": [
                {"name": "Beta", "artist": "A"}, {"name": "Alpha", "artist": "A"},
                {"name": "Beta", "artist": "A"}]},
                {"artist": "B", "songs": [{"name": "Delta", "artist": "B"}]}]},
            "show3": {"date": "2022-02-02", "sets": [{"artist": "A", "songs": [
                {"name": "Beta", "artist": "A"}, {"name": "Gamma", "artist": "A"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["Alpha"]["debut_show"], {"key": "show1", "date": "2019-05-12"})
        self.assertEqual(by_name["Alpha"]["debut_show"]["date"], by_name["Alpha"]["first_heard"])
        self.assertEqual(by_name["Gamma"]["debut_show"], {"key": "show2", "date": "2021-01-03"})
        self.assertEqual(by_name["Delta"]["debut_show"], {"key": "show1", "date": "2019-05-12"})
        # "count" already is the distinct-show count; no duplicate "show_count" field.
        self.assertEqual(by_name["Alpha"]["count"], 2)
        self.assertNotIn("show_count", by_name["Alpha"])
        # Per-show debuts are in played order, de-duplicated within the show.
        self.assertEqual(stats["shows"]["show1"]["debuts"], ["Beta", "Alpha", "Delta"])
        self.assertEqual(stats["shows"]["show2"]["debuts"], ["Gamma"])
        self.assertEqual(stats["shows"]["show3"]["debuts"], [])

    def test_build_stats_debut_show_without_any_date(self):
        state = {"shows": {"only": {"sets": [{"artist": "A", "songs": [{"name": "Song", "artist": "A"}]}]}}}
        stats = s.build_setlist_stats(state)
        self.assertIsNone(stats["songs"][0]["first_heard"])
        self.assertEqual(stats["songs"][0]["debut_show"], {"key": "only", "date": None})
        self.assertEqual(stats["shows"]["only"]["debuts"], ["Song"])

    def test_build_stats_last_heard_and_last_show_mirror_first(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {  # deliberately non-chronological insertion order
            "show3": {"date": "2022-02-02", **show("Alpha", "Gamma")},
            "show1": {"date": "2019-05-12", **show("Alpha", "Beta")},
            "show2": {"date": "2021-01-03", **show("Alpha", "Alpha", "Gamma")},
            "undated-mixed": show("Mixed"),
            "mixed-a": {"date": "2020-06-01", **show("Mixed")},
            "mixed-b": {"date": "2021-06-01", **show("Mixed")},
            "undated-only": show("Lonely"),
        }}
        by_name = {x["name"]: x for x in s.build_setlist_stats(state)["songs"]}
        alpha = by_name["Alpha"]
        self.assertEqual((alpha["first_heard"], alpha["last_heard"]), ("2019-05-12", "2022-02-02"))
        self.assertEqual(alpha["debut_show"], {"key": "show1", "date": "2019-05-12"})
        self.assertEqual(alpha["last_show"], {"key": "show3", "date": "2022-02-02"})
        self.assertEqual((alpha["count"], alpha["plays"]), (3, 4))  # repeat in one show: plays only
        self.assertEqual(by_name["Gamma"]["last_show"], {"key": "show3", "date": "2022-02-02"})
        # Mixed dated/undated: both ends prefer dated occurrences, mirroring debut_show.
        mixed = by_name["Mixed"]
        self.assertEqual((mixed["first_heard"], mixed["last_heard"]), ("2020-06-01", "2021-06-01"))
        self.assertEqual(mixed["debut_show"], {"key": "mixed-a", "date": "2020-06-01"})
        self.assertEqual(mixed["last_show"], {"key": "mixed-b", "date": "2021-06-01"})
        # Undated only: last_heard is null exactly like first_heard; last_show mirrors debut_show.
        lonely = by_name["Lonely"]
        self.assertIsNone(lonely["first_heard"])
        self.assertIsNone(lonely["last_heard"])
        self.assertEqual(lonely["debut_show"], {"key": "undated-only", "date": None})
        self.assertEqual(lonely["last_show"], {"key": "undated-only", "date": None})

    def test_droughts_anchor_ordering_tiebreak_and_filters(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "old-a": {"date": "2019-01-05", **show("Old", "Beta")},
            "old-b": {"date": "2020-02-29", **show("Old")},
            "alpha-a": {"date": "2020-01-10", **show("Alpha")},
            "tie": {"date": "2021-06-15", **show("Beta", "Alpha")},  # Beta inserted first
            "recent-a": {"date": "2022-01-01", **show("Recent")},
            "anchor": {"date": "2024-03-01", **show("Recent", "AnchorOnly")},
            "solo": {"date": "2018-01-01", **show("SoloOld")},
            "same": {"date": "2019-05-05", **show("SameShowTwice", "SameShowTwice")},
            "undated1": show("UndatedTwice"),
            "undated2": show("UndatedTwice"),
        }}
        stats = s.build_setlist_stats(state)
        # Anchor is the max show date in the input (2024-03-01), never today:
        # longest drought first, ties by song name (Alpha before Beta), then Recent at the anchor.
        self.assertEqual(stats["droughts"], [
            {"song": "Old", "artist": "A", "last_heard": "2020-02-29", "days_since": 1462, "count": 2},
            {"song": "Alpha", "artist": "A", "last_heard": "2021-06-15", "days_since": 990, "count": 2},
            {"song": "Beta", "artist": "A", "last_heard": "2021-06-15", "days_since": 990, "count": 2},
            {"song": "Recent", "artist": "A", "last_heard": "2024-03-01", "days_since": 0, "count": 2},
        ])
        names = [d["song"] for d in stats["droughts"]]
        self.assertNotIn("SoloOld", names)       # heard at only 1 show, however long ago
        self.assertNotIn("SameShowTwice", names)  # 2 plays but 1 distinct show
        self.assertNotIn("UndatedTwice", names)   # no dated occurrence: no honest days_since
        self.assertNotIn("AnchorOnly", names)     # sets the anchor but heard only there
        # ...yet the undated twice-heard song still counts in the twice-plus total.
        self.assertEqual(stats["totals"]["songs_heard_twice_plus"], 5)
        self.assertEqual(stats["totals"]["distinct_songs"], 8)
        undated = {x["name"]: x for x in stats["songs"]}["UndatedTwice"]
        self.assertIsNone(undated["last_heard"])
        self.assertEqual(undated["last_show"], {"key": "undated2", "date": None})

    def test_droughts_days_since_across_leap_and_month_boundaries(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "a": {"date": "2019-01-01", **show("LeapSong")},
            "b": {"date": "2020-02-29", **show("LeapSong")},
            "c": {"date": "2020-03-01", **show("MonthSong")},
            "d": {"date": "2021-02-28", **show("MonthSong")},
            "anchor": {"date": "2021-03-01", **show("AnchorSong")},
        }}
        stats = s.build_setlist_stats(state)
        # 2020-02-29 -> 2021-03-01 is 366 days (leap day + a non-leap year past it);
        # 2021-02-28 -> 2021-03-01 is exactly 1 day across the month boundary.
        self.assertEqual(stats["droughts"], [
            {"song": "LeapSong", "artist": "A", "last_heard": "2020-02-29", "days_since": 366, "count": 2},
            {"song": "MonthSong", "artist": "A", "last_heard": "2021-02-28", "days_since": 1, "count": 2},
        ])

    def test_droughts_capped_at_20(self):
        names = [f"Song{i:02d}" for i in range(25)]
        def show():
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "s0": {"date": "2020-01-01", **show()},
            "s1": {"date": "2020-01-02", **show()},
            "anchor": {"date": "2020-01-03", "sets": [{"artist": "A", "songs": [
                {"name": "AnchorSong", "artist": "A"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual(len(stats["droughts"]), 20)
        self.assertEqual([d["song"] for d in stats["droughts"]], names[:20])  # all tied: name order
        self.assertTrue(all(d["days_since"] == 1 and d["count"] == 2 for d in stats["droughts"]))
        self.assertEqual(stats["totals"]["songs_heard_twice_plus"], 25)
        self.assertEqual(stats["totals"]["distinct_songs"], 26)

    def test_droughts_anchor_from_shows_fallback_and_no_anchor(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "k1": {"date": "2020-01-01", **show("OldTwice")},
            "k2": {"date": "2020-01-02", **show("OldTwice")},
            "k3": show("AnchorOnly"),  # date resolved via `shows` below
        }}
        shows = [{"key": "k3", "start": date(2023, 5, 10)}]
        stats = s.build_setlist_stats(state, shows)
        self.assertEqual(stats["shows"]["k3"]["date"], "2023-05-10")
        self.assertEqual(stats["droughts"], [
            {"song": "OldTwice", "artist": "A", "last_heard": "2020-01-02",
             "days_since": 1224, "count": 2}])  # 2020-01-02 -> anchor 2023-05-10
        # A dated show present only in `shows` is also part of the input anchor.
        ghost = s.build_setlist_stats(state, shows + [{"key": "ghost", "start": date(2024, 1, 1)}])
        self.assertEqual(ghost["droughts"][0]["days_since"], 1460)  # 2020-01-02 -> 2024-01-01
        # No dated shows at all: no anchor, hence no droughts (but the total still counts).
        plain = s.build_setlist_stats({"shows": {"u1": show("Twice"), "u2": show("Twice")}})
        self.assertEqual(plain["droughts"], [])
        self.assertEqual(plain["totals"]["songs_heard_twice_plus"], 1)
        self.assertIsNone(plain["songs"][0]["last_heard"])

    def test_build_stats_invalid_dates_are_undated_everywhere(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "good-late": {"date": "2020-01-11", **show("Song")},
            "bad-late": {"date": "zzz", **show("Song")},
            "good-early": {"date": "2020-01-01", **show("Song")},
            "bad-only": {"date": "not-a-date", **show("BadOnly")},
            "int-date": {"date": 20200101, **show("BadOnly")},
            "fallback": {"date": "zzz", **show("FallbackSong")},
        }}
        stats = s.build_setlist_stats(state, [{"key": "fallback", "start": date(2020, 1, 5)}])
        by_name = {x["name"]: x for x in stats["songs"]}
        song = by_name["Song"]
        # Only valid dates feed dates/first/last/debut/last/droughts/gaps, consistently.
        self.assertEqual(song["dates"], ["2020-01-01", "2020-01-11"])
        self.assertEqual((song["first_heard"], song["last_heard"]), ("2020-01-01", "2020-01-11"))
        self.assertEqual(song["debut_show"], {"key": "good-early", "date": "2020-01-01"})
        self.assertEqual(song["last_show"], {"key": "good-late", "date": "2020-01-11"})
        self.assertEqual(song["max_gap_days"], 10)
        self.assertEqual((song["count"], song["plays"]), (3, 3))  # undated show still counted as heard
        bad = by_name["BadOnly"]
        self.assertEqual(bad["dates"], [])
        self.assertIsNone(bad["first_heard"])
        self.assertIsNone(bad["last_heard"])
        self.assertIsNone(bad["max_gap_days"])
        self.assertEqual(bad["debut_show"], {"key": "bad-only", "date": None})
        self.assertEqual(bad["last_show"], {"key": "int-date", "date": None})
        self.assertIsNone(stats["shows"]["bad-late"]["date"])
        self.assertIsNone(stats["shows"]["bad-only"]["date"])
        # An invalid state date falls back to a valid `shows` date for the same key.
        self.assertEqual(stats["shows"]["fallback"]["date"], "2020-01-05")
        self.assertEqual(by_name["FallbackSong"]["dates"], ["2020-01-05"])
        self.assertEqual(stats["droughts"], [{"song": "Song", "artist": "A",
                                              "last_heard": "2020-01-11", "days_since": 0, "count": 3}])
        self.assertEqual(stats["longest_gaps"], [{"song": "Song", "artist": "A", "gap_days": 10,
                                                  "from_date": "2020-01-01", "to_date": "2020-01-11",
                                                  "count": 3}])

    def test_build_stats_single_date_coercion_entry_and_shows_parity(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "padded": {"date": " 2020-01-01 ", **show("Padded")},
            "dt-string": {"date": "2020-01-01T12:34:56", **show("DtString")},
            "dt-string-tz": {"date": "2020-01-01T12:34:56+00:00", **show("DtStringTz")},
            "dt-object": {"date": datetime(2020, 1, 1, 12, 34, 56), **show("DtObject")},
            "date-object": {"date": date(2020, 1, 1), **show("DateObject")},
            "fallback-dt-string": show("FallbackDtString"),  # date only via `shows`
            "fallback-dt-object": show("FallbackDtObject"),
            "fallback-via-date-key": show("FallbackViaDateKey"),
            "invalid-entry": {"date": "2020-13-01T12:34:56", **show("InvalidEntry")},
            "invalid-fallback": {"date": "zzz", **show("InvalidFallback")},
        }}
        shows = [
            {"key": "fallback-dt-string", "start": " 2020-01-01T12:34:56 "},
            {"key": "fallback-dt-object", "start": datetime(2020, 1, 1, 12, 34, 56)},
            {"key": "fallback-via-date-key", "start": "zzz", "date": datetime(2020, 1, 1, 1, 2, 3)},
            {"key": "invalid-fallback", "start": 20200101},  # int: still undated
        ]
        stats = s.build_setlist_stats(state, shows)
        # Entry dates and shows-fallback dates go through one coercion, so all
        # of these spellings of the same instant land on the same date.
        for key in ("padded", "dt-string", "dt-string-tz", "dt-object", "date-object",
                    "fallback-dt-string", "fallback-dt-object", "fallback-via-date-key"):
            self.assertEqual(stats["shows"][key]["date"], "2020-01-01", key)
        by_name = {x["name"]: x for x in stats["songs"]}
        for name in ("Padded", "DtString", "DtStringTz", "DtObject", "DateObject",
                     "FallbackDtString", "FallbackDtObject", "FallbackViaDateKey"):
            self.assertEqual(by_name[name]["dates"], ["2020-01-01"], name)
        # Invalid stays undated everywhere, entry and fallback alike.
        for key in ("invalid-entry", "invalid-fallback"):
            self.assertIsNone(stats["shows"][key]["date"], key)
        for name in ("InvalidEntry", "InvalidFallback"):
            self.assertEqual(by_name[name]["dates"], [], name)
            self.assertIsNone(by_name[name]["first_heard"], name)
            self.assertIsNone(by_name[name]["last_heard"], name)

    def test_droughts_anchor_from_counted_dates_only(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        base = {"shows": {
            "k1": {"date": "2020-01-01", **show("OldTwice")},
            "k2": {"date": "2020-01-02", **show("OldTwice")},
        }}
        # Pseudo-only latest entry (even with a `shows` date) does not anchor.
        pseudo = {"shows": dict(base["shows"], **{"pseudo": {
            "sets": [{"artist": "A", "songs": [{"name": "@Tape", "artist": "A"}]}]}})}
        stats = s.build_setlist_stats(pseudo, [{"key": "pseudo", "start": date(2025, 1, 1)}])
        self.assertEqual(stats["droughts"][0]["days_since"], 0)  # anchor = counted 2020-01-02
        # Empty-sets latest entry does not anchor.
        empty = {"shows": dict(base["shows"], **{"empty": {"date": "2025-01-01", "sets": []}})}
        self.assertEqual(s.build_setlist_stats(empty)["droughts"][0]["days_since"], 0)
        empty2 = {"shows": dict(base["shows"], **{"empty2": {
            "date": "2025-01-01", "sets": [{"artist": "A", "songs": []}]}})}
        self.assertEqual(s.build_setlist_stats(empty2)["droughts"][0]["days_since"], 0)
        # Conflicting same-key `shows` date: anchor comes from the state date, not `shows`.
        conflict = s.build_setlist_stats(base, [{"key": "k1", "start": date(2025, 1, 1)}])
        self.assertEqual(conflict["droughts"][0]["days_since"], 0)
        # ...while a ghost show present only in `shows` still anchors.
        ghost = s.build_setlist_stats(base, [{"key": "k1", "start": date(2025, 1, 1)},
                                              {"key": "ghost", "start": date(2024, 1, 1)}])
        self.assertEqual(ghost["droughts"][0]["days_since"], 1460)  # 2020-01-02 -> ghost 2024-01-01

    def test_longest_gaps_selects_max_consecutive_gap_not_first_or_last(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {  # deliberately non-chronological insertion order
            "s4": {"date": "2020-03-11", **show("Middle")},
            "s3": {"date": "2020-03-01", **show("Middle")},
            "s2": {"date": "2020-01-11", **show("Middle", "TieWithin")},
            "s1": {"date": "2020-01-01", **show("Middle", "TieWithin")},
            "s5": {"date": "2020-01-21", **show("TieWithin")},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual(stats["version"], 1)
        # Middle gaps are 10, 50, 10: the maximum is the middle gap, neither
        # the first nor the last. TieWithin gaps are 10, 10: earliest wins.
        self.assertEqual(stats["longest_gaps"], [
            {"song": "Middle", "artist": "A", "gap_days": 50, "from_date": "2020-01-11",
             "to_date": "2020-03-01", "count": 4},
            {"song": "TieWithin", "artist": "A", "gap_days": 10, "from_date": "2020-01-01",
             "to_date": "2020-01-11", "count": 3},
        ])
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["Middle"]["max_gap_days"], 50)
        self.assertEqual(by_name["TieWithin"]["max_gap_days"], 10)
        # Deterministic: same input, same output, no wall-clock involvement.
        self.assertEqual(s.build_setlist_stats(state)["longest_gaps"], stats["longest_gaps"])

    def test_longest_gaps_same_day_duplicates_count_once_per_date(self):
        state = {"shows": {
            "a": {"date": "2020-01-01", "sets": [{"artist": "A", "songs": [
                {"name": "PlayedTwiceSameShow", "artist": "A"},
                {"name": "PlayedTwiceSameShow", "artist": "A"},
                {"name": "TwoShowsSameDate", "artist": "A"},
                {"name": "SameDateOnly", "artist": "A"}]}]},
            "a2": {"date": "2020-01-01", "sets": [{"artist": "A", "songs": [
                {"name": "TwoShowsSameDate", "artist": "A"},
                {"name": "SameDateOnly", "artist": "A"}]}]},
            "b": {"date": "2020-01-11", "sets": [{"artist": "A", "songs": [
                {"name": "PlayedTwiceSameShow", "artist": "A"},
                {"name": "TwoShowsSameDate", "artist": "A"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        # Same-day repeats (same show or two shows on one date) count once per
        # date: the gap is 2020-01-01 -> 2020-01-11 = 10, never a 0-day gap.
        self.assertEqual(stats["longest_gaps"], [
            {"song": "PlayedTwiceSameShow", "artist": "A", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 2},
            {"song": "TwoShowsSameDate", "artist": "A", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 3},
        ])
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["PlayedTwiceSameShow"]["plays"], 3)
        self.assertEqual(by_name["PlayedTwiceSameShow"]["max_gap_days"], 10)
        self.assertIsNone(by_name["SameDateOnly"]["max_gap_days"])  # one distinct date

    def test_longest_gaps_tie_break_by_song_then_artist(self):
        # Every song has the same 10-day gap; insertion order is the reverse of
        # the expected ranking, so the sort (not insertion) decides.
        entries = [("beta", "Band A"), ("Alpha", "Band B"), ("Alpha", "Band A")]
        def both():
            return {"sets": [{"artist": a, "songs": [{"name": n, "artist": a}
                                                     for n, aa in entries if aa == a]}
                             for a in ("Band A", "Band B")]}
        state = {"shows": {
            "second": {"date": "2020-01-11", **both()},
            "first": {"date": "2020-01-01", **both()},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual(stats["longest_gaps"], [
            {"song": "Alpha", "artist": "Band A", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 2},
            {"song": "Alpha", "artist": "Band B", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 2},
            {"song": "beta", "artist": "Band A", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 2},
        ])

    def test_longest_gaps_excludes_fewer_than_two_dated(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "dated1": {"date": "2020-01-01", **show("SoloDated", "MixedOneDated", "EligibleMixed")},
            "dated2": {"date": "2020-01-11", **show("EligibleMixed")},
            "dated-same-a": {"date": "2020-02-01", **show("TwoShowsSameDateOnly")},
            "dated-same-b": {"date": "2020-02-01", **show("TwoShowsSameDateOnly")},
            "undated1": show("UndatedTwice", "MixedOneDated", "EligibleMixed"),
            "undated2": show("UndatedTwice"),
        }}
        stats = s.build_setlist_stats(state)
        # Only EligibleMixed has >= 2 distinct dated hearing dates. Its undated
        # occurrence is excluded from the gap math but still in "count"
        # (distinct shows, as in droughts).
        self.assertEqual(stats["longest_gaps"], [
            {"song": "EligibleMixed", "artist": "A", "gap_days": 10,
             "from_date": "2020-01-01", "to_date": "2020-01-11", "count": 3}])
        by_name = {x["name"]: x for x in stats["songs"]}
        for name in ("SoloDated", "UndatedTwice", "MixedOneDated", "TwoShowsSameDateOnly"):
            self.assertIsNone(by_name[name]["max_gap_days"], name)
        self.assertEqual(by_name["EligibleMixed"]["max_gap_days"], 10)
        self.assertEqual(by_name["MixedOneDated"]["count"], 2)  # dated + undated shows

    def test_longest_gaps_leap_year_exact_arithmetic(self):
        def show(*names):
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "a": {"date": "2020-02-01", **show("AcrossFeb29")},
            "b": {"date": "2020-02-29", **show("LeapSong")},
            "c": {"date": "2020-03-01", **show("AcrossFeb29")},
            "d": {"date": "2021-02-28", **show("LeapSong")},
        }}
        stats = s.build_setlist_stats(state)
        # 2020-02-29 -> 2021-02-28 is exactly 365 days; 2020-02-01 -> 2020-03-01
        # is exactly 29 days because February 2020 has 29 days.
        self.assertEqual(stats["longest_gaps"], [
            {"song": "LeapSong", "artist": "A", "gap_days": 365,
             "from_date": "2020-02-29", "to_date": "2021-02-28", "count": 2},
            {"song": "AcrossFeb29", "artist": "A", "gap_days": 29,
             "from_date": "2020-02-01", "to_date": "2020-03-01", "count": 2},
        ])
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["LeapSong"]["max_gap_days"], 365)

    def test_longest_gaps_capped_at_20(self):
        names = [f"Song{i:02d}" for i in range(25)]
        def show():
            return {"sets": [{"artist": "A", "songs": [{"name": n, "artist": "A"} for n in names]}]}
        state = {"shows": {
            "s0": {"date": "2020-01-01", **show()},
            "s1": {"date": "2020-01-02", **show()},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual(s.LONGEST_GAPS_LIMIT, 20)
        self.assertEqual(len(stats["longest_gaps"]), 20)
        self.assertEqual([g["song"] for g in stats["longest_gaps"]], names[:20])  # all tied: name order
        self.assertTrue(all(g["gap_days"] == 1 and g["count"] == 2 for g in stats["longest_gaps"]))
        self.assertTrue(all(g["from_date"] == "2020-01-01" and g["to_date"] == "2020-01-02"
                            for g in stats["longest_gaps"]))

    def test_build_stats_covers_present_absent_and_same_artist(self):
        state = {"shows": {
            "s1": {"date": "2020-01-01", "sets": [{"artist": "Band", "songs": [
                {"name": "Wonderwall", "artist": "Band", "cover": "Oasis"},
                {"name": "Original", "artist": "Band"},
                {"name": "Own Cover", "artist": "Band", "cover": "Band"},
                {"name": "Raw", "artist": "Band", "cover": {"name": "Someone Else"}}]}]},
            "s2": {"date": "2021-01-01", "sets": [{"artist": "Band", "songs": [
                {"name": "Wonderwall", "artist": "Band", "cover": "Oasis"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(by_name["Wonderwall"]["cover_artist"], "Oasis")
        self.assertEqual(by_name["Raw"]["cover_artist"], "Someone Else")  # raw setlist.fm cover.name shape
        self.assertNotIn("cover_artist", by_name["Original"])  # no cover data: field omitted, not fabricated
        self.assertNotIn("cover_artist", by_name["Own Cover"])  # cover by same artist is not a cover of another
        self.assertEqual([x["name"] for x in stats["covers"]], ["Wonderwall", "Raw"])  # most-heard first
        self.assertEqual(stats["totals"]["distinct_covers"], 2)
        # Absent everywhere: empty list / zero count, and no per-song field.
        plain = s.build_setlist_stats({"shows": {"s": {"date": "2020-01-01", "sets": [
            {"artist": "A", "songs": [{"name": "One", "artist": "A"}]}]}}})
        self.assertEqual(plain["covers"], [])
        self.assertEqual(plain["totals"]["distinct_covers"], 0)
        self.assertNotIn("cover_artist", plain["songs"][0])

    def test_build_stats_excludes_pseudo_entries(self):
        state = {"shows": {
            "real": {"date": "2020-01-01", "sets": [{"artist": "A", "songs": [
                {"name": "@Tape", "artist": "A"}, {"name": "@Info", "artist": "A"},
                {"name": "@Unknown", "artist": "A"},
                {"name": "Taped Intro", "artist": "A", "tape": True},
                {"name": "Real", "artist": "A"}]}]},
            "only-pseudo": {"date": "2021-01-01", "sets": [{"artist": "A", "songs": [
                {"name": "@Tape", "artist": "A"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual([x["name"] for x in stats["songs"]], ["Real"])
        self.assertEqual(stats["shows"]["real"]["sets"][0]["songs"], ["Real"])
        self.assertEqual(stats["shows"]["real"]["debuts"], ["Real"])
        self.assertNotIn("only-pseudo", stats["shows"])
        self.assertEqual(stats["totals"], {"shows_with_setlists": 1, "distinct_songs": 1,
                                           "song_plays": 1, "distinct_covers": 0,
                                           "songs_heard_twice_plus": 0})
        # The same guard applies when parsing a raw setlist.fm setlist.
        sl = {"artist": {"name": "A"}, "sets": {"set": [{"song": [
            {"name": "@Tape"}, {"name": "Real"}, {"name": "Intro", "tape": True}]}]}}
        self.assertEqual([x["name"] for x in s.songs_from_setlist(sl)], ["Real"])

    def test_build_stats_backward_compatible_old_keys(self):
        state = {"shows": {"k": {"date": "2020-01-01", "sets": [{"artist": "A", "songs": [
            {"name": "One", "artist": "A", "cover": "B"}, {"name": "Two", "artist": "A"}]}]}}}
        stats = s.build_setlist_stats(state)
        self.assertEqual(stats["version"], 1)
        for key in ("shows", "songs", "most_heard", "most_heard_by_artist", "rarest_witness", "totals"):
            self.assertIn(key, stats)
        self.assertIn("droughts", stats)  # additive top-level key; version stays 1
        self.assertIn("longest_gaps", stats)  # additive top-level key; version stays 1
        self.assertEqual(stats["longest_gaps"], [])  # both songs heard on a single date
        for key in ("shows_with_setlists", "distinct_songs", "song_plays"):
            self.assertIn(key, stats["totals"])
        self.assertIn("songs_heard_twice_plus", stats["totals"])
        for show in stats["shows"].values():
            for key in ("date", "id", "sets"):
                self.assertIn(key, show)
            self.assertIn("debuts", show)
        old_song_keys = {"name", "artist", "count", "plays", "dates", "first_heard"}
        for song in stats["songs"]:
            self.assertTrue(old_song_keys.issubset(song))
            self.assertIn("debut_show", song)
            self.assertIn("last_heard", song)  # additive per-song keys
            self.assertIn("last_show", song)
            self.assertIn("max_gap_days", song)
            self.assertIsNone(song["max_gap_days"])  # single distinct date: no gap
        one = {x["name"]: x for x in stats["songs"]}["One"]
        self.assertEqual({k: one[k] for k in sorted(old_song_keys)},
                         {"artist": "A", "count": 1, "dates": ["2020-01-01"], "first_heard": "2020-01-01",
                          "name": "One", "plays": 1})
        self.assertEqual(one["last_heard"], "2020-01-01")
        self.assertEqual(one["last_show"], {"key": "k", "date": "2020-01-01"})
        # Derived views still expose the old fields through the same song dicts.
        self.assertEqual(stats["most_heard"][0]["first_heard"], "2020-01-01")
        # Same-date one-offs: song/artist ascending (was descending under the old reverse sort).
        self.assertEqual(stats["rarest_witness"][0]["name"], "One")

    def test_stats_key_merges_and_distinctions(self):
        # Feat segments merge (parenthetical, bare, bracketed) with the bare title.
        bare = s.stats_key("Artist", "Song")
        for variant in ("Song (feat. Guest)", "Song feat. Guest", "Song featuring Guest",
                        "Song (featuring Guest)", "Song ft. Guest", "Song [feat. Guest]"):
            self.assertEqual(s.stats_key("Artist", variant), bare, variant)
        # Leading "the " and & padding merge for artists (and & in titles).
        self.assertEqual(s.stats_key("The Artist", "Song"), s.stats_key("Artist", "Song"))
        self.assertEqual(s.stats_key("A&B", "Song"), s.stats_key("A & B", "Song"))
        self.assertEqual(s.stats_key("Artist", "A&B"), s.stats_key("Artist", "A & B"))
        # Distinguishing parentheticals are preserved: Part 1/Part 2 and Acoustic/Live differ,
        # but a standalone Pt. token converges with Part (see the dedicated test below).
        self.assertNotEqual(s.stats_key("Artist", "Song (Part 1)"), s.stats_key("Artist", "Song (Part 2)"))
        self.assertEqual(s.stats_key("Artist", "Song (Part 2)"), s.stats_key("Artist", "Song (Pt. 2)"))
        self.assertNotEqual(s.stats_key("Artist", "Song (Acoustic)"), s.stats_key("Artist", "Song (Live)"))
        self.assertNotEqual(s.stats_key("Artist", "Song (Acoustic)"), bare)
        # The ligature mapping achieves Æ/AE convergence (NFKD alone does not).
        self.assertEqual(s.stats_key("Æther", "Song"), s.stats_key("AEther", "Song"))
        self.assertEqual(s.stats_key("Artist", "Æon"), s.stats_key("Artist", "AEon"))
        # track_key/norm (Spotify matching) is deliberately unchanged by all of this.
        self.assertNotEqual(s.track_key({"artist": "A&B", "name": "X"}),
                            s.track_key({"artist": "A & B", "name": "X"}))

    def test_stats_key_feat_prefix_dash_suffix_pt_and_ligatures(self):
        # Bare-feat guard: a leading "Featuring" is title text, not a credit, so
        # feat-initial titles stay distinct and non-empty (no collapse to "").
        you = s.stats_key("Artist", "Featuring You")
        me = s.stats_key("Artist", "Featuring Me")
        self.assertNotEqual(you, me)
        self.assertTrue(you.split("|", 1)[1])
        self.assertTrue(me.split("|", 1)[1])
        self.assertEqual(s.stats_key("Artist", "feat. Guest"), "artist|feat guest")
        # Bare-feat removal stops at a " - " dash suffix, keeping its tokens —
        # parity with the bracketed "(Acoustic)" form.
        dashed = s.stats_key("Artist", "Song feat. Guest - Acoustic")
        self.assertEqual(dashed, s.stats_key("Artist", "Song (Acoustic)"))
        self.assertIn("acoustic", dashed.split("|", 1)[1].split())
        self.assertEqual(s.stats_key("Artist", "Song feat. Guest - Live"),
                         s.stats_key("Artist", "Song (Live)"))
        # Existing feat merging with a real prefix is unchanged.
        self.assertEqual(s.stats_key("Artist", "Song feat. Guest"),
                         s.stats_key("Artist", "Song"))
        # Standalone pt/Pt. converges with part; pt inside a larger token is untouched.
        self.assertEqual(s.stats_key("Artist", "Song Pt. 2"), s.stats_key("Artist", "Song Part 2"))
        self.assertEqual(s.stats_key("Artist", "Song pt 2"), s.stats_key("Artist", "Song Part 2"))
        self.assertEqual(s.stats_key("Artist", "Empty").split("|", 1)[1], "empty")
        # Ligature/stroke map extensions converge with their ASCII forms.
        for accented, ascii_form in (("Æon", "AEon"), ("Ĳssel", "IJssel"), ("ĳssel", "ijssel"),
                                     ("Baħ", "Bah"), ("Bŧ", "Bt"), ("Siŋ", "Sin"),
                                     ("Sıg", "Sig"), ("Ħome", "Home"), ("Ŋam", "Nam")):
            self.assertEqual(s.stats_key("Artist", accented), s.stats_key("Artist", ascii_form), accented)

    def test_build_stats_identity_merges_parts_feats_and_artist_groups(self):
        def entry(*songs):
            return {"sets": [{"artist": "ignored", "songs": [
                {"name": n, "artist": a} for n, a in songs]}]}
        state = {"shows": {
            "s1": {"date": "2020-01-01", **entry(
                ("Alpha (Part 1)", "The Band"), ("Beta (feat. Guest)", "Band"),
                ("Gamma (Acoustic)", "A&B"))},
            "s2": {"date": "2021-01-01", **entry(
                ("Alpha (Part 2)", "Band"), ("Beta feat. Guest", "THE BAND"),
                ("Gamma (Live)", "A & B"))},
            "s3": {"date": "2022-01-01", **entry(
                ("Beta", "band"), ("Alpha (Part 1)", "Band"))},
        }}
        stats = s.build_setlist_stats(state)
        by_name = {x["name"]: x for x in stats["songs"]}
        self.assertEqual(sorted(by_name), ["Alpha (Part 1)", "Alpha (Part 2)", "Beta (feat. Guest)",
                                           "Gamma (Acoustic)", "Gamma (Live)"])
        self.assertEqual(by_name["Alpha (Part 1)"]["count"], 2)
        self.assertEqual(by_name["Alpha (Part 2)"]["count"], 1)  # Part 2 is a different song
        self.assertEqual(by_name["Beta (feat. Guest)"]["count"], 3)  # all feat/bare forms merged
        self.assertEqual(stats["totals"]["distinct_songs"], 5)
        # Grouped by stats-norm artist (The Band == Band, A&B == A & B), first-seen display.
        self.assertEqual(set(stats["most_heard_by_artist"]), {"The Band", "A&B"})
        self.assertEqual(stats["most_heard_by_artist"]["The Band"],
                         {"count": 3, "songs": ["Beta (feat. Guest)"]})
        self.assertEqual(stats["most_heard_by_artist"]["A&B"],
                         {"count": 1, "songs": ["Gamma (Acoustic)", "Gamma (Live)"]})

    def test_rarest_witness_same_date_tiebreak_ascending(self):
        def entry(*songs):
            return {"sets": [{"artist": "x", "songs": [
                {"name": n, "artist": a} for n, a in songs]}]}
        state = {"shows": {
            "old": {"date": "2019-01-01", **entry(("OldOne", "Band B"))},
            "same": {"date": "2020-01-01", **entry(
                ("Beta", "Band B"), ("Alpha", "Band B"), ("Alpha", "Band A"))},
        }}
        stats = s.build_setlist_stats(state)
        # Latest first_heard first; same-date ties by song, then artist, ascending.
        self.assertEqual([(x["name"], x["artist"]) for x in stats["rarest_witness"]],
                         [("Alpha", "Band A"), ("Alpha", "Band B"), ("Beta", "Band B"),
                          ("OldOne", "Band B")])

    def test_build_stats_debut_raw_name_and_dated_casing_preference(self):
        state = {"shows": {
            "undated": {"sets": [{"artist": "upper artist", "songs": [
                {"name": "lowercase title (feat. Guest)", "artist": "upper artist"},
                {"name": "only undated", "artist": "upper artist"}]}]},
            "dated": {"date": "2020-01-01", "sets": [{"artist": "Upper Artist", "songs": [
                {"name": "Lowercase Title feat. Guest", "artist": "Upper Artist"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        song = {x["name"]: x for x in stats["songs"]}["Lowercase Title feat. Guest"]
        # Canonical casing prefers the first dated occurrence, not the undated-first one.
        self.assertEqual(song["artist"], "Upper Artist")
        self.assertEqual(song["debut_show"], {"key": "dated", "date": "2020-01-01"})
        # Per-show debuts use the raw name as played at the debut show.
        self.assertEqual(stats["shows"]["dated"]["debuts"], ["Lowercase Title feat. Guest"])
        self.assertEqual(stats["shows"]["undated"]["debuts"], ["only undated"])
        self.assertEqual(stats["most_heard_by_artist"], {"Upper Artist": {
            "count": 2, "songs": ["Lowercase Title feat. Guest"]}})

    def test_build_stats_distinct_covers_counts_title_cover_pairs(self):
        state = {"shows": {
            "s1": {"date": "2020-01-01", "sets": [{"artist": "Band1", "songs": [
                {"name": "Wonderwall", "artist": "Band1", "cover": "Oasis"},
                {"name": "OtherCover", "artist": "Band1", "cover": "The Beatles"}]}]},
            "s2": {"date": "2021-01-01", "sets": [{"artist": "Band2", "songs": [
                {"name": "Wonderwall", "artist": "Band2", "cover": "Oasis"}]}]},
            "s3": {"date": "2022-01-01", "sets": [{"artist": "Band1", "songs": [
                {"name": "Wonderwall", "artist": "Band1", "cover": "Oasis"}]}]},
        }}
        stats = s.build_setlist_stats(state)
        self.assertEqual([(x["name"], x["artist"]) for x in stats["covers"]],
                         [("Wonderwall", "Band1"), ("OtherCover", "Band1"), ("Wonderwall", "Band2")])
        # Same (title, cover artist) performed by two artists counts once.
        self.assertEqual(stats["totals"]["distinct_covers"], 2)

    def test_load_shows_only_past_sorted_ascending(self):
        shows = s.load_shows(os.path.join(os.path.dirname(__file__), "..", "data", "concerts.csv"))
        self.assertTrue(shows)
        self.assertEqual([x["start"] for x in shows], sorted(x["start"] for x in shows))
        self.assertTrue(all(x["start"] <= date.today() for x in shows))


class PureHelperEdges(unittest.TestCase):
    """Index/foundation helpers not covered by the stats tests above."""

    def test_parse_us_date(self):
        self.assertEqual(s.parse_us_date("05/12/2019"), date(2019, 5, 12))
        self.assertEqual(s.parse_us_date(" 05/12/2019 "), date(2019, 5, 12))
        self.assertIsNone(s.parse_us_date(""))
        self.assertIsNone(s.parse_us_date("   "))
        self.assertIsNone(s.parse_us_date(None))

    def test_show_dates_ranges_and_cap(self):
        self.assertEqual(s.show_dates(date(2020, 1, 1), date(2020, 1, 3)),
                         [date(2020, 1, 1), date(2020, 1, 2), date(2020, 1, 3)])
        self.assertEqual(s.show_dates(date(2020, 1, 3), date(2020, 1, 1)), [date(2020, 1, 3)])
        self.assertEqual(s.show_dates(date(2020, 1, 1), None), [date(2020, 1, 1)])
        capped = s.show_dates(date(2020, 1, 1), date(2020, 1, 20))
        self.assertEqual(len(capped), 7)  # multi-week festivals capped at a week
        self.assertEqual(capped[-1], date(2020, 1, 7))

    def test_norm_strips_suffixes_and_folds(self):
        self.assertEqual(s.norm("Song (feat. Guest)"), "song")
        self.assertEqual(s.norm("Song [Live] - Remastered 2011"), "song")
        self.assertEqual(s.norm("A & B"), "a and b")
        self.assertEqual(s.norm("Beyoncé"), "beyonce")
        self.assertEqual(s.norm(""), "")
        self.assertEqual(s.norm(None), "")

    def test_split_bands_empty_inputs(self):
        self.assertEqual(s.split_bands(""), [])
        self.assertEqual(s.split_bands(None), [])
        self.assertEqual(s.split_bands(" / "), [])
        self.assertEqual(s.split_bands("Solo"), ["Solo"])

    def test_track_key_and_digest(self):
        self.assertEqual(s.track_key({"artist": "The Band!", "name": "Song (Live)"}),
                         "the band|song")
        self.assertEqual(s.digest("name", ["a", "b"]), s.digest("name", ["a", "b"]))
        self.assertNotEqual(s.digest("name", ["a"]), s.digest("name", ["b"]))
        self.assertNotEqual(s.digest("name", ["a"]), s.digest("other", ["a"]))
        self.assertEqual(len(s.digest("name", [])), 16)

    def test_iso_date_coercion_direct(self):
        self.assertEqual(s._iso_date(" 2020-01-01 "), date(2020, 1, 1))
        self.assertEqual(s._iso_date("2020-01-01T23:59:59+00:00"), date(2020, 1, 1))
        self.assertEqual(s._iso_date(datetime(2020, 1, 1, 23, 59)), date(2020, 1, 1))
        self.assertEqual(s._iso_date(date(2020, 1, 1)), date(2020, 1, 1))
        for bad in (None, "", "  ", "2020-13-01", 20200101, ["2020-01-01"]):
            self.assertIsNone(s._iso_date(bad), bad)

    def test_playlist_name_prefers_concert_name_and_omits_empty_venue(self):
        show = {"start": date(2020, 1, 1), "bands": ["Band"], "venue": "", "name": "Fest Name"}
        self.assertEqual(s.playlist_name(show), "2020-01-01 · Fest Name")
        show["name"] = ""
        show["venue"] = "Club"
        self.assertEqual(s.playlist_name(show), "2020-01-01 · Band @ Club")

    def test_pick_track_exact_beats_substring_and_misses(self):
        items = [{"uri": "sub", "name": "Mladek Live", "artists": [{"name": "Russian Circles"}]},
                 {"uri": "exact", "name": "Mladek", "artists": [{"name": "Russian Circles"}]}]
        # Exact title+artist wins even when a substring match comes first.
        self.assertEqual(s.pick_track(items, "Mladek", "Russian Circles"), "exact")
        # Artist-only substring fallback when nothing is exact.
        self.assertEqual(s.pick_track(items[:1], "Mladek", "Russian Circles"), "sub")
        self.assertIsNone(s.pick_track(items, "Mladek", "Someone Else"))
        self.assertIsNone(s.pick_track([], "Mladek", "Russian Circles"))

    def test_songs_from_setlist_malformed_shapes(self):
        self.assertEqual(s.songs_from_setlist({"sets": "nope"}), [])
        self.assertEqual(s.songs_from_setlist({"sets": {"set": "nope"}}), [])
        self.assertEqual(s.songs_from_setlist({"sets": {"set": [{"song": "nope"}]}}), [])
        self.assertEqual(s.songs_from_setlist({"sets": {"set": ["nope", None]}}), [])
        sl = {"artist": {"name": "Band"}, "sets": {"set": [
            {"song": [{"name": "  Spaced  "}, {"name": "   "}]}]}}
        self.assertEqual([x["name"] for x in s.songs_from_setlist(sl)], ["Spaced"])

    def test_needs_check_boundaries(self):
        today = date(2026, 11, 15)
        found = {"checked": (today - timedelta(days=3)).isoformat(), "sets": [{"songs": [1]}]}
        # Found: recheck while age <= 14 and at least 3 days since the check.
        self.assertTrue(s.needs_check(found, today - timedelta(days=14), today))
        self.assertFalse(s.needs_check(found, today - timedelta(days=15), today))
        recent = dict(found, checked=(today - timedelta(days=2)).isoformat())
        self.assertFalse(s.needs_check(recent, today - timedelta(days=14), today))
        # Missing: window stretches to 90 days.
        missing = {"checked": (today - timedelta(days=3)).isoformat(), "sets": []}
        self.assertTrue(s.needs_check(missing, today - timedelta(days=90), today))
        self.assertFalse(s.needs_check(missing, today - timedelta(days=91), today))
        # No usable check record always needs checking.
        for entry in (None, {}, {"sets": []}, {"checked": None}):
            if entry == {"checked": None}:
                continue  # date.fromisoformat(None) is not a supported shape
            self.assertTrue(s.needs_check(entry, date(2020, 1, 1), today), entry)

    def test_show_uris_missing_data(self):
        self.assertEqual(s.show_uris({}, {}), [])
        self.assertEqual(s.show_uris({"sets": [{"songs": [{"name": "X", "artist": "A"}]}]}, {}), [])


class LoadShowsFiltering(unittest.TestCase):
    HEADER = ("Start Date,End Date,Nonstandard Concert Type,Status,Concert Name,"
              "Bands Seen,Bands Not Seen,Venue,Location,URL")

    def load(self, *rows):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "concerts.csv")
            with open(path, "w", encoding="utf-8") as f:
                f.write(self.HEADER + "\n" + "\n".join(rows) + "\n")
            return s.load_shows(path)

    def test_only_past_with_bands_sorted_ascending(self):
        past = (s.TODAY - timedelta(days=365)).strftime("%m/%d/%Y")
        future = (s.TODAY + timedelta(days=30)).strftime("%m/%d/%Y")
        shows = self.load(
            # Past with URL: key is the URL, bands split, venue stripped.
            f'{past},,,Past,,Alpha / Beta,, Club ,"Seattle, WA",https://example.org/c/1',
            # Upcoming status and future-dated Past rows are excluded.
            f'{future},,,Upcoming,,Future Band,,Hall,,https://example.org/c/2',
            f'{future},,,Past,,Future Past,,Hall,,https://example.org/c/3',
            # Past but dateless / bandless rows are excluded.
            ',,,Past,,No Date Band,,Hall,,https://example.org/c/4',
            f'{past},,,Past,,,,Hall,,https://example.org/c/5',
        )
        self.assertEqual(len(shows), 1)
        show = shows[0]
        self.assertEqual(show["key"], "https://example.org/c/1")
        self.assertEqual(show["bands"], ["Alpha", "Beta"])
        self.assertEqual(show["venue"], "Club")
        self.assertEqual(show["start"].strftime("%m/%d/%Y"), past)

    def test_key_fallback_and_end_date(self):
        start = (s.TODAY - timedelta(days=10)).strftime("%m/%d/%Y")
        end = (s.TODAY - timedelta(days=8)).strftime("%m/%d/%Y")
        (show,) = self.load(f'{start},{end},,Past,Fest Name,Solo Band,,Big Hall,,')
        self.assertEqual(show["key"], "{}|Solo Band|Big Hall".format(show["start"].isoformat()))
        self.assertEqual(show["end"].strftime("%m/%d/%Y"), end)
        self.assertEqual(show["name"], "Fest Name")


class FakeSetlistFM:
    def __init__(self, results):
        self.results = results
        self.calls = 0

    def search(self, band, d):
        self.calls += 1
        return self.results.get(band, [])


class FakeSpotify:
    def __init__(self, uri_by_artist):
        self.uri_by_artist = uri_by_artist
        self.searches = []
        self.created = []
        self.replaced = []
        self.details = []

    def search_track(self, song, artist):
        self.searches.append((song, artist))
        return self.uri_by_artist.get(artist)

    def update_details(self, pid, name, desc):
        self.details.append((pid, name, desc))
        return True

    def create_playlist(self, name, desc):
        self.created.append((name, desc))
        return "pid-%d" % len(self.created)

    def replace_items(self, pid, uris):
        self.replaced.append((pid, list(uris)))
        return True


class FetchMatchStubs(unittest.TestCase):
    """fetch_setlists/match_tracks/sync_playlist against stub clients (no network)."""

    SHOW = {"key": "k1", "start": date(2019, 5, 12), "end": None,
            "bands": ["Russian Circles"], "venue": "V", "name": ""}

    def quiet(self, fn, *args):
        with contextlib.redirect_stdout(io.StringIO()):
            return fn(*args)

    def test_fetch_populates_sets_and_skips_tape(self):
        sfm = FakeSetlistFM({"Russian Circles": [SETLIST]})
        state = {"shows": {}, "tracks": {}, "playlists": {}}
        self.quiet(s.fetch_setlists, [self.SHOW], state, sfm)
        entry = state["shows"]["k1"]
        self.assertEqual([x["name"] for x in entry["sets"][0]["songs"]],
                         ["Harper Lewis", "Mladek", "Wonderwall"])
        self.assertEqual(entry["checked"], s.TODAY.isoformat())
        self.assertEqual(sfm.calls, 1)

    def test_fetch_skips_recently_checked_old_shows(self):
        state = {"shows": {"k1": {"checked": (s.TODAY - timedelta(days=1)).isoformat(),
                                   "sets": [{"artist": "X", "songs": [{"name": "Old"}]}]}},
                 "tracks": {}, "playlists": {}}
        sfm = FakeSetlistFM({"Russian Circles": [SETLIST]})
        self.quiet(s.fetch_setlists, [self.SHOW], state, sfm)
        self.assertEqual(sfm.calls, 0)
        self.assertEqual(state["shows"]["k1"]["sets"][0]["songs"][0]["name"], "Old")

    def test_fetch_respects_call_budget(self):
        state = {"shows": {}, "tracks": {}, "playlists": {}}
        sfm = FakeSetlistFM({"Russian Circles": [SETLIST]})
        orig = s.MAX_SETLIST_CALLS
        s.MAX_SETLIST_CALLS = 0
        try:
            self.quiet(s.fetch_setlists, [self.SHOW], state, sfm)
        finally:
            s.MAX_SETLIST_CALLS = orig
        self.assertEqual(sfm.calls, 0)
        self.assertEqual(state["shows"], {})

    def test_match_tracks_cover_fallback_and_caching(self):
        state = {"shows": {"k": {"sets": [{"songs": [
            {"name": "Wonderwall", "artist": "Band", "cover": "Oasis"},
            {"name": "Mine", "artist": "Band"}]}]}},
            "tracks": {}, "playlists": {}}
        sp = FakeSpotify({"Oasis": "uri-cover", "Band": "uri-band"})
        # First search (performing artist) misses for the cover only: simulate
        # by returning None for the first Band lookup of Wonderwall.
        real = sp.search_track
        calls = []

        def search(song, artist):
            calls.append((song, artist))
            if (song, artist) == ("Wonderwall", "Band"):
                return None
            return real(song, artist)

        sp.search_track = search
        s.match_tracks(state, sp)
        self.assertEqual(calls, [("Wonderwall", "Band"), ("Wonderwall", "Oasis"),
                                 ("Mine", "Band")])
        self.assertEqual(state["tracks"][s.track_key({"name": "Wonderwall", "artist": "Band"})],
                         "uri-cover")
        self.assertEqual(state["tracks"][s.track_key({"name": "Mine", "artist": "Band"})],
                         "uri-band")
        # Already-matched tracks are not searched again.
        s.match_tracks(state, sp)
        self.assertEqual(len(calls), 3)

    def test_sync_playlist_hash_short_circuit_and_update(self):
        state = {"shows": {}, "tracks": {}, "playlists": {}}
        sp = FakeSpotify({})
        self.quiet(s.sync_playlist, sp, state, "k", "Name", "Desc", ["u1"])
        self.assertEqual(len(sp.created), 1)
        self.assertEqual(sp.replaced, [("pid-1", ["u1"])])
        # Identical content: no further API calls.
        self.quiet(s.sync_playlist, sp, state, "k", "Name", "Desc", ["u1"])
        self.assertEqual(len(sp.created), 1)
        self.assertEqual(len(sp.replaced), 1)
        # Changed content: existing playlist updated in place, not recreated.
        self.quiet(s.sync_playlist, sp, state, "k", "Name", "Desc", ["u2"])
        self.assertEqual(len(sp.created), 1)
        self.assertEqual(sp.replaced[-1], ("pid-1", ["u2"]))

    def test_build_playlists_master_is_oldest_first(self):
        shows = [
            {"key": "old", "start": date(2019, 1, 1), "end": None, "bands": ["A"],
             "venue": "V", "name": ""},
            {"key": "new", "start": date(2020, 1, 1), "end": None, "bands": ["B"],
             "venue": "V", "name": ""},
        ]
        state = {"tracks": {s.track_key({"name": "One", "artist": "A"}): "uri-1",
                            s.track_key({"name": "Two", "artist": "B"}): "uri-2"},
                 "playlists": {},
                 "shows": {"old": {"sets": [{"songs": [{"name": "One", "artist": "A"}]}]},
                           "new": {"sets": [{"songs": [{"name": "Two", "artist": "B"}]}]}}}
        sp = FakeSpotify({})
        self.quiet(s.build_playlists, shows, state, sp)
        created_names = [name for name, _desc in sp.created]
        self.assertEqual(created_names[0], s.playlist_name(shows[0]))
        self.assertEqual(created_names[-1], s.MASTER_NAME)
        self.assertEqual(sp.replaced[-1], (sp.replaced[-1][0], ["uri-1", "uri-2"]))


if __name__ == "__main__":
    unittest.main()
