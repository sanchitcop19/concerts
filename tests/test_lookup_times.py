import csv
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date, datetime, timedelta
from io import StringIO
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import lookup_times as L

COLUMNS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status",
           "Concert Name", "Bands Seen", "Bands Not Seen", "Venue",
           "Location", "URL"]
TODAY = datetime.now(L.TZ).date()


def row(**overrides):
    r = {"Start Date": "01/01/2099", "End Date": "", "Nonstandard Concert Type": "",
         "Status": "Upcoming", "Concert Name": "", "Bands Seen": "Some Band",
         "Bands Not Seen": "", "Venue": "Neptune Theatre",
         "Location": "Seattle, Washington, United States",
         "URL": "https://www.concertarchives.org/x/some-band-1"}
    r.update(overrides)
    return r


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        w.writerows(rows)


def tm_event(name, venue, city, artists, local_date="2099-01-01"):
    return {"name": name,
            "dates": {"start": {"localDate": local_date, "localTime": "20:00:00"}},
            "_embedded": {"venues": [{"name": venue, "city": {"name": city}}],
                          "attractions": [{"name": a} for a in artists]}}


SHOW = {"date": date(2099, 1, 1), "venue": "Neptune Theatre",
        "city": "Seattle", "bands": ["Some Band"]}


class DoorsFromText(unittest.TestCase):
    def test_common_forms(self):
        cases = {
            "Doors: 7:00 PM": "19:00",
            "doors open at 7pm": "19:00",
            "Doors 19:30": "19:30",
            "Doors open at 6:45 PM": "18:45",
            "doors: 9:15 p.m.": "21:15",
            "Doors @ 8 PM": "20:00",
            "Doors - 8pm": "20:00",
            "Show 8pm, doors 6:30pm": "18:30",
        }
        for text, expected in cases.items():
            self.assertEqual(L.doors_from_text(text), expected, text)

    def test_ampm_and_midnight_noon_edges(self):
        cases = {
            "Doors 12pm": "12:00",     # noon stays 12
            "Doors 12am": "00:00",     # midnight wraps to 0
            "Doors 12:30am": "00:30",
            "Doors 12": "12:00",       # bare 12 is not shifted to 24:00
            "Doors 11am": "11:00",
            "Doors 1pm": "13:00",
            "Doors 8:30pm": "20:30",
        }
        for text, expected in cases.items():
            self.assertEqual(L.doors_from_text(text), expected, text)

    def test_bare_evening_hour_assumes_pm(self):
        # "Doors 7" at a concert means the evening (documented heuristic).
        self.assertEqual(L.doors_from_text("Doors 7"), "19:00")
        self.assertEqual(L.doors_from_text("Doors 19"), "19:00")

    def test_range_uses_first_time(self):
        # "Doors 7-8pm": the regex captures the 7 (no am/pm follows it), so
        # the bare-hour rule shifts it to the evening; the range end is ignored.
        self.assertEqual(L.doors_from_text("Doors 7-8pm"), "19:00")

    def test_no_match_or_invalid_times(self):
        for text in (None, "", "no doors info here", "Show starts at 8pm",
                     "Doors 24:00", "Doors 7:99pm"):
            self.assertIsNone(L.doors_from_text(text), text)


class DoorsBeforeStart(unittest.TestCase):
    def test_word_and_digit_offsets(self):
        cases = [
            ("Doors open one hour before show time", "18:00", "17:00"),
            ("doors 30 minutes prior", "18:00", "17:30"),
            ("Doors open half an hour before", "19:00", "18:30"),
            ("doors 2 hours before", "20:00", "18:00"),
            ("doors open an hour before", "18:00", "17:00"),
            ("doors forty-five minutes prior", "20:00", "19:15"),
            ("doors ninety minutes before", "20:00", "18:30"),
            ("doors 30 mins prior", "18:00", "17:30"),
        ]
        for text, start, expected in cases:
            self.assertEqual(L.doors_before_start(text, start), expected, text)

    def test_unknown_words_and_overflow_rejected(self):
        # "three" is not in NUMBERS (digits are), and offsets over 3h are refused.
        self.assertIsNone(L.doors_before_start("doors three hours before", "20:00"))
        self.assertIsNone(L.doors_before_start("doors 4 hours before", "20:00"))

    def test_crossing_midnight_and_missing_start(self):
        self.assertIsNone(L.doors_before_start("doors one hour before", "00:30"))
        self.assertIsNone(L.doors_before_start("doors one hour before", None))
        self.assertIsNone(L.doors_before_start(None, "18:00"))
        self.assertIsNone(L.doors_before_start("doors at 7pm", "18:00"))


