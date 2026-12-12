import copy
import csv
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date
from io import StringIO
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import sync_calendar as c

CA = "https://www.concertarchives.org/sanchitcop19/concerts"
FUTURE = date(2099, 1, 1)
PAST = date(2019, 1, 1)


def exrow(**overrides):
    row = {h: "" for h in c.HEADERS}
    row.update(overrides)
    return row


def calrow(url, **overrides):
    row = {"Start Date": "01/01/2099", "Status": "Upcoming", "Bands Seen": "Feed Band",
           "Venue": "Feed Venue", "Location": "Seattle, WA", "URL": url}
    row.update(overrides)
    return row


ICS = (
    "BEGIN:VCALENDAR\r\n"
    "VERSION:2.0\r\n"
    "BEGIN:VEVENT\r\n"
    "DTSTART;VALUE=DATE:20261215\r\n"
    "SUMMARY:Russian Circles / Primitive Man @ The Showbox\r\n"
    "LOCATION:The Showbox, Seattle, Washington, United States\r\n"
    "DESCRIPTION:View on Concert Archives: " + CA + "/abc-123\r\n"
    "END:VEVENT\r\n"
    "BEGIN:VEVENT\r\n"
    "DTSTART:20990101T200000Z\r\n"
    "SUMMARY:Future Band @ Neptune Theatre\r\n"
    "LOCATION:Neptune Theatre, Seattle, Washington, United States\r\n"
    "DESCRIPTION:Tickets: " + CA + "/future-1\r\n"
    "STATUS:CONFIRMED\r\n"
    "END:VEVENT\r\n"
    "END:VCALENDAR\r\n"
)


class UnfoldUnescape(unittest.TestCase):
    def test_unfold_crlf_and_lf_continuations(self):
        self.assertEqual(c.unfold("A:one\r\n two\r\nB:three\n\tfour"),
                         ["A:onetwo", "B:threefour"])

    def test_unfold_keeps_extra_spaces_of_continuation(self):
        # Only the first folding whitespace is consumed (RFC 5545).
        self.assertEqual(c.unfold("LOCATION:Seattle, Washington, United\r\n  States"),
                         ["LOCATION:Seattle, Washington, United States"])

    def test_unescape_standard_escapes(self):
        self.assertEqual(c.unescape(r"a\,b\;c\nd\Ne\\f"), "a,b;c\nd\ne\\f")

    def test_unescape_plain_text_unchanged(self):
        self.assertEqual(c.unescape("plain text"), "plain text")


class ParseDate(unittest.TestCase):
    def test_date_only_value(self):
        self.assertEqual(c.parse_date("DTSTART;VALUE=DATE", "20261115"), date(2026, 11, 15))

    def test_floating_datetime_uses_wall_clock_date(self):
        self.assertEqual(c.parse_date("DTSTART", "20261115T200000"), date(2026, 11, 15))

    def test_tzid_datetime_uses_wall_clock_date(self):
        self.assertEqual(c.parse_date("DTSTART;TZID=America/New_York", "20261115T200000"),
                         date(2026, 11, 15))

    def test_utc_datetime_converted_to_home_tz_winter(self):
        # 04:00Z in January is 20:00 the previous evening in America/Los_Angeles.
        self.assertEqual(c.parse_date("DTSTART", "20260116T040000Z"), date(2026, 1, 15))

    def test_utc_datetime_converted_to_home_tz_summer(self):
        # 02:30Z in July is 19:30 the previous evening in PDT (UTC-7).
        self.assertEqual(c.parse_date("DTSTART", "20260702T023000Z"), date(2026, 7, 1))

    def test_utc_datetime_same_local_day(self):
        self.assertEqual(c.parse_date("DTSTART", "20261115T200000Z"), date(2026, 11, 15))


