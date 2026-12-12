import copy
import csv
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from io import StringIO
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import merge_email_shows as m
import sync_calendar as cal

TODAY = date(2026, 12, 11)
TM_URL = "https://www.ticketmaster.com/glass-harbor/event/xyz789"


def exrow(**overrides):
    row = {h: "" for h in cal.HEADERS}
    row.update({"Start Date": "12/20/2026", "Status": "Upcoming", "Bands Seen": "Glass Harbor",
                "Venue": "The Fillmore", "Location": "San Francisco, CA", "URL": ""})
    row.update(overrides)
    return row


def entry(**overrides):
    e = {"source": "ticketmaster", "id": "order-42", "artist": "Glass Harbor / Nightjar",
         "date": "2026-12-20", "time": "20:00", "venue": "The Fillmore",
         "city": "San Francisco, CA", "url": TM_URL}
    e.update(overrides)
    return e


class NormalizeEntry(unittest.TestCase):
    def test_full_entry(self):
        e = m.normalize_entry(entry())
        self.assertEqual(e["source"], "ticketmaster")
        self.assertEqual(e["externalId"], "order-42")
        self.assertEqual(e["date"], date(2026, 12, 20))
        self.assertEqual(e["time"], "20:00")
        self.assertEqual(e["location"], "San Francisco, CA")

    def test_alias_fields_and_derived_external_id(self):
        e = m.normalize_entry({"title": "Solo Act", "date": "01/10/2027", "venue": "Club"})
        self.assertEqual(e["source"], "ticket-email")
        self.assertIn("soloact", e["externalId"])
        e2 = m.normalize_entry({"artist": "A", "date": "2027-01-10", "eventUrl": "https://x/1",
                                "external_id": "ext-9", "startTime": "7:30 PM"})
        self.assertEqual(e2["externalId"], "ext-9")
        self.assertEqual(e2["time"], "07:30")

    def test_missing_artist_or_bad_date_skipped(self):
        self.assertIsNone(m.normalize_entry({"date": "2026-12-20"}))
        self.assertIsNone(m.normalize_entry({"artist": "X", "date": "not a date"}))
        self.assertIsNone(m.normalize_entry("not a dict"))
        self.assertIsNone(m.normalize_entry(None))


