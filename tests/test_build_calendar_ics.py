import csv
import os
import sys
import tempfile
import unittest
from datetime import date

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import build_calendar_ics as ics

TODAY = date(2026, 12, 1)


def row(**overrides):
    r = {"Start Date": "12/20/2026", "Status": "Upcoming", "Concert Name": "",
         "Bands Seen": "Glass Harbor", "Bands Not Seen": "", "Venue": "The Fillmore",
         "Location": "San Francisco, CA",
         "URL": "https://www.concertarchives.org/x/glass-1",
         "Source": "", "External ID": "", "Start Time": "", "Doors Time": ""}
    r.update(overrides)
    return r


class BuildIcs(unittest.TestCase):
    def test_filters_and_formats(self):
        rows = [
            row(),
            row(**{"Start Date": "12/25/2026", "Bands Seen": "Nightjar",
                   "Venue": "Club, With Comma", "Location": "Seattle, WA",
                   "URL": "https://www.ticketmaster.com/n/event/abc",
                   "Source": "ticketmaster", "External ID": "abc",
                   "Start Time": "20:00", "Doors Time": "19:00"}),
            row(**{"Start Date": "01/01/2026", "Status": "Past", "Bands Seen": "Old Act"}),
            row(**{"Start Date": "12/31/2026", "Status": "Cancelled", "Bands Seen": "Nope"}),
            row(**{"Start Date": "12/31/2026", "Status": "Rescheduled", "Bands Seen": "Moved"}),
            row(**{"Start Date": "12/31/2026", "Status": "Postponed", "Bands Seen": "Later"}),
        ]
        times = {"glass-1": {"start": "21:00", "doors": "20:00"}}
        text, count = ics.build_ics(rows, times, today=TODAY)
        self.assertEqual(count, 2)
        self.assertIn("UID:glass-1@stubs.concerts", text)            # CA slug kept
        self.assertIn("UID:ticketmaster-abc@stubs.concerts", text)   # source-prefixed id
        self.assertIn("DTSTART:20261220T210000", text)                # times.json start
        self.assertIn("DTSTART:20261225T200000", text)                # CSV start wins
        self.assertIn("DTEND:20261225T230000", text)                  # 3-hour end
        self.assertIn("TRIGGER:-PT60M", text)                         # reminder at doors
        self.assertIn("Club\\, With Comma", text)                     # escaped comma
        self.assertIn("SUMMARY:Glass Harbor @ The Fillmore", text)
        self.assertNotIn("Old Act", text)
        self.assertNotIn("Nope", text)
        self.assertNotIn("Moved", text)
        self.assertNotIn("Later", text)
        self.assertTrue(text.endswith("END:VCALENDAR\r\n"))
        for line in text.split("\r\n"):
            self.assertLessEqual(len(line.encode("utf-8")), 75)

    def test_all_day_event_when_no_times_anywhere(self):
        text, count = ics.build_ics([row(**{"Start Time": "", "Doors Time": ""})], {}, today=TODAY)
        self.assertEqual(count, 1)
        self.assertIn("DTSTART;VALUE=DATE:20261220", text)
        self.assertIn("DTEND;VALUE=DATE:20261221", text)
        self.assertIn("TRIGGER:-PT60M", text)  # default reminder still present
        self.assertNotIn("DESCRIPTION:Doors", text)

    def test_invalid_csv_time_falls_back_to_times_json(self):
        r = row(**{"Start Time": "8pm", "Doors Time": "soon"})
        text, _ = ics.build_ics([r], {"glass-1": {"start": "19:30"}}, today=TODAY)
        self.assertIn("DTSTART:20261220T193000", text)

    def test_today_included_yesterday_excluded_bad_date_excluded(self):
        rows = [row(**{"Start Date": "12/01/2026", "Bands Seen": "Tonight Band"}),
                row(**{"Start Date": "11/30/2026", "Bands Seen": "Last Night Band"}),
                row(**{"Start Date": "garbage", "Bands Seen": "No Date Band"})]
        text, count = ics.build_ics(rows, {}, today=TODAY)
        self.assertEqual(count, 1)
        self.assertIn("Tonight Band", text)

    def test_doors_gap_over_twelve_hours_uses_default_trigger(self):
        r = row(**{"Start Time": "20:00", "Doors Time": "06:00"})
        text, _ = ics.build_ics([r], {}, today=TODAY)
        self.assertIn("TRIGGER:-PT60M", text)

    def test_doors_after_start_uses_default_trigger(self):
        r = row(**{"Start Time": "20:00", "Doors Time": "21:00"})
        text, _ = ics.build_ics([r], {}, today=TODAY)
        self.assertIn("TRIGGER:-PT60M", text)

    def test_stable_uid_without_url_or_external_id(self):
        r = row(**{"URL": "", "Source": "", "External ID": ""})
        first, _ = ics.build_ics([r], {}, today=TODAY)
        second, _ = ics.build_ics([r], {}, today=TODAY)
        self.assertEqual(first, second)
        self.assertIn("UID:2026-12-20-glass-harbor@stubs.concerts", first)

    def test_old_header_rows_without_new_columns(self):
        r = {"Start Date": "12/20/2026", "Status": "Upcoming", "Bands Seen": "Glass Harbor",
             "Venue": "The Fillmore", "Location": "San Francisco, CA",
             "URL": "https://www.concertarchives.org/x/glass-1"}
        text, count = ics.build_ics([r], {"glass-1": {"start": "21:00", "doors": "20:00"}},
                                   today=TODAY)
        self.assertEqual(count, 1)
        self.assertIn("DTSTART:20261220T210000", text)

    def test_esc_and_fold_helpers(self):
        self.assertEqual(ics.esc_text("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne")
        long_line = "SUMMARY:" + "x" * 200
        folded = ics.fold(long_line)
        self.assertGreater(len(folded), 1)
        self.assertTrue(all(len(f.encode("utf-8")) <= 75 for f in folded))
        self.assertTrue(all(f.startswith(" ") for f in folded[1:]))
        self.assertEqual("".join(f if i == 0 else f[1:] for i, f in enumerate(folded)), long_line)
        self.assertEqual(ics.hhmm("20:00"), "20:00")
        self.assertEqual(ics.hhmm("8pm"), "")
        self.assertEqual(ics.hhmm(""), "")
        self.assertEqual(ics.hhmm(None), "")

    def test_concert_name_title_and_bands_title(self):
        named = row(**{"Concert Name": "Glass Harbor: Winter Fest", "Bands Seen": "Glass Harbor"})
        text, _ = ics.build_ics([named], {}, today=TODAY)
        self.assertIn("SUMMARY:Glass Harbor: Winter Fest @ The Fillmore", text)
        # A concert/event name that doesn't mention the headliner loses to the bands.
        fest = row(**{"Concert Name": "Winter Fest", "Bands Seen": "Glass Harbor"})
        text, _ = ics.build_ics([fest], {}, today=TODAY)
        self.assertIn("SUMMARY:Glass Harbor @ The Fillmore", text)
        unnamed = row(**{"Concert Name": "", "Bands Seen": "Alpha / Beta"})
        text, _ = ics.build_ics([unnamed], {}, today=TODAY)
        self.assertIn("SUMMARY:Alpha / Beta @ The Fillmore", text)

    def test_main_writes_file_with_old_header_csv(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "concerts.csv")
            dst = os.path.join(d, "concerts.ics")
            fields = ["Start Date", "End Date", "Nonstandard Concert Type", "Status",
                      "Concert Name", "Bands Seen", "Bands Not Seen", "Venue", "Location", "URL"]
            with open(src, "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=fields)
                w.writeheader()
                w.writerow({k: row().get(k, "") for k in fields})
            ics.main(src, dst)
            with open(dst, encoding="utf-8", newline="") as f:
                text = f.read()
        self.assertTrue(text.startswith("BEGIN:VCALENDAR\r\n"))
        self.assertIn("UID:glass-1@stubs.concerts", text)


if __name__ == "__main__":
    unittest.main()
