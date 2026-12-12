import csv
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import build_taste_profile as t

COLUMNS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status",
           "Concert Name", "Bands Seen", "Bands Not Seen", "Venue",
           "Location", "URL"]


def row(**overrides):
    r = {"Start Date": "12/13/2026", "End Date": "", "Nonstandard Concert Type": "",
         "Status": "Past", "Concert Name": "", "Bands Seen": "Some Band",
         "Bands Not Seen": "", "Venue": "Neptune Theatre",
         "Location": "Seattle, Washington, United States",
         "URL": "https://example.com/shows/some-band"}
    r.update(overrides)
    return r


class BuildTasteProfile(unittest.TestCase):
    def test_counts_and_last_date(self):
        p = t.build_taste_profile([
            row(**{"Start Date": "01/05/2020", "Bands Seen": "Alpha / Beta"}),
            row(**{"Start Date": "03/01/2021", "Bands Seen": "Alpha"}),
            row(**{"Start Date": "02/01/2021", "Bands Seen": "Beta"}),
        ])
        self.assertEqual(p["totalShows"], 3)
        self.assertEqual(p["generatedFrom"], "data/concerts.csv")
        self.assertEqual(p["topArtists"], [
            {"name": "Alpha", "count": 2, "lastDate": "2021-03-01"},
            {"name": "Beta", "count": 2, "lastDate": "2021-02-01"},
        ])

    def test_ties_order_by_name_then_capped_at_25(self):
        rows = [row(**{"Bands Seen": "Band {:02d}".format(i)}) for i in range(30)]
        rows.append(row(**{"Bands Seen": "Band 29"}))  # most frequent wins outright
        p = t.build_taste_profile(rows)
        self.assertEqual(len(p["topArtists"]), 25)
        self.assertEqual(p["topArtists"][0],
                         {"name": "Band 29", "count": 2, "lastDate": "2026-12-13"})
        self.assertEqual([a["name"] for a in p["topArtists"][1:4]],
                         ["Band 00", "Band 01", "Band 02"])

    def test_anchor_is_max_date_not_today(self):
        # File order is scrambled and every date is in the past; the anchor is
        # still the CSV max, never the run date.
        p = t.build_taste_profile([
            row(**{"Start Date": "05/01/2019"}),
            row(**{"Start Date": "01/01/2018"}),
            row(**{"Start Date": "11/30/2019"}),
        ])
        self.assertEqual(p["anchorDate"], "2019-11-30")

    def test_malformed_rows_skipped_everywhere(self):
        p = t.build_taste_profile([
            row(**{"Start Date": "13/40/2026", "Bands Seen": "Bad Date Band",
                   "Venue": "Nowhere Hall"}),
            row(**{"Start Date": "not-a-date"}),
            row(**{"Start Date": ""}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": ""}),
            row(**{"Start Date": "12/13/2026", "Bands Seen": "  /  "}),
            None,
            "not a row",
            {},
            row(**{"Start Date": "12/13/2026", "Bands Seen": "Good Band"}),
        ])
        self.assertEqual(p["totalShows"], 1)
        self.assertEqual(p["anchorDate"], "2026-12-13")
        self.assertEqual([a["name"] for a in p["topArtists"]], ["Good Band"])
        self.assertEqual([v["name"] for v in p["topVenues"]], ["Neptune Theatre"])
        self.assertEqual(p["recentArtists"],
                         [{"name": "Good Band", "date": "2026-12-13"}])

    def test_empty_input(self):
        for rows in ([], None):
            p = t.build_taste_profile(rows)
            self.assertEqual(p, {"generatedFrom": "data/concerts.csv",
                                 "anchorDate": None, "totalShows": 0,
                                 "topArtists": [], "topVenues": [],
                                 "recentArtists": []})

    def test_normalization_groups_variants_first_seen_display_wins(self):
        p = t.build_taste_profile([
            row(**{"Start Date": "01/01/2020",
                   "Bands Seen": "The Pineapple Thief"}),
            row(**{"Start Date": "01/02/2020",
                   "Bands Seen": "pineapple thief!"}),
            row(**{"Start Date": "01/03/2020",
                   "Bands Seen": "Beyoncé"}),
            row(**{"Start Date": "01/04/2020", "Bands Seen": "beyonce"}),
        ])
        by_name = {a["name"]: a for a in p["topArtists"]}
        self.assertEqual(sorted(by_name), ["Beyoncé", "The Pineapple Thief"])
        self.assertEqual(by_name["The Pineapple Thief"]["count"], 2)
        self.assertEqual(by_name["The Pineapple Thief"]["lastDate"], "2020-01-02")
        self.assertEqual(by_name["Beyoncé"]["count"], 2)

    def test_duplicate_artist_in_one_row_counts_once(self):
        p = t.build_taste_profile([
            row(**{"Bands Seen": "Alpha / alpha / Alpha"}),
        ])
        self.assertEqual(p["totalShows"], 1)
        self.assertEqual(p["topArtists"],
                         [{"name": "Alpha", "count": 1, "lastDate": "2026-12-13"}])

    def test_venues_counts_ties_and_raw_location_city(self):
        p = t.build_taste_profile([
            row(**{"Venue": "Neptune Theatre", "Bands Seen": "A Band"}),
            row(**{"Venue": "The Crocodile", "Bands Seen": "B Band",
                   "Location": "Seattle, Washington, United States"}),
            row(**{"Venue": "neptune theatre!", "Bands Seen": "C Band"}),
            row(**{"Venue": "", "Bands Seen": "D Band",  # venue-less: no venue stat
                   "Location": "Nowhere, Somewhere"}),
        ])
        self.assertEqual(p["totalShows"], 4)
        self.assertEqual(p["topVenues"], [
            {"name": "Neptune Theatre",
             "city": "Seattle, Washington, United States", "count": 2},
            {"name": "The Crocodile",
             "city": "Seattle, Washington, United States", "count": 1},
        ])

    def test_recent_artists_window_distinct_and_date_order(self):
        rows = []
        # 25 rows, newest first in the file (not assumed, but a useful case),
        # then one old row with a band that must fall outside the window.
        for i in range(25):
            rows.append(row(**{"Start Date": "01/{:02d}/2025".format(25 - i),
                               "Bands Seen": "Band {:02d}".format(i)}))
        # Repeat the newest band on the second-newest row: distinct, first wins.
        rows[1] = row(**{"Start Date": "01/24/2025", "Bands Seen": "Band 00 / Extra"})
        rows.append(row(**{"Start Date": "01/01/2010", "Bands Seen": "Ancient Band"}))
        p = t.build_taste_profile(rows)
        recent = p["recentArtists"]
        self.assertEqual(recent[0], {"name": "Band 00", "date": "2025-01-25"})
        self.assertEqual(recent[1], {"name": "Extra", "date": "2025-01-24"})
        self.assertNotIn("Ancient Band", [r["name"] for r in recent])
        self.assertNotIn("Band 20", [r["name"] for r in recent])  # beyond 20 rows
        self.assertEqual(len(recent), 20)  # 20 rows, 21 listings, 1 duplicate

    def test_recent_artists_same_date_keeps_file_order(self):
        p = t.build_taste_profile([
            row(**{"Start Date": "06/01/2024", "Bands Seen": "First Listed"}),
            row(**{"Start Date": "06/01/2024", "Bands Seen": "Second Listed"}),
            row(**{"Start Date": "06/02/2024", "Bands Seen": "Newest"}),
        ])
        self.assertEqual([r["name"] for r in p["recentArtists"]],
                         ["Newest", "First Listed", "Second Listed"])

    def test_output_keys_exactly_contract(self):
        p = t.build_taste_profile([row()])
        self.assertEqual(set(p), {"generatedFrom", "anchorDate", "totalShows",
                                  "topArtists", "topVenues", "recentArtists"})
        self.assertEqual(set(p["topArtists"][0]), {"name", "count", "lastDate"})
        self.assertEqual(set(p["topVenues"][0]), {"name", "city", "count"})
        self.assertEqual(set(p["recentArtists"][0]), {"name", "date"})


class BuildTasteProfileFile(unittest.TestCase):
    def test_csv_to_json_round_trip_and_idempotent_write(self):
        with tempfile.TemporaryDirectory() as d:
            csv_path = os.path.join(d, "concerts.csv")
            out_path = os.path.join(d, "taste-profile.json")
            with open(csv_path, "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=COLUMNS)
                w.writeheader()
                w.writerow(row(**{"Start Date": "12/01/2026",
                                  "Bands Seen": "Past Band"}))
                w.writerow(row())
                w.writerow(row(**{"Start Date": "garbage",
                                  "Bands Seen": "Skipped Band"}))
            payload = t.write_profile(output_path=out_path, csv_path=csv_path)
            with open(out_path, encoding="utf-8") as f:
                text = f.read()
            self.assertEqual(json.loads(text), payload)
            self.assertEqual(payload["totalShows"], 2)
            self.assertEqual(payload["anchorDate"], "2026-12-13")
            # Deterministic formatting: indent 2, sorted keys, trailing newline.
            self.assertEqual(text, json.dumps(payload, indent=2,
                                              ensure_ascii=False,
                                              sort_keys=True) + "\n")
            again = t.write_profile(output_path=out_path, csv_path=csv_path)
            self.assertEqual(again, payload)
            with open(out_path, encoding="utf-8") as f:
                self.assertEqual(f.read(), text)


class EdgeCases(unittest.TestCase):
    def test_iso_dates_accepted_and_nonstrings_guarded(self):
        p = t.build_taste_profile([
            row(**{"Start Date": "2026-12-13", "Bands Seen": "ISO Band"}),
        ])
        self.assertEqual(p["totalShows"], 1)
        self.assertEqual(p["anchorDate"], "2026-12-13")
        self.assertIsNone(t.parse_date(None))
        self.assertEqual(t.normalize(None), "")
        self.assertEqual(t.split_bands(None), [])

    def test_top_venues_capped_at_25(self):
        rows = [row(**{"Venue": "Venue {:02d}".format(i)}) for i in range(30)]
        p = t.build_taste_profile(rows)
        self.assertEqual(len(p["topVenues"]), 25)

    def test_venue_grouping_ignores_leading_the_and_punctuation(self):
        p = t.build_taste_profile([
            row(**{"Venue": "Neptune Theatre", "Bands Seen": "A Band"}),
            row(**{"Venue": "the neptune theatre!", "Bands Seen": "B Band"}),
        ])
        self.assertEqual(p["topVenues"], [
            {"name": "Neptune Theatre",
             "city": "Seattle, Washington, United States", "count": 2}])


if __name__ == "__main__":
    unittest.main()