class MergeEmailShows(unittest.TestCase):
    def test_new_entry_appended_with_source_and_external_id(self):
        existing = []
        added, updated, skipped = m.merge_email_shows(existing, [entry()], today=TODAY)
        self.assertEqual((added, updated, skipped), (1, 0, 0))
        row = existing[0]
        self.assertEqual(row["Start Date"], "12/20/2026")
        self.assertEqual(row["Status"], "Upcoming")
        self.assertEqual(row["Bands Seen"], "Glass Harbor / Nightjar")
        self.assertEqual(row["Source"], "ticketmaster")
        self.assertEqual(row["External ID"], "order-42")
        self.assertEqual(row["Start Time"], "20:00")
        self.assertEqual(row["URL"], TM_URL)

    def test_same_entry_twice_is_idempotent(self):
        existing = []
        m.merge_email_shows(existing, [entry()], today=TODAY)
        before = copy.deepcopy(existing)
        added, updated, skipped = m.merge_email_shows(existing, [entry()], today=TODAY)
        self.assertEqual((added, updated), (0, 0))
        self.assertEqual(existing, before)

    def test_same_sender_ext_updates_owned_row(self):
        existing = [exrow(Source="ticketmaster", **{"External ID": "order-42",
                                                    "Bands Seen": "Glass Harbour (typo)"})]
        added, updated, _ = m.merge_email_shows(existing, [entry()], today=TODAY)
        self.assertEqual((added, updated), (0, 1))
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Bands Seen"], "Glass Harbor / Nightjar")

    def test_dedupes_against_ca_row_by_url_and_keeps_ca_bands(self):
        ca_url = "https://www.concertarchives.org/x/glass-1"
        existing = [exrow(**{"Bands Seen": "Glass Harbor", "URL": TM_URL})]
        added, updated, _ = m.merge_email_shows(existing, [entry()], today=TODAY)
        self.assertEqual(added, 0)
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Bands Seen"], "Glass Harbor")  # existing bands kept
        self.assertEqual(existing[0]["Start Time"], "20:00")          # gap filled

    def test_dedupes_by_fuzzy_artist_date_venue(self):
        existing = [exrow(**{"Bands Seen": "Glass Harbor / Nightjar"})]
        added, _, _ = m.merge_email_shows(existing, [entry(url="")], today=TODAY)
        self.assertEqual((added, len(existing)), (0, 1))

    def test_fuzzy_requires_same_date_and_venue(self):
        existing = [exrow()]
        e = entry(date="2026-12-21", url="")
        added, _, _ = m.merge_email_shows(existing, [e], today=TODAY)
        self.assertEqual(added, 1)  # different date: a different show
        existing = [exrow()]
        added, _, _ = m.merge_email_shows(existing, [entry(venue="Elsewhere Hall", url="")], today=TODAY)
        self.assertEqual(added, 1)  # different venue: not merged

    def test_two_senders_same_show_fuzzy_merge_into_one_row(self):
        existing = []
        entries = [entry(),
                   entry(source="bandsintown", id="evt-99", url="https://www.bandsintown.com/e/99")]
        added, _, _ = m.merge_email_shows(existing, entries, today=TODAY)
        self.assertEqual(added, 1)
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Source"], "ticketmaster")  # first sender owns it

    def test_never_deletes_rows_by_absence(self):
        existing = [exrow(Source="ticketmaster", **{"External ID": "order-42"})]
        added, updated, skipped = m.merge_email_shows(existing, [], today=TODAY)
        self.assertEqual((added, updated), (0, 0))
        self.assertEqual(len(existing), 1)

    def test_bad_entries_skipped_good_ones_kept(self):
        existing = []
        added, _, skipped = m.merge_email_shows(
            existing, [{"artist": "", "date": "2026-12-20"}, "junk", entry()], today=TODAY)
        self.assertEqual((added, skipped), (1, 2))
        self.assertEqual(len(existing), 1)

    def test_rescheduled_and_cancelled_status_preserved(self):
        for status in ("Rescheduled", "Cancelled"):
            existing = [exrow(Source="ticketmaster", Status=status, **{"External ID": "order-42"})]
            m.merge_email_shows(existing, [entry()], today=TODAY)
            self.assertEqual(existing[0]["Status"], status)

    def test_past_entry_added_as_past(self):
        existing = []
        m.merge_email_shows(existing, [entry(date="2026-01-05")], today=TODAY)
        self.assertEqual(existing[0]["Status"], "Past")

    def test_old_header_existing_rows_tolerated(self):
        old = {"Start Date": "12/20/2026", "End Date": "", "Nonstandard Concert Type": "",
               "Status": "Upcoming", "Concert Name": "", "Bands Seen": "Glass Harbor",
               "Bands Not Seen": "", "Venue": "The Fillmore", "Location": "San Francisco, CA",
               "URL": ""}
        existing = [old]
        added, _, _ = m.merge_email_shows(existing, [entry(url="")], today=TODAY)
        self.assertEqual((added, len(existing)), (0, 1))
        for h in cal.HEADERS:
            self.assertIn(h, existing[0])


