import csv
import io
import os
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from io import StringIO
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import sync_calendar as cal
import sync_songkick as s

TODAY = date(2026, 12, 11)


def sk_event(eid=12345, artist="Glass Harbor", venue="The Fillmore", **overrides):
    ev = {
        "id": eid,
        "type": "concert",
        "displayName": f"{artist} at {venue}",
        "start": {"date": "2026-12-20", "time": "20:00:00", "datetime": "2026-12-20T20:00:00-08:00"},
        "performance": [{"artist": {"id": 1, "displayName": artist, "uri": "https://www.songkick.com/artists/1"},
                          "billingIndex": 1, "billing": "headline"}],
        "venue": {"id": 9, "displayName": venue, "city": {"displayName": "San Francisco, CA, US"}},
        "location": {"city": "San Francisco, CA, US"},
        "uri": f"https://www.songkick.com/concerts/{eid}-glass-harbor-at-the-fillmore",
    }
    ev.update(overrides)
    return ev


def page_payload(events, total=None, per_page=50, page=1):
    rp = {"status": "ok", "results": {"event": events}, "page": page, "perPage": per_page}
    if total is not None:
        rp["totalEntries"] = total
    return {"resultsPage": rp}


def exrow(**overrides):
    row = {h: "" for h in cal.HEADERS}
    row.update({"Start Date": "12/20/2026", "Status": "Upcoming", "Bands Seen": "Glass Harbor",
                "Venue": "The Fillmore", "Location": "San Francisco, CA", "URL": ""})
    row.update(overrides)
    return row


class EntryFromEvent(unittest.TestCase):
    def test_full_event(self):
        e = s.entry_from_event(sk_event())
        self.assertEqual(e, {
            "source": "songkick", "id": "12345", "artist": "Glass Harbor",
            "date": "2026-12-20", "time": "20:00", "venue": "The Fillmore",
            "city": "San Francisco, CA, US",
            "url": "https://www.songkick.com/concerts/12345-glass-harbor-at-the-fillmore",
        })

    def test_performances_sorted_by_billing_and_deduped(self):
        ev = sk_event()
        ev["performance"] = [
            {"artist": {"displayName": "Opener"}, "billingIndex": 2},
            {"artist": {"displayName": "Glass Harbor"}, "billingIndex": 1},
            {"artist": {"displayName": "Glass Harbor"}, "billingIndex": 3},
        ]
        self.assertEqual(s.entry_from_event(ev)["artist"], "Glass Harbor / Opener")

    def test_displayname_and_datetime_fallbacks(self):
        ev = sk_event()
        ev["performance"] = []
        ev["start"] = {"datetime": "2026-12-20T19:30:00-08:00"}
        ev["venue"] = {"displayName": "The Fillmore"}  # no city sub-object
        e = s.entry_from_event(ev)
        self.assertEqual(e["artist"], "Glass Harbor")
        self.assertEqual(e["date"], "2026-12-20")
        self.assertEqual(e["time"], "19:30")
        self.assertEqual(e["city"], "San Francisco, CA, US")  # from location.city

    def test_unusable_events_rejected(self):
        self.assertIsNone(s.entry_from_event({"start": {"date": "2026-12-20"}}))  # no id
        self.assertIsNone(s.entry_from_event(sk_event(start={"date": "nope"})))
        ev = sk_event()
        ev["performance"] = []
        ev["displayName"] = ""
        self.assertIsNone(s.entry_from_event(ev))
        self.assertIsNone(s.entry_from_event("not a dict"))

    def test_calendar_url_shape(self):
        url = s.calendar_url("some user", "KEY123", page=2)
        parsed = urllib.parse.urlparse(url)
        self.assertEqual(parsed.path, "/api/3.0/users/some%20user/calendar.json")
        q = urllib.parse.parse_qs(parsed.query)
        self.assertEqual(q, {"reason": ["attendance"], "apikey": ["KEY123"],
                             "per_page": ["50"], "page": ["2"]})


class FetchEntries(unittest.TestCase):
    def test_pagination_until_total_covered(self):
        pages = {1: page_payload([sk_event(eid=i) for i in range(1, 51)], total=75, page=1),
                 2: page_payload([sk_event(eid=i) for i in range(51, 76)], total=75, page=2)}
        requested = []

        def fake_get_page(page):
            requested.append(page)
            return pages[page]

        entries = s.fetch_entries("user", "key", get_page=fake_get_page)
        self.assertEqual(requested, [1, 2])
        self.assertEqual(len(entries), 75)
        self.assertEqual(entries[0]["id"], "1")
        self.assertEqual(entries[-1]["id"], "75")

    def test_stops_on_short_page_without_total(self):
        requested = []

        def fake_get_page(page):
            requested.append(page)
            return page_payload([sk_event(eid=1), sk_event(eid=1)], page=page)  # dup id

        entries = s.fetch_entries("user", "key", get_page=fake_get_page)
        self.assertEqual(requested, [1])
        self.assertEqual(len(entries), 1)  # duplicate id deduped

    def test_single_event_dict_wrapped(self):
        payload = page_payload(sk_event(eid=7), total=1, page=1)
        self.assertEqual([e["id"] for e in s.entries_from_payload(payload)], ["7"])

    def test_error_status_raises(self):
        payload = {"resultsPage": {"status": "error", "results": {}}}
        with self.assertRaises(s.SongkickError):
            s.entries_from_payload(payload)

    def test_http_error_becomes_songkick_error(self):
        err = urllib.error.HTTPError("https://x", 403, "Forbidden", {}, io.BytesIO(b""))
        with mock.patch.object(s.urllib.request, "urlopen", side_effect=err):
            with self.assertRaises(s.SongkickError) as ctx:
                s.get_json("https://example.org/cal.json")
        self.assertIn("403", str(ctx.exception))