class ParseIcs(unittest.TestCase):
    def test_parses_multiple_events(self):
        events = c.parse_ics(ICS)
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["date"], date(2026, 12, 15))
        self.assertEqual(events[0]["summary"], "Russian Circles / Primitive Man @ The Showbox")
        self.assertEqual(events[1]["date"], FUTURE)
        self.assertEqual(events[1]["status"], "CONFIRMED")

    def test_unescapes_and_strips_values(self):
        text = ("BEGIN:VEVENT\nDTSTART:20261215T200000\n"
                "SUMMARY:  Band\\, The Best @ Club\\; Nine  \n"
                "END:VEVENT\n")
        (event,) = c.parse_ics(text)
        self.assertEqual(event["summary"], "Band, The Best @ Club; Nine")

    def test_ignores_unknown_properties_and_lines_outside_events(self):
        text = ("SUMMARY:Outside\nBEGIN:VCALENDAR\nBEGIN:VEVENT\n"
                "DTSTART:20261215T200000\nX-Custom:whatever\nSUMMARY:Inside\n"
                "END:VEVENT\nSUMMARY:After\nEND:VCALENDAR\n")
        events = c.parse_ics(text)
        self.assertEqual([e["summary"] for e in events], ["Inside"])
        self.assertNotIn("x-custom", events[0])

    def test_unterminated_event_is_dropped(self):
        text = "BEGIN:VEVENT\nDTSTART:20261215T200000\nSUMMARY:Never closed\n"
        self.assertEqual(c.parse_ics(text), [])

    def test_empty_text(self):
        self.assertEqual(c.parse_ics(""), [])


class ToRow(unittest.TestCase):
    def ev(self, **overrides):
        event = {"date": FUTURE, "summary": "Band @ Venue", "location": "Venue, Seattle, WA",
                 "description": "See " + CA + "/show-1", "url": ""}
        event.update(overrides)
        return event

    def test_maps_fields_and_splits_bands_venue(self):
        row = c.to_row(self.ev())
        self.assertEqual(row["Start Date"], "01/01/2099")
        self.assertEqual(row["Bands Seen"], "Band")
        self.assertEqual(row["Venue"], "Venue")
        self.assertEqual(row["Location"], "Seattle, WA")  # venue prefix stripped
        self.assertEqual(row["URL"], CA + "/show-1")

    def test_ca_url_found_in_url_field_too(self):
        row = c.to_row(self.ev(url=CA + "/show-2", description=""))
        self.assertEqual(row["URL"], CA + "/show-2")

    def test_trailing_punctuation_stripped_from_url(self):
        row = c.to_row(self.ev(description="See " + CA + "/show-3."))
        self.assertEqual(row["URL"], CA + "/show-3")

    def test_no_venue_separator_means_empty_venue(self):
        row = c.to_row(self.ev(summary="Solo Band"))
        self.assertEqual((row["Bands Seen"], row["Venue"]), ("Solo Band", ""))

    def test_last_at_sign_splits_bands_from_venue(self):
        row = c.to_row(self.ev(summary="Alpha @ Beta @ Gamma"))
        self.assertEqual((row["Bands Seen"], row["Venue"]), ("Alpha @ Beta", "Gamma"))

    def test_location_kept_when_venue_is_not_a_prefix(self):
        row = c.to_row(self.ev(location="Elsewhere, Seattle, WA"))
        self.assertEqual(row["Location"], "Elsewhere, Seattle, WA")

    def test_future_upcoming_past_and_cancelled_status(self):
        self.assertEqual(c.to_row(self.ev())["Status"], "Upcoming")
        self.assertEqual(c.to_row(self.ev(date=PAST))["Status"], "Past")
        self.assertEqual(c.to_row(self.ev(status="CANCELLED"))["Status"], "Cancelled")
        self.assertEqual(c.to_row(self.ev(status="cancelled"))["Status"], "Cancelled")

    def test_non_concert_archives_events_rejected(self):
        self.assertIsNone(c.to_row(self.ev(description="https://example.org/show")))
        self.assertIsNone(c.to_row(self.ev(description="", url="")))

    def test_missing_date_or_summary_rejected(self):
        self.assertIsNone(c.to_row({"summary": "Band", "description": CA + "/x"}))
        self.assertIsNone(c.to_row(self.ev(summary="")))
        self.assertIsNone(c.to_row(self.ev(summary=None)))


