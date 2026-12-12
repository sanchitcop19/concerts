import csv
import json
import os
import sys
import tempfile
import unittest
from datetime import date, datetime

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import build_upcoming_json as u

TODAY = date(2026, 12, 11)
COLUMNS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status",
           "Concert Name", "Bands Seen", "Bands Not Seen", "Venue",
           "Location", "URL"]


def row(**overrides):
    r = {"Start Date": "12/13/2026", "End Date": "", "Nonstandard Concert Type": "",
         "Status": "Upcoming", "Concert Name": "", "Bands Seen": "Some Band",
         "Bands Not Seen": "", "Venue": "Neptune Theatre",
         "Location": "Seattle, Washington, United States",
         "URL": "https://example.com/shows/some-band"}
    r.update(overrides)
    return r


class BuildUpcomingShows(unittest.TestCase):
    def test_future_and_today_included_past_excluded(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/10/2026", "Bands Seen": "Yesterday Band"}),
            row(**{"Start Date": "12/11/2026", "Bands Seen": "Today Band"}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Future Band"}),
            row(**{"Start Date": "01/01/2027", "Bands Seen": "Next Year Band"}),
        ], today=TODAY)
        self.assertEqual([s["artists"] for s in shows],
                         [["Today Band"], ["Future Band"], ["Next Year Band"]])
        self.assertEqual(shows[0]["date"], "2026-12-11")

    def test_new_columns_tolerated_and_ignored(self):
        # New-header rows (Source/External ID/Start Time/Doors Time) and
        # old-header rows (keys absent) build the identical show.
        with_new = row(**{"Source": "calendar", "External ID": "evt-1",
                          "Start Time": "20:00", "Doors Time": "19:00"})
        without_new = row()
        self.assertEqual(u.build_upcoming_shows([with_new], today=TODAY),
                         u.build_upcoming_shows([without_new], today=TODAY))

    def test_multi_day_end_date(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/13/2026", "End Date": "12/15/2026"}),
            row(**{"Start Date": "12/20/2026", "End Date": ""}),
        ], today=TODAY)
        self.assertEqual(shows[0]["endDate"], "2026-12-15")
        self.assertIsNone(shows[1]["endDate"])

    def test_unparseable_or_early_end_date_is_null(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/13/2026", "End Date": "garbage",
                   "Bands Seen": "A Band"}),
            row(**{"Start Date": "12/14/2026", "End Date": "12/01/2026",
                   "Bands Seen": "B Band"}),
        ], today=TODAY)
        self.assertEqual([s["endDate"] for s in shows], [None, None])

    def test_malformed_rows_skipped(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "13/40/2026"}),          # impossible date
            row(**{"Start Date": "not-a-date"}),
            row(**{"Start Date": ""}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": ""}),   # no artists
            row(**{"Start Date": "12/13/2026", "Bands Seen": "  /  "}),
            None,
            "not a row",
            {},
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Good Band"}),
        ], today=TODAY)
        self.assertEqual([s["artists"] for s in shows], [["Good Band"]])

    def test_no_future_shows_empty(self):
        self.assertEqual(u.build_upcoming_shows([
            row(**{"Start Date": "12/01/2026"}),
            row(**{"Start Date": "garbage"}),
        ], today=TODAY), [])
        self.assertEqual(u.build_upcoming_shows([], today=TODAY), [])
        self.assertEqual(u.build_upcoming_shows(None, today=TODAY), [])

    def test_sorted_by_date_then_artists(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/20/2026", "Bands Seen": "Zeta"}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Beta / Alpha"}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Alpha"}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Alpha / Zed"}),
        ], today=TODAY)
        self.assertEqual([(s["date"], s["artists"]) for s in shows], [
            ("2026-12-13", ["Alpha"]),
            ("2026-12-13", ["Alpha", "Zed"]),
            ("2026-12-13", ["Beta", "Alpha"]),
            ("2026-12-20", ["Zeta"]),
        ])

    def test_id_is_url_or_sync_setlists_style_fallback(self):
        shows = u.build_upcoming_shows([
            row(**{"Bands Seen": "No Url Band", "URL": ""}),
            row(**{"Bands Seen": "Has Url", "URL": "https://example.com/x"}),
        ], today=TODAY)
        by_artist = {s["artists"][0]: s for s in shows}
        self.assertEqual(by_artist["Has Url"]["id"], "https://example.com/x")
        self.assertEqual(by_artist["Has Url"]["url"], "https://example.com/x")
        # Fallback mirrors load_shows: f"{start}|{Bands Seen}|{Venue}".
        self.assertEqual(by_artist["No Url Band"]["id"],
                         "2026-12-13|No Url Band|Neptune Theatre")
        self.assertEqual(by_artist["No Url Band"]["url"], "")

    def test_artists_split_title_and_venue_trimmed(self):
        shows = u.build_upcoming_shows([row(**{
            "Bands Seen": "  Alpha / Beta  ", "Concert Name": "  Big Show ",
            "Venue": "  The Club "})], today=TODAY)
        self.assertEqual(shows[0]["artists"], ["Alpha", "Beta"])
        self.assertEqual(shows[0]["title"], "Big Show")
        self.assertEqual(shows[0]["venue"], "The Club")

    def test_location_parsing(self):
        shows = u.build_upcoming_shows([
            row(**{"Location": "Seattle, Washington, United States",
                   "Bands Seen": "A Band"}),
            row(**{"Location": "Delhi, India", "Bands Seen": "B Band"}),
            row(**{"Location": "Nowhere", "Bands Seen": "C Band"}),
            row(**{"Location": "", "Bands Seen": "D Band"}),
        ], today=TODAY)
        got = {(s["city"], s["state"], s["country"]) for s in shows}
        self.assertEqual(got, {
            ("Seattle", "Washington", "United States"),
            ("Delhi", "", "India"),
            ("Nowhere", "", ""),
            ("", "", ""),
        })

    def test_show_keys_exactly_contract(self):
        shows = u.build_upcoming_shows([row()], today=TODAY)
        self.assertEqual(set(shows[0]), {"id", "date", "endDate", "artists",
                                         "title", "venue", "city", "state",
                                         "country", "url"})