class MergeSongkick(unittest.TestCase):
    def test_adds_songkick_row(self):
        existing = []
        added, _, _ = s.merge_songkick(existing, [s.entry_from_event(sk_event())], today=TODAY)
        self.assertEqual(added, 1)
        self.assertEqual(existing[0]["Source"], "songkick")
        self.assertEqual(existing[0]["External ID"], "12345")
        self.assertEqual(existing[0]["Start Time"], "20:00")

    def test_dedupes_against_ca_row_by_fuzzy(self):
        existing = [exrow(URL="https://www.concertarchives.org/x/glass-1")]
        added, _, _ = s.merge_songkick(existing, [s.entry_from_event(sk_event())], today=TODAY)
        self.assertEqual((added, len(existing)), (0, 1))
        self.assertEqual(existing[0]["Start Time"], "20:00")
        self.assertEqual(existing[0]["Source"], "")  # CA row keeps its identity

    def test_entry_matching_app_added_show_skipped(self):
        existing = []
        added_rows = [{"Start Date": "12/20/2026", "Bands Seen": "Glass Harbor",
                       "Concert Name": "", "Venue": "The Fillmore", "URL": ""}]
        added, updated, skipped = s.merge_songkick(
            existing, [s.entry_from_event(sk_event())], today=TODAY, added_rows=added_rows)
        self.assertEqual((added, updated, skipped), (0, 0, 1))
        self.assertEqual(existing, [])

    def test_never_deletes_by_absence(self):
        existing = [exrow(Source="songkick", **{"External ID": "12345"})]
        added, updated, skipped = s.merge_songkick(existing, [], today=TODAY)
        self.assertEqual((added, updated, skipped), (0, 0, 0))
        self.assertEqual(len(existing), 1)


class MainCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.csv_path = os.path.join(self.tmp.name, "concerts.csv")
        with open(self.csv_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=cal.HEADERS)
            w.writeheader()
            w.writerow(exrow())

    def tearDown(self):
        self.tmp.cleanup()

    def read_text(self):
        with open(self.csv_path, encoding="utf-8") as f:
            return f.read()

    def test_no_secrets_is_clean_noop(self):
        before = self.read_text()
        with mock.patch.dict(os.environ, {"SONGKICK_API_KEY": "", "SONGKICK_USERNAME": ""}), \
                redirect_stdout(StringIO()):
            self.assertEqual(s.main(["--csv", self.csv_path]), 0)
        self.assertEqual(self.read_text(), before)

    def test_only_one_secret_is_clean_noop(self):
        before = self.read_text()
        with mock.patch.dict(os.environ, {"SONGKICK_API_KEY": "k", "SONGKICK_USERNAME": ""}), \
                redirect_stdout(StringIO()):
            self.assertEqual(s.main(["--csv", self.csv_path]), 0)
        self.assertEqual(self.read_text(), before)

    def test_with_secrets_merges_and_writes(self):
        entries = [s.entry_from_event(sk_event())]
        with mock.patch.dict(os.environ, {"SONGKICK_API_KEY": "k", "SONGKICK_USERNAME": "u"}), \
                mock.patch.object(s, "fetch_entries", return_value=entries) as fetch, \
                redirect_stdout(StringIO()):
            self.assertEqual(s.main(["--csv", self.csv_path]), 0)
        fetch.assert_called_once_with("u", "k")
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 1)  # fuzzy-matched seeded row
        self.assertEqual(rows[0]["Start Time"], "20:00")

    def test_entry_matching_sibling_added_json_skipped(self):
        import json as _json
        entries = [s.entry_from_event(sk_event(artist="App Band", venue="App Hall"))]
        with open(os.path.join(self.tmp.name, "added.json"), "w", encoding="utf-8") as f:
            _json.dump({"shows": [{"id": "a-1", "date": "2026-12-20", "bands": ["App Band"],
                                   "venue": "App Hall"}]}, f)
        with mock.patch.dict(os.environ, {"SONGKICK_API_KEY": "k", "SONGKICK_USERNAME": "u"}), \
                mock.patch.object(s, "fetch_entries", return_value=entries), \
                redirect_stdout(StringIO()):
            self.assertEqual(s.main(["--csv", self.csv_path]), 0)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            self.assertEqual(len(list(csv.DictReader(f))), 1)  # seeded row only

    def test_fetch_failure_returns_2_and_leaves_csv(self):
        before = self.read_text()
        with mock.patch.dict(os.environ, {"SONGKICK_API_KEY": "k", "SONGKICK_USERNAME": "u"}), \
                mock.patch.object(s, "fetch_entries", side_effect=s.SongkickError("HTTP 401")), \
                redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            self.assertEqual(s.main(["--csv", self.csv_path]), 2)
        self.assertEqual(self.read_text(), before)


if __name__ == "__main__":
    unittest.main()