class Merge(unittest.TestCase):
    def test_new_shows_added_cancelled_new_skipped(self):
        existing = []
        added, updated, removed = c.merge(existing, [
            calrow(CA + "/1"),
            calrow(CA + "/2", Status="Cancelled"),
        ])
        self.assertEqual((added, updated, removed), (1, 0, 0))
        self.assertEqual([r["URL"] for r in existing], [CA + "/1"])
        self.assertEqual(existing[0]["Bands Seen"], "Feed Band")

    def test_existing_refreshed_but_bands_never_overwritten(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                             "Bands Seen": "Export Band", "Venue": "Old Venue",
                             "Location": "Old Town", "URL": CA + "/1"})]
        added, updated, _ = c.merge(existing, [
            calrow(CA + "/1", **{"Start Date": "02/02/2099", "Bands Seen": "Feed Band",
                                 "Venue": "New Venue", "Location": "Seattle, WA"}),
        ])
        self.assertEqual((added, updated), (0, 1))
        row = existing[0]
        self.assertEqual(row["Start Date"], "02/02/2099")
        self.assertEqual(row["Venue"], "New Venue")
        self.assertEqual(row["Location"], "Seattle, WA")
        self.assertEqual(row["Bands Seen"], "Export Band")  # export wins, always

    def test_empty_feed_fields_do_not_clobber_existing(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                             "Bands Seen": "Band", "Venue": "Keep Venue",
                             "Location": "Keep Town", "URL": CA + "/1"})]
        _, updated, _ = c.merge(existing, [
            calrow(CA + "/1", **{"Start Date": "01/01/2099", "Venue": "", "Location": ""}),
        ])
        self.assertEqual(updated, 0)
        self.assertEqual(existing[0]["Venue"], "Keep Venue")
        self.assertEqual(existing[0]["Location"], "Keep Town")

    def test_status_transitions_and_preserved_statuses(self):
        # Upcoming -> Cancelled applies; Cancelled/Rescheduled are kept as-is.
        cases = [
            ("Upcoming", "Cancelled", "Cancelled"),
            ("Upcoming", "Past", "Past"),
            ("Cancelled", "Upcoming", "Cancelled"),
            ("Rescheduled", "Cancelled", "Rescheduled"),
            ("Rescheduled", "Upcoming", "Rescheduled"),
        ]
        for before_status, feed_status, expected in cases:
            existing = [exrow(**{"Start Date": "01/01/2099", "Status": before_status,
                                 "Bands Seen": "Band", "URL": CA + "/1"})]
            c.merge(existing, [calrow(CA + "/1", Status=feed_status,
                                      **{"Start Date": "01/01/2099"})])
            self.assertEqual(existing[0]["Status"], expected, (before_status, feed_status))

    def test_rescheduled_existing_still_gets_new_date(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Rescheduled",
                             "Bands Seen": "Band", "URL": CA + "/1"})]
        c.merge(existing, [calrow(CA + "/1", **{"Start Date": "05/05/2099"})])
        self.assertEqual(existing[0]["Start Date"], "05/05/2099")
        self.assertEqual(existing[0]["Status"], "Rescheduled")

    def test_shows_deleted_from_feed_removed_no_url_rows_kept(self):
        existing = [
            exrow(**{"Start Date": "01/01/2099", "Bands Seen": "Gone", "URL": CA + "/gone"}),
            exrow(**{"Start Date": "01/01/2099", "Bands Seen": "Kept No Url"}),
            exrow(**{"Start Date": "01/01/2099", "Bands Seen": "Stays", "URL": CA + "/1"}),
        ]
        with redirect_stdout(StringIO()):
            added, updated, removed = c.merge(existing, [calrow(CA + "/1")])
        self.assertEqual(removed, 1)
        self.assertEqual(sorted(r["Bands Seen"] for r in existing), ["Kept No Url", "Stays"])

    def test_safety_cap_allows_ten_refuses_eleven(self):
        def gone_rows(n):
            return [exrow(**{"Start Date": "01/01/2020", "Bands Seen": "Band %d" % i,
                             "URL": CA + "/%d" % i}) for i in range(n)]

        existing = gone_rows(10)
        with redirect_stdout(StringIO()):
            self.assertEqual(c.merge(existing, []), (0, 0, 10))
        self.assertEqual(existing, [])

        existing = gone_rows(11)
        before = copy.deepcopy(existing)
        with self.assertRaises(SystemExit):
            c.merge(existing, [])
        self.assertEqual(existing, before)  # a refused run changes nothing

    def test_force_overrides_safety_cap(self):
        existing = [exrow(**{"Start Date": "01/01/2020", "Bands Seen": "Band %d" % i,
                             "URL": CA + "/%d" % i}) for i in range(11)]
        with redirect_stdout(StringIO()):
            self.assertEqual(c.merge(existing, [], force=True), (0, 0, 11))
        self.assertEqual(existing, [])

    def test_past_dated_upcoming_rows_flip_to_past(self):
        existing = [
            exrow(**{"Start Date": "01/01/2020", "Status": "Upcoming", "Bands Seen": "Old"}),
            exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming", "Bands Seen": "New"}),
        ]
        c.merge(existing, [])
        statuses = {r["Bands Seen"]: r["Status"] for r in existing}
        self.assertEqual(statuses, {"Old": "Past", "New": "Upcoming"})

    def test_sorted_newest_first_unparseable_dates_last(self):
        existing = [
            exrow(**{"Start Date": "garbage", "Bands Seen": "Bad Date"}),
            exrow(**{"Start Date": "01/01/2020", "Bands Seen": "Old"}),
            exrow(**{"Start Date": "06/01/2026", "Bands Seen": "New"}),
        ]
        c.merge(existing, [])
        self.assertEqual([r["Bands Seen"] for r in existing], ["New", "Old", "Bad Date"])
        self.assertEqual(c.sort_key({"Start Date": "garbage"}), date.min)

    def test_unchanged_existing_row_counts_no_update(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                             "Bands Seen": "Band", "Venue": "Feed Venue",
                             "Location": "Seattle, WA", "URL": CA + "/1"})]
        _, updated, _ = c.merge(existing, [calrow(CA + "/1", **{"Bands Seen": "Other"})])
        self.assertEqual(updated, 0)  # bands differ in feed but are never applied


class MainCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.csv_path = os.path.join(self.tmp.name, "concerts.csv")
        self.ics_path = os.path.join(self.tmp.name, "feed.ics")
        with open(self.ics_path, "w", encoding="utf-8") as f:
            f.write(ICS)
        with open(self.csv_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=c.HEADERS)
            w.writeheader()
            w.writerow(exrow(**{"Start Date": "12/15/2026", "Status": "Upcoming",
                                "Bands Seen": "Export Band", "Venue": "Old Venue",
                                "URL": CA + "/abc-123"}))

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, *args):
        with mock.patch.object(c, "CSV_PATH", self.csv_path), \
                mock.patch.object(sys, "argv", ["sync_calendar.py", *args]), \
                redirect_stdout(StringIO()):
            c.main()

    def test_ics_file_merges_into_csv(self):
        self.run_main("--ics", self.ics_path)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        by_url = {r["URL"]: r for r in rows}
        # Existing show refreshed (venue from feed), bands kept from the export.
        self.assertEqual(by_url[CA + "/abc-123"]["Bands Seen"], "Export Band")
        self.assertEqual(by_url[CA + "/abc-123"]["Venue"], "The Showbox")
        # New future show added with bands from the event title.
        self.assertEqual(by_url[CA + "/future-1"]["Bands Seen"], "Future Band")

    def test_dry_run_writes_nothing(self):
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        self.run_main("--ics", self.ics_path, "--dry-run")
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)

    def test_non_calendar_input_refused(self):
        bad = os.path.join(self.tmp.name, "bad.ics")
        with open(bad, "w", encoding="utf-8") as f:
            f.write("not a calendar")
        with self.assertRaises(SystemExit):
            self.run_main("--ics", bad)

    def test_empty_feed_leaves_existing_data_alone(self):
        empty = os.path.join(self.tmp.name, "empty.ics")
        with open(empty, "w", encoding="utf-8") as f:
            f.write("BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n")
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        with self.assertRaises(SystemExit):
            self.run_main("--ics", empty)
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)


if __name__ == "__main__":
    unittest.main()
