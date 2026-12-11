import json, os, sys, tempfile, unittest
from datetime import date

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
                                             "first_heard": "2019-05-12",
                                             "debut_show": {"key": "https://www.concertarchives.org/concerts/abc",
                                                            "date": "2019-05-12"}})
        self.assertEqual((by_name["Solo"]["count"], by_name["Solo"]["plays"]), (1, 2))
        self.assertEqual(stats["most_heard"][0]["name"], "Harper")
        self.assertEqual(stats["most_heard_by_artist"]["Artist A"], {"count": 2, "songs": ["Harper"]})
        self.assertEqual(stats["most_heard_by_artist"]["Artist C"], {"count": 1, "songs": ["Ex", "Why"]})
        self.assertNotIn("Harper", [x["name"] for x in stats["rarest_witness"]])
        self.assertEqual(stats["rarest_witness"][0]["name"], "New Song")  # latest one-off first
        self.assertEqual(stats["totals"], {"shows_with_setlists": 3, "distinct_songs": 6, "song_plays": 8,
                                           "distinct_covers": 0})
        show = stats["shows"]["https://www.concertarchives.org/concerts/abc"]
        self.assertEqual((show["date"], show["id"]), ("2019-05-12", "abc"))
        self.assertEqual(show["sets"][0]["songs"], ["Harper", "Mladek"])  # played order kept
        fallback = stats["shows"]["2020-06-01|Artist B|Club"]
        self.assertEqual((fallback["date"], fallback["id"]), ("2020-06-01", None))
        self.assertEqual(fallback["sets"][0]["songs"], ["Solo", "Solo"])  # blank names skipped

    def test_build_stats_handles_missing_or_empty_state(self):
        empty = {"version": 1, "shows": {}, "songs": [], "covers": [], "most_heard": [], "most_heard_by_artist": {},
                 "rarest_witness": [], "totals": {"shows_with_setlists": 0, "distinct_songs": 0, "song_plays": 0,
                                                  "distinct_covers": 0}}
        for state in (None, {}, {"shows": {}}, {"shows": None}, {"shows": {"k": None}}):
            self.assertEqual(s.build_setlist_stats(state), empty)
        # A song with no artist anywhere is listed per-show but not aggregated (and never crashes).
        stats = s.build_setlist_stats({"shows": {"j": {"sets": [{"songs": [{"name": "Ok"}]}]}}})
        self.assertEqual(stats["shows"]["j"]["sets"][0]["songs"], ["Ok"])
        self.assertEqual(stats["shows"]["j"]["debuts"], [])  # no artist anywhere: not aggregated, not a debut
        self.assertEqual(stats["songs"], [])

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
                                           "song_plays": 1, "distinct_covers": 0})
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
        for key in ("shows_with_setlists", "distinct_songs", "song_plays"):
            self.assertIn(key, stats["totals"])
        for show in stats["shows"].values():
            for key in ("date", "id", "sets"):
                self.assertIn(key, show)
            self.assertIn("debuts", show)
        old_song_keys = {"name", "artist", "count", "plays", "dates", "first_heard"}
        for song in stats["songs"]:
            self.assertTrue(old_song_keys.issubset(song))
            self.assertIn("debut_show", song)
        one = {x["name"]: x for x in stats["songs"]}["One"]
        self.assertEqual({k: one[k] for k in sorted(old_song_keys)},
                         {"artist": "A", "count": 1, "dates": ["2020-01-01"], "first_heard": "2020-01-01",
                          "name": "One", "plays": 1})
        # Derived views still expose the old fields through the same song dicts.
        self.assertEqual(stats["most_heard"][0]["first_heard"], "2020-01-01")
        self.assertEqual(stats["rarest_witness"][0]["name"], "Two")

    def test_load_shows_only_past_sorted_ascending(self):
        shows = s.load_shows(os.path.join(os.path.dirname(__file__), "..", "data", "concerts.csv"))
        self.assertTrue(shows)
        self.assertEqual([x["start"] for x in shows], sorted(x["start"] for x in shows))
        self.assertTrue(all(x["start"] <= date.today() for x in shows))


if __name__ == "__main__":
    unittest.main()