class NormSameHhmm(unittest.TestCase):
    def test_norm_strips_the_and_venue_suffixes(self):
        self.assertEqual(L.norm("The Showbox"), "showbox")
        self.assertEqual(L.norm("Neptune Theatre"), "neptune")
        self.assertEqual(L.norm("The Crocodile Club"), "crocodile")
        self.assertEqual(L.norm(""), "")
        self.assertEqual(L.norm(None), "")

    def test_same_requires_nonempty_overlap(self):
        self.assertTrue(L.same("Paramount Theatre", "Paramount"))
        self.assertTrue(L.same("Some Band", "some band!"))
        self.assertFalse(L.same("", "x"))
        self.assertFalse(L.same("x", ""))
        self.assertFalse(L.same(None, None))
        self.assertFalse(L.same("Alpha", "Beta"))

    def test_hhmm(self):
        self.assertEqual(L.hhmm("20:00:00"), "20:00")
        self.assertEqual(L.hhmm("20:00"), "20:00")
        self.assertIsNone(L.hhmm("8:00:00"))  # single-digit hour doesn't match
        self.assertIsNone(L.hhmm(""))
        self.assertIsNone(L.hhmm(None))


class TimesFor(unittest.TestCase):
    def test_explicit_doors_time_wins_over_notes(self):
        ev = {"dates": {"start": {"localTime": "20:00:00"},
                        "doorsTimes": {"localTime": "19:00:00"}},
              "pleaseNote": "Doors 6pm", "url": "https://tm.example/e1"}
        self.assertEqual(L.times_for(ev),
                         {"start": "20:00", "doors": "19:00", "url": "https://tm.example/e1"})

    def test_relative_doors_beat_text_doors(self):
        ev = {"dates": {"start": {"localTime": "20:00:00"}},
              "pleaseNote": "Doors open one hour before show time. Doors 6pm"}
        self.assertEqual(L.times_for(ev), {"start": "20:00", "doors": "19:00"})

    def test_text_doors_from_info_and_url_kept(self):
        ev = {"dates": {"start": {"localTime": "20:00:00"}},
              "info": "doors open at 7pm", "url": "https://tm.example/e2"}
        self.assertEqual(L.times_for(ev),
                         {"start": "20:00", "doors": "19:00", "url": "https://tm.example/e2"})

    def test_empty_and_unparseable_events(self):
        self.assertEqual(L.times_for({}), {})
        self.assertEqual(L.times_for({"dates": {"start": {"localTime": "8pm"}}}), {})


class BestMatch(unittest.TestCase):
    def test_wrong_date_never_matches(self):
        ev = tm_event("Some Band", "Neptune Theatre", "Seattle", ["Some Band"],
                      local_date="2099-01-02")
        self.assertIsNone(L.best_match([ev], SHOW))

    def test_venue_match_alone_is_enough(self):
        ev = tm_event("Other Act", "Neptune Theatre", "Elsewhere", [])
        self.assertIs(L.best_match([ev], SHOW), ev)

    def test_city_plus_band_is_enough(self):
        ev = tm_event("Some Band", "Random Hall", "Seattle", ["Some Band"])
        self.assertIs(L.best_match([ev], SHOW), ev)

    def test_city_alone_is_not_enough(self):
        ev = tm_event("Other Act", "Random Hall", "Seattle", ["Other Act"])
        self.assertIsNone(L.best_match([ev], SHOW))

    def test_venue_and_band_beats_venue_only_beats_city_and_band(self):
        city_band = tm_event("Some Band", "Random Hall", "Seattle", ["Some Band"])
        venue_only = tm_event("Other Act", "Neptune Theatre", "Elsewhere", [])
        venue_band = tm_event("Some Band", "Neptune Theatre", "Seattle", ["Some Band"])
        self.assertIs(L.best_match([city_band, venue_only], SHOW), venue_only)
        self.assertIs(L.best_match([venue_only, venue_band], SHOW), venue_band)

    def test_event_name_counts_as_band_evidence(self):
        ev = tm_event("Some Band", "Random Hall", "Seattle", [])
        self.assertIs(L.best_match([ev], SHOW), ev)

    def test_no_events(self):
        self.assertIsNone(L.best_match([], SHOW))


