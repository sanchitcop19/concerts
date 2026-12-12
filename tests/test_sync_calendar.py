import copy
import csv
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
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


GENERIC_ICS = (
    "BEGIN:VCALENDAR\r\n"
    "VERSION:2.0\r\n"
    "BEGIN:VEVENT\r\n"
    "UID:evt-123@google.com\r\n"
    "DTSTART;TZID=America/Los_Angeles:20990110T200000\r\n"
    "SUMMARY:Glass Harbor / Nightjar @ The Fillmore\r\n"
    "LOCATION:The Fillmore, San Francisco, California, United States\r\n"
    "DESCRIPTION:Doors 7:00 PM. Tickets: https://www.ticketmaster.com/glass-harbor/event/xyz\r\n"
    "END:VEVENT\r\n"
    "BEGIN:VEVENT\r\n"
    "UID:evt-124@google.com\r\n"
    "DTSTART;VALUE=DATE:20990111\r\n"
    "SUMMARY:Mom's birthday\r\n"
    "END:VEVENT\r\n"
    "END:VCALENDAR\r\n"
)

OLD_HEADERS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status", "Concert Name",
               "Bands Seen", "Bands Not Seen", "Venue", "Location", "URL"]


def feedrow(**overrides):
    row = {h: "" for h in c.HEADERS}
    row.update({"Start Date": "01/01/2099", "Status": "Upcoming", "Bands Seen": "Feed Band",
                "Venue": "Feed Venue", "Location": "Seattle, WA", "URL": "",
                "Source": "calendar", "External ID": "", "Start Time": "", "Doors Time": ""})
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

    def test_parse_date_time_returns_time(self):
        self.assertEqual(c.parse_date_time("DTSTART;VALUE=DATE", "20261115"),
                         (date(2026, 11, 15), None))
        self.assertEqual(c.parse_date_time("DTSTART", "20270112T040000Z"),
                         (date(2027, 1, 11), "20:00"))  # UTC -> previous evening PT
        self.assertEqual(c.parse_date_time("DTSTART;TZID=America/New_York", "20261115T200000"),
                         (date(2026, 11, 15), "20:00"))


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

    def test_captures_uid_and_start_time(self):
        events = c.parse_ics(GENERIC_ICS)
        self.assertEqual(events[0]["uid"], "evt-123@google.com")
        self.assertEqual(events[0]["time"], "20:00")
        self.assertEqual(events[1]["time"], None)  # all-day: no time

    def test_generic_feed_rows(self):
        rows = [r for r in map(c.to_row, c.parse_ics(GENERIC_ICS)) if r]
        self.assertEqual(len(rows), 1)  # birthday is not a show
        self.assertEqual(rows[0]["Source"], "calendar")
        self.assertEqual(rows[0]["External ID"], "evt-123@google.com")
        self.assertEqual(rows[0]["Start Time"], "20:00")
        self.assertEqual(rows[0]["Doors Time"], "19:00")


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

    def test_non_show_events_rejected(self):
        # No " @ " title, no ticket/setlist link, no Concert Archives link: not a show.
        self.assertIsNone(c.to_row(self.ev(summary="Mom's birthday",
                                           description="https://example.org/show")))
        self.assertIsNone(c.to_row(self.ev(summary="Solo Band", description="", url="")))

    def test_generic_at_title_counts_as_calendar_show(self):
        # The unified intake: "Bands @ Venue" from any calendar counts, even
        # without a recognised ticket link (previously rejected).
        row = c.to_row(self.ev(description="https://example.org/show"))
        self.assertEqual(row["Source"], "calendar")
        self.assertEqual(row["URL"], "https://example.org/show")
        row = c.to_row(self.ev(description="", url=""))
        self.assertEqual(row["Source"], "calendar")
        self.assertEqual(row["External ID"], "")  # no UID on the event

    def test_ticket_link_without_at_title_counts(self):
        for hint in ("Tickets: https://www.ticketmaster.com/x/event/1",
                     "https://www.songkick.com/concerts/1",
                     "Photos on setlist.fm/stats",
                     "via Bandsintown",
                     "see concertarchives.org/bands"):
            row = c.to_row(self.ev(summary="Solo Band", description=hint, url=""))
            self.assertIsNotNone(row, hint)
            self.assertEqual(row["Source"], "calendar", hint)

    def test_non_ca_row_uses_uid_and_times(self):
        row = c.to_row(self.ev(summary="Glass Harbor / Nightjar @ The Fillmore",
                               description="Doors 7:00 PM. Tickets: https://www.ticketmaster.com/g/event/xyz",
                               url="", time="20:00", uid="evt-123@google.com",
                               location="The Fillmore, San Francisco, CA"))
        self.assertEqual(row["Source"], "calendar")
        self.assertEqual(row["External ID"], "evt-123@google.com")
        self.assertEqual(row["Bands Seen"], "Glass Harbor / Nightjar")
        self.assertEqual(row["Venue"], "The Fillmore")
        self.assertEqual(row["Location"], "San Francisco, CA")
        self.assertEqual(row["Start Time"], "20:00")
        self.assertEqual(row["Doors Time"], "19:00")
        self.assertEqual(row["URL"], "https://www.ticketmaster.com/g/event/xyz")

    def test_ca_row_source_and_empty_external_id_and_times(self):
        row = c.to_row(self.ev(time="20:00", uid="ca-uid@google.com",
                               description="Doors open at 7pm. " + CA + "/x"))
        self.assertEqual(row["Source"], "concertarchives")
        self.assertEqual(row["External ID"], "")  # CA rows key by URL, not UID
        self.assertEqual(row["Start Time"], "20:00")
        self.assertEqual(row["Doors Time"], "19:00")

    def test_doors_equal_to_start_is_dropped(self):
        row = c.to_row(self.ev(description="Doors 8pm. " + CA + "/x", time="20:00"))
        self.assertEqual(row["Start Time"], "20:00")
        self.assertEqual(row["Doors Time"], "")

    def test_event_url_precedence(self):
        self.assertEqual(c.event_url({"url": "https://www.ticketmaster.com/a",
                                      "description": "x " + CA + "/ca-1"}), CA + "/ca-1")
        self.assertEqual(c.event_url({"url": "https://www.ticketmaster.com/a",
                                      "description": "https://example.org/other"}),
                         "https://www.ticketmaster.com/a")
        self.assertEqual(c.event_url({"url": "", "description": "see https://example.org/t."}),
                         "https://example.org/t")
        self.assertEqual(c.event_url({"url": "", "description": "no links"}), "")

    def test_is_concert_event_negatives(self):
        self.assertFalse(c.is_concert_event({"date": FUTURE, "summary": "Lunch with Sam",
                                             "description": "", "url": ""}))
        self.assertFalse(c.is_concert_event({"summary": "Band @ Venue", "description": "", "url": ""}))
        self.assertFalse(c.is_concert_event({"date": FUTURE, "summary": "", "description": CA + "/x"}))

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