class AddedShowsDedupe(unittest.TestCase):
    def added_pseudo(self, **overrides):
        row = {"Start Date": "12/20/2026", "Bands Seen": "Glass Harbor / Nightjar",
               "Concert Name": "", "Venue": "The Fillmore", "URL": "https://example.org/added-copy"}
        row.update(overrides)
        return row

    def test_entry_matching_app_added_show_is_skipped(self):
        existing = []
        added, updated, skipped = m.merge_email_shows(
            existing, [entry(url="")], today=TODAY, added_rows=[self.added_pseudo()])
        self.assertEqual((added, updated, skipped), (0, 0, 1))
        self.assertEqual(existing, [])

    def test_url_match_against_app_added_show_is_skipped(self):
        existing = []
        e = entry(url="https://example.org/added-copy")
        _, _, skipped = m.merge_email_shows(existing, [e], today=TODAY,
                                            added_rows=[self.added_pseudo()])
        self.assertEqual((len(existing), skipped), (0, 1))

    def test_nonmatching_entry_still_added(self):
        existing = []
        added, _, skipped = m.merge_email_shows(
            existing, [entry(date="2026-12-21", url="")], today=TODAY,
            added_rows=[self.added_pseudo()])
        self.assertEqual((added, skipped, len(existing)), (1, 0, 1))

    def test_added_show_rows_loader_tolerates_problems(self):
        with tempfile.TemporaryDirectory() as d:
            missing = os.path.join(d, "added.json")
            self.assertEqual(m.added_show_rows(missing), [])
            with open(missing, "w", encoding="utf-8") as f:
                f.write("{not json")
            self.assertEqual(m.added_show_rows(missing), [])
            with open(missing, "w", encoding="utf-8") as f:
                json.dump({"shows": [
                    {"id": "a-1", "date": "2026-12-20", "bands": ["Glass Harbor"],
                     "venue": "The Fillmore", "url": "https://x/1"},
                    {"id": "a-2", "date": "garbage", "bands": ["Nope"]},
                    {"id": "a-3", "date": "2027-01-01", "title": "Title Only", "venue": "Hall"},
                ]}, f)
            rows = m.added_show_rows(missing)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["Start Date"], "12/20/2026")
        self.assertEqual(rows[1]["Bands Seen"], "Title Only")


class MainCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.csv_path = os.path.join(self.tmp.name, "concerts.csv")
        self.json_path = os.path.join(self.tmp.name, "email-shows.json")
        with open(self.csv_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=cal.HEADERS)
            w.writeheader()
            w.writerow(exrow())

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, *args):
        with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            return m.main(["--csv", self.csv_path, "--json", self.json_path, *args])

    def test_missing_json_is_clean_noop(self):
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        self.assertEqual(self.run_main(), 0)
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)

    def test_invalid_json_fails_loudly_without_touching_csv(self):
        with open(self.json_path, "w", encoding="utf-8") as f:
            f.write("{not json")
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        self.assertEqual(self.run_main(), 2)
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)

    def test_merge_writes_csv_and_rerun_is_stable(self):
        with open(self.json_path, "w", encoding="utf-8") as f:
            json.dump([entry()], f)
        self.assertEqual(self.run_main(), 0)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 1)  # fuzzy-matched the seeded row, no duplicate
        with open(self.csv_path, encoding="utf-8") as f:
            after_first = f.read()
        self.assertEqual(self.run_main(), 0)
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), after_first)

    def test_entry_matching_sibling_added_json_is_skipped(self):
        # Brand-new band/venue not in the CSV, but already added in the app:
        # main() loads the sibling added.json and skips creating a duplicate.
        new_entry = entry(artist="App Added Band", venue="App Hall", url="", date="2026-12-22")
        with open(self.json_path, "w", encoding="utf-8") as f:
            json.dump([new_entry], f)
        with open(os.path.join(self.tmp.name, "added.json"), "w", encoding="utf-8") as f:
            json.dump({"shows": [{"id": "a-1", "date": "2026-12-22", "bands": ["App Added Band"],
                                  "venue": "App Hall"}]}, f)
        self.assertEqual(self.run_main(), 0)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 1)  # only the seeded row; no duplicate created

    def test_dry_run_writes_nothing(self):
        with open(self.json_path, "w", encoding="utf-8") as f:
            json.dump([entry(artist="Brand New Band", venue="New Hall", url="")], f)
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        self.assertEqual(self.run_main("--dry-run"), 0)
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)


if __name__ == "__main__":
    unittest.main()