class BuildUpcomingFile(unittest.TestCase):
    def test_csv_to_json_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            csv_path = os.path.join(d, "concerts.csv")
            out_path = os.path.join(d, "upcoming.json")
            with open(csv_path, "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=COLUMNS)
                w.writeheader()
                w.writerow(row(**{"Start Date": "12/01/2026",
                                  "Bands Seen": "Past Band"}))
                w.writerow(row())
                w.writerow(row(**{"Start Date": "12/20/2026",
                                  "End Date": "12/21/2026",
                                  "Bands Seen": "Later Band"}))
            payload = u.write_upcoming(output_path=out_path, csv_path=csv_path,
                                       today=TODAY)
            self.assertEqual(payload["generatedFrom"], "data/concerts.csv")
            self.assertEqual([s["date"] for s in payload["shows"]],
                             ["2026-12-13", "2026-12-20"])
            with open(out_path, encoding="utf-8") as f:
                text = f.read()
            self.assertEqual(json.loads(text), payload)
            # Deterministic formatting: indent 2, sorted keys, trailing newline.
            self.assertEqual(text, json.dumps(payload, indent=2,
                                              ensure_ascii=False,
                                              sort_keys=True) + "\n")

    def test_no_future_in_file_gives_empty_shows(self):
        with tempfile.TemporaryDirectory() as d:
            csv_path = os.path.join(d, "concerts.csv")
            with open(csv_path, "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=COLUMNS)
                w.writeheader()
                w.writerow(row(**{"Start Date": "01/01/2020"}))
            self.assertEqual(u.build_upcoming(csv_path=csv_path, today=TODAY),
                             {"generatedFrom": "data/concerts.csv", "shows": []})


class EdgeCases(unittest.TestCase):
    def test_location_with_four_components_takes_last_as_country(self):
        shows = u.build_upcoming_shows([
            row(**{"Location": "A, B, C, D"}),
        ], today=TODAY)
        self.assertEqual((shows[0]["city"], shows[0]["state"], shows[0]["country"]),
                         ("A", "B", "D"))

    def test_end_equal_to_start_is_kept(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/13/2026", "End Date": "12/13/2026"}),
        ], today=TODAY)
        self.assertEqual(shows[0]["endDate"], "2026-12-13")

    def test_today_accepts_datetime(self):
        shows = u.build_upcoming_shows([
            row(**{"Start Date": "12/11/2026", "Bands Seen": "Today Band"}),
        ], today=datetime(2026, 12, 11, 23, 59))
        self.assertEqual([s["artists"] for s in shows], [["Today Band"]])

    def test_nonstring_inputs_guarded(self):
        self.assertEqual(u.split_bands(None), [])
        self.assertEqual(u.split_bands(123), [])
        self.assertIsNone(u.parse_us_date(None))
        self.assertIsNone(u.parse_us_date(20261213))
        self.assertEqual(u.parse_location(None), ("", "", ""))


if __name__ == "__main__":
    unittest.main()