class MergeMultiFeed(unittest.TestCase):
    def test_multi_feed_both_added_distinctly(self):
        existing = []
        added, updated, removed = c.merge(existing, [
            feedrow(Source="concertarchives", URL=CA + "/1", **{"Bands Seen": "CA Band"}),
            feedrow(Source="calendar", **{"External ID": "evt-1", "Bands Seen": "Cal Band",
                                          "Start Date": "01/10/2099", "Start Time": "20:00"}),
        ], fetched_sources={"concertarchives", "calendar"})
        self.assertEqual((added, updated, removed), (2, 0, 0))
        self.assertEqual(sorted(r["Source"] for r in existing), ["calendar", "concertarchives"])

    def test_ca_deletion_does_not_touch_calendar_rows(self):
        existing = [
            exrow(**{"Start Date": "01/01/2099", "Bands Seen": "Gone CA", "URL": CA + "/gone"}),
            feedrow(**{"External ID": "evt-1", "Bands Seen": "Cal Show"}),
        ]
        cal_row = existing[1]
        with redirect_stdout(StringIO()):
            added, updated, removed = c.merge(
                existing, [feedrow(Source="concertarchives", URL=CA + "/stay",
                                   **{"Bands Seen": "Stay CA"})],
                fetched_sources={"concertarchives"})
        self.assertEqual(removed, 1)
        self.assertIn(cal_row, existing)
        self.assertNotIn("Gone CA", [r["Bands Seen"] for r in existing])

    def test_calendar_deletion_does_not_touch_ca_rows(self):
        ca = exrow(**{"Start Date": "01/01/2099", "Bands Seen": "CA Show", "URL": CA + "/1"})
        existing = [ca,
                    feedrow(**{"External ID": "evt-gone", "Bands Seen": "Cal Gone"}),
                    feedrow(**{"External ID": "evt-stay", "Bands Seen": "Cal Stay",
                               "Start Date": "01/02/2099"})]
        with redirect_stdout(StringIO()):
            _, _, removed = c.merge(existing, [feedrow(**{"External ID": "evt-stay",
                                                          "Bands Seen": "Cal Stay",
                                                          "Start Date": "01/02/2099"})],
                                    fetched_sources={"calendar"})
        self.assertEqual(removed, 1)
        self.assertIn(ca, existing)
        self.assertEqual(sorted(r["Bands Seen"] for r in existing), ["CA Show", "Cal Stay"])

    def test_calendar_sync_never_deletes_manual_email_or_songkick_rows(self):
        manual = exrow(**{"Start Date": "01/01/2099", "Bands Seen": "Manual Show"})
        email = feedrow(Source="ticketmaster", **{"External ID": "order-1",
                                                  "Bands Seen": "Email Show"})
        songkick = feedrow(Source="songkick", **{"External ID": "12345",
                                                 "Bands Seen": "Songkick Show"})
        existing = [manual, email, songkick]
        with redirect_stdout(StringIO()):
            _, _, removed = c.merge(existing, [feedrow(**{"External ID": "evt-new",
                                                          "Bands Seen": "New Cal"})],
                                    fetched_sources={"calendar"})
        self.assertEqual(removed, 0)
        for r in (manual, email, songkick):
            self.assertIn(r, existing)

    def test_uid_keyed_edit_updates_not_duplicates(self):
        existing = [feedrow(**{"External ID": "evt-1", "Bands Seen": "Old Name",
                               "Start Date": "01/01/2099", "Venue": "Old Venue"})]
        added, updated, removed = c.merge(existing, [
            feedrow(**{"External ID": "evt-1", "Bands Seen": "New Name",
                       "Start Date": "02/02/2099", "Venue": "New Venue",
                       "Start Time": "21:00", "Doors Time": "20:00"})],
            fetched_sources={"calendar"})
        self.assertEqual((added, updated, removed), (0, 1, 0))
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Bands Seen"], "New Name")  # calendar-owned follows title
        self.assertEqual(existing[0]["Start Date"], "02/02/2099")
        self.assertEqual(existing[0]["Start Time"], "21:00")

    def test_calendar_event_fuzzy_matches_ca_row_fills_times_keeps_bands(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                             "Bands Seen": "Russian Circles / Primitive Man",
                             "Venue": "The Showbox", "Location": "Seattle, WA",
                             "URL": CA + "/rc-1"})]
        added, updated, _ = c.merge(existing, [
            feedrow(**{"External ID": "evt-9",
                       "Bands Seen": "Russian Circles (bands not seen)",
                       "Venue": "The Showbox", "Start Time": "20:00", "Doors Time": "19:00"})],
            fetched_sources={"calendar"})
        self.assertEqual((added, updated), (0, 1))
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Bands Seen"], "Russian Circles / Primitive Man")
        self.assertEqual(existing[0]["Start Time"], "20:00")
        self.assertEqual(c.row_source(existing[0]), "concertarchives")

    def test_same_run_ca_and_calendar_events_for_one_show_dedupe(self):
        existing = []
        added, _, _ = c.merge(existing, [
            feedrow(Source="concertarchives", URL=CA + "/rc-1",
                    **{"Bands Seen": "Russian Circles", "Venue": "The Showbox"}),
            feedrow(Source="calendar", **{"External ID": "evt-9",
                                          "Bands Seen": "Russian Circles",
                                          "Venue": "The Showbox",
                                          "Start Time": "20:00", "Doors Time": "19:00"}),
        ], fetched_sources={"concertarchives", "calendar"})
        self.assertEqual(added, 1)
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Start Time"], "20:00")
        self.assertEqual(c.row_source(existing[0]), "concertarchives")

    def test_sourceless_row_matched_by_uid_event_adopts_identity(self):
        existing = [exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                             "Bands Seen": "Manual Band", "Venue": "Feed Venue",
                             "Location": "Seattle, WA"})]
        added, _, _ = c.merge(existing, [feedrow(**{"External ID": "evt-7",
                                                    "Bands Seen": "Manual Band"})],
                              fetched_sources={"calendar"})
        self.assertEqual(added, 0)
        self.assertEqual(len(existing), 1)
        self.assertEqual(existing[0]["Source"], "calendar")
        self.assertEqual(existing[0]["External ID"], "evt-7")

    def test_safety_cap_across_feeds_and_nothing_changes_on_refusal(self):
        existing = [exrow(**{"Start Date": "01/01/2020", "Bands Seen": "CA %d" % i,
                             "URL": CA + "/%d" % i}) for i in range(6)]
        existing += [feedrow(**{"Start Date": "01/01/2020", "Bands Seen": "Cal %d" % i,
                                "External ID": "evt-%d" % i}) for i in range(6)]
        existing.append(exrow(**{"Start Date": "01/01/2099", "Status": "Upcoming",
                                 "Bands Seen": "Stay", "Venue": "Old Venue", "URL": CA + "/stay"}))
        before = copy.deepcopy(existing)
        with self.assertRaises(SystemExit):
            c.merge(existing, [feedrow(Source="concertarchives", URL=CA + "/stay",
                                       **{"Bands Seen": "Stay", "Venue": "New Venue"})],
                    fetched_sources={"concertarchives", "calendar"})
        self.assertEqual(existing, before)  # venue update rolled back too
        with redirect_stdout(StringIO()):
            _, _, removed = c.merge(existing, [feedrow(Source="concertarchives", URL=CA + "/stay",
                                                       **{"Bands Seen": "Stay",
                                                          "Venue": "New Venue"})],
                                    force=True, fetched_sources={"concertarchives", "calendar"})
        self.assertEqual(removed, 12)

    def test_old_header_rows_normalized_and_matched(self):
        old = {"Start Date": "01/01/2099", "End Date": "", "Nonstandard Concert Type": "",
               "Status": "Upcoming", "Concert Name": "", "Bands Seen": "Export Band",
               "Bands Not Seen": "", "Venue": "Old Venue", "Location": "Old Town",
               "URL": CA + "/1"}
        existing = [old]
        c.merge(existing, [calrow(CA + "/1", **{"Venue": "New Venue"})])
        for h in c.HEADERS:
            self.assertIn(h, existing[0])
        self.assertEqual(existing[0]["Source"], "")
        self.assertEqual(existing[0]["Venue"], "New Venue")
        self.assertEqual(existing[0]["Bands Seen"], "Export Band")
        self.assertEqual(c.row_source(existing[0]), "concertarchives")

    def test_row_source_inference(self):
        self.assertEqual(c.row_source({"URL": CA + "/x"}), "concertarchives")
        self.assertEqual(c.row_source({"URL": "", "Source": " Calendar "}), "calendar")
        self.assertEqual(c.row_source({"URL": "https://example.org/x"}), "")
        self.assertEqual(c.row_source({}), "")

    def test_cancelled_new_calendar_event_skipped_cancelled_existing_marked(self):
        existing = []
        added, _, _ = c.merge(existing, [feedrow(Status="Cancelled", **{"External ID": "evt-c"})],
                              fetched_sources={"calendar"})
        self.assertEqual((added, len(existing)), (0, 0))
        existing = [feedrow(**{"External ID": "evt-c"})]
        c.merge(existing, [feedrow(Status="Cancelled", **{"External ID": "evt-c"})],
                fetched_sources={"calendar"})
        self.assertEqual(existing[0]["Status"], "Cancelled")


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

    def test_old_header_csv_migrates_to_new_header(self):
        with open(self.csv_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=OLD_HEADERS)
            w.writeheader()
            w.writerow({"Start Date": "12/15/2026", "End Date": "", "Nonstandard Concert Type": "",
                        "Status": "Upcoming", "Concert Name": "", "Bands Seen": "Export Band",
                        "Bands Not Seen": "", "Venue": "Old Venue", "Location": "",
                        "URL": CA + "/abc-123"})
        self.run_main("--ics", self.ics_path)
        with open(self.csv_path, encoding="utf-8") as f:
            header = f.readline().strip()
        self.assertEqual(header, ",".join(c.HEADERS))
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        by_url = {r["URL"]: r for r in rows}
        self.assertEqual(by_url[CA + "/abc-123"]["Bands Seen"], "Export Band")
        self.assertEqual(by_url[CA + "/abc-123"]["Venue"], "The Showbox")
        self.assertEqual(by_url[CA + "/abc-123"]["Source"], "")
        self.assertEqual(by_url[CA + "/future-1"]["Source"], "concertarchives")
        self.assertEqual(by_url[CA + "/future-1"]["Start Time"], "12:00")  # 20:00Z in Pacific

    def test_multiple_ics_files_merge_both_feeds(self):
        generic = os.path.join(self.tmp.name, "generic.ics")
        with open(generic, "w", encoding="utf-8") as f:
            f.write(GENERIC_ICS)
        self.run_main("--ics", self.ics_path, "--ics", generic)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        by_ext = {r["External ID"]: r for r in rows if r["External ID"]}
        self.assertEqual(by_ext["evt-123@google.com"]["Source"], "calendar")
        self.assertEqual(by_ext["evt-123@google.com"]["Bands Seen"], "Glass Harbor / Nightjar")
        self.assertEqual(by_ext["evt-123@google.com"]["Doors Time"], "19:00")
        self.assertNotIn("evt-124@google.com", by_ext)  # birthday filtered
        self.assertEqual({r["URL"] for r in rows} >= {CA + "/abc-123", CA + "/future-1"}, True)

    def test_env_feeds_both_fetched(self):
        generic = GENERIC_ICS
        with mock.patch.dict(os.environ, {"CALENDAR_ICS_URL": "https://example.ca/feed.ics",
                                          "CONCERTS_CALENDAR_ICS_URL": "https://example.org/cal.ics"}), \
                mock.patch.object(c, "fetch_feed_text", side_effect=[ICS, generic]) as fetch, \
                mock.patch.object(c, "CSV_PATH", self.csv_path), \
                mock.patch.object(sys, "argv", ["sync_calendar.py"]), \
                redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            c.main()
        self.assertEqual(fetch.call_count, 2)
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertIn("evt-123@google.com", {r["External ID"] for r in rows})

    def test_one_env_feed_failing_still_syncs_the_other(self):
        with mock.patch.dict(os.environ, {"CALENDAR_ICS_URL": "https://example.ca/feed.ics",
                                          "CONCERTS_CALENDAR_ICS_URL": "https://example.org/cal.ics"}), \
                mock.patch.object(c, "fetch_feed_text",
                                  side_effect=[c.FeedError("HTTP 403"), GENERIC_ICS]), \
                mock.patch.object(c, "CSV_PATH", self.csv_path), \
                mock.patch.object(sys, "argv", ["sync_calendar.py"]), \
                redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            c.main()
        with open(self.csv_path, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        urls = {r["URL"] for r in rows}
        self.assertIn(CA + "/abc-123", urls)  # CA row not deleted: its feed never arrived
        self.assertIn("evt-123@google.com", {r["External ID"] for r in rows})

    def test_no_feed_env_exits(self):
        with open(self.csv_path, encoding="utf-8") as f:
            before = f.read()
        with mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(c, "CSV_PATH", self.csv_path), \
                mock.patch.object(sys, "argv", ["sync_calendar.py"]), \
                redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            with self.assertRaises(SystemExit):
                c.main()
        with open(self.csv_path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)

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
