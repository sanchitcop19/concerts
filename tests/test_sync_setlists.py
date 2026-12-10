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
                                             "first_heard": "2019-05-12"})
        self.assertEqual((by_name["Solo"]["count"], by_name["Solo"]["plays"]), (1, 2))
        self.assertEqual(stats["most_heard"][0]["name"], "Harper")
        self.assertEqual(stats["most_heard_by_artist"]["Artist A"], {"count": 2, "songs": ["Harper"]})
        self.assertEqual(stats["most_heard_by_artist"]["Artist C"], {"count": 1, "songs": ["Ex", "Why"]})
        self.assertNotIn("Harper", [x["name"] for x in stats["rarest_witness"]])
        self.assertEqual(stats["rarest_witness"][0]["name"], "New Song")  # latest one-off first
        self.assertEqual(stats["totals"], {"shows_with_setlists": 3, "distinct_songs": 6, "song_plays": 8})
        show = stats["shows"]["https://www.concertarchives.org/concerts/abc"]
        self.assertEqual((show["date"], show["id"]), ("2019-05-12", "abc"))
        self.assertEqual(show["sets"][0]["songs"], ["Harper", "Mladek"])  # played order kept
        fallback = stats["shows"]["2020-06-01|Artist B|Club"]
        self.assertEqual((fallback["date"], fallback["id"]), ("2020-06-01", None))
        self.assertEqual(fallback["sets"][0]["songs"], ["Solo", "Solo"])  # blank names skipped

    def test_build_stats_handles_missing_or_empty_state(self):
        empty = {"version": 1, "shows": {}, "songs": [], "most_heard": [], "most_heard_by_artist": {},
                 "rarest_witness": [], "totals": {"shows_with_setlists": 0, "distinct_songs": 0, "song_plays": 0}}
        for state in (None, {}, {"shows": {}}, {"shows": None}, {"shows": {"k": None}}):
            self.assertEqual(s.build_setlist_stats(state), empty)
        # A song with no artist anywhere is listed per-show but not aggregated (and never crashes).
        stats = s.build_setlist_stats({"shows": {"j": {"sets": [{"songs": [{"name": "Ok"}]}]}}})
        self.assertEqual(stats["shows"]["j"]["sets"][0]["songs"], ["Ok"])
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

    def test_load_shows_only_past_sorted_ascending(self):
        shows = s.load_shows(os.path.join(os.path.dirname(__file__), "..", "data", "concerts.csv"))
        self.assertTrue(shows)
        self.assertEqual([x["start"] for x in shows], sorted(x["start"] for x in shows))
        self.assertTrue(all(x["start"] <= date.today() for x in shows))


if __name__ == "__main__":
    unittest.main()