class UpcomingShows(unittest.TestCase):
    def test_filters_status_and_date_and_derives_id_city_bands(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "concerts.csv")
            write_csv(path, [
                row(),  # upcoming 2099: included
                row(**{"Start Date": (TODAY - timedelta(days=1)).strftime("%m/%d/%Y"),
                       "Bands Seen": "Yesterday Band"}),  # past date: excluded
                row(**{"Status": "Past", "Bands Seen": "Past Status Band"}),
                row(**{"Status": "Cancelled", "Bands Seen": "Cancelled Band"}),
                row(**{"Status": "", "Bands Seen": "No Status Band",
                       "URL": "https://example.org/shows/no-status/"}),
                row(**{"Start Date": (TODAY + timedelta(days=3)).strftime("%m/%d/%Y"),
                       "Status": "", "Bands Seen": "", "Concert Name": "Named Show",
                       "URL": ""}),
                row(**{"Start Date": "garbage", "Bands Seen": "Bad Date Band"}),
            ])
            shows = list(L.upcoming_shows(path))
        self.assertEqual([(s["bands"], s["id"]) for s in shows], [
            (["Some Band"], "some-band-1"),
            (["No Status Band"], "no-status"),  # trailing slash stripped
            (["Named Show"], ""),               # bands fall back to Concert Name
        ])
        self.assertEqual(shows[0]["city"], "Seattle")
        self.assertEqual(shows[0]["venue"], "Neptune Theatre")
        self.assertEqual(shows[2]["date"], TODAY + timedelta(days=3))

    def test_id_uses_source_and_external_id_for_non_ca_rows(self):
        new_cols = COLUMNS + ["Source", "External ID", "Start Time", "Doors Time"]
        r = row(**{"URL": "https://www.ticketmaster.com/x/event/abc123",
                   "Source": "ticketmaster", "External ID": "abc123",
                   "Start Time": "21:00", "Doors Time": "20:00"})
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "concerts.csv")
            with open(path, "w", newline="", encoding="utf-8") as f:
                wcsv = csv.DictWriter(f, fieldnames=new_cols)
                wcsv.writeheader()
                wcsv.writerow(r)
            shows = list(L.upcoming_shows(path))
        self.assertEqual([(s["bands"], s["id"]) for s in shows],
                         [(["Some Band"], "ticketmaster-abc123")])


class MainMerge(unittest.TestCase):
    """times.json merge: fresh lookups replace previous times for upcoming
    shows; previous times for shows no longer upcoming are kept."""

    def test_fresh_lookup_replaces_previous_and_past_times_kept(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "concerts.csv")
            dst = os.path.join(d, "times.json")
            write_csv(src, [row()])
            previous = {"some-band-1": {"start": "18:00", "doors": "17:00"},
                        "old-show": {"start": "19:00", "doors": "18:00"}}
            ev = tm_event("Some Band", "Neptune Theatre", "Seattle", ["Some Band"])
            ev["dates"]["doorsTimes"] = {"localTime": "19:30:00"}
            ev["url"] = "https://tm.example/e1"
            with mock.patch.dict(os.environ, {"TICKETMASTER_API_KEY": "test-key"}), \
                    mock.patch.object(L, "previous_times", return_value=previous), \
                    mock.patch.object(L, "search", return_value=[ev]), \
                    redirect_stdout(StringIO()):
                L.main(src, dst)
            with open(dst, encoding="utf-8") as f:
                found = json.load(f)
        self.assertEqual(found["some-band-1"],
                         {"start": "20:00", "doors": "19:30", "url": "https://tm.example/e1"})
        self.assertEqual(found["old-show"], {"start": "19:00", "doors": "18:00"})

    def test_no_api_key_keeps_only_past_times(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "concerts.csv")
            dst = os.path.join(d, "times.json")
            write_csv(src, [row()])
            previous = {"some-band-1": {"start": "18:00"}, "old-show": {"start": "19:00"}}
            with mock.patch.dict(os.environ, {"TICKETMASTER_API_KEY": ""}), \
                    mock.patch.object(L, "previous_times", return_value=previous), \
                    redirect_stdout(StringIO()):
                L.main(src, dst)
            with open(dst, encoding="utf-8") as f:
                found = json.load(f)
        # Upcoming shows are looked up fresh (documented behaviour): without a
        # key their previous times are dropped; past shows keep theirs.
        self.assertEqual(found, {"old-show": {"start": "19:00"}})

    def test_previous_times_without_url_env(self):
        with mock.patch.dict(os.environ, {"PREVIOUS_TIMES_URL": ""}):
            self.assertEqual(L.previous_times(), {})


if __name__ == "__main__":
    unittest.main()
