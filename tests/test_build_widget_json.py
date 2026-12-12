import csv
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta
from io import StringIO

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import build_widget_json as w

COLUMNS = ["Start Date", "End Date", "Nonstandard Concert Type", "Status",
           "Concert Name", "Bands Seen", "Bands Not Seen", "Venue",
           "Location", "URL"]
TODAY = datetime.now(w.TZ).date()


def fmt(d):
    return d.strftime("%m/%d/%Y")


def row(**overrides):
    r = {"Start Date": fmt(TODAY + timedelta(days=30)), "End Date": "",
         "Nonstandard Concert Type": "", "Status": "Upcoming", "Concert Name": "",
         "Bands Seen": "Future Band", "Bands Not Seen": "", "Venue": "Neptune Theatre",
         "Location": "Seattle, Washington, United States",
         "URL": "https://www.concertarchives.org/x/future-1"}
    r.update(overrides)
    return r


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)


def build(rows, times=None, times_text=None):
    """Run main() on temp files; return the parsed widget dict."""
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "concerts.csv")
        dst = os.path.join(d, "widget.json")
        write_csv(src, rows)
        times_path = None
        if times is not None or times_text is not None:
            times_path = os.path.join(d, "times.json")
            with open(times_path, "w", encoding="utf-8") as f:
                f.write(times_text if times_text is not None else json.dumps(times))
        with redirect_stdout(StringIO()):
            w.main(src, dst, times_path)
        with open(dst, encoding="utf-8") as f:
            return json.load(f)


class Helpers(unittest.TestCase):
    def test_col_first_nonempty_wins_and_strips(self):
        self.assertEqual(w.col({"A": " x ", "B": "y"}, "A", "B"), "x")
        self.assertEqual(w.col({"A": " ", "B": " y "}, "A", "B"), "y")
        self.assertEqual(w.col({"A": None}, "A", "Missing"), "")
        self.assertEqual(w.col({}, "A"), "")

    def test_parse_date_formats(self):
        self.assertEqual(w.parse_date("12/13/2026").isoformat(), "2026-12-13")
        self.assertEqual(w.parse_date("2026-12-13").isoformat(), "2026-12-13")
        self.assertEqual(w.parse_date("12/13/26").isoformat(), "2026-12-13")
        self.assertEqual(w.parse_date(" 12/13/2026 ").isoformat(), "2026-12-13")

    def test_parse_date_invalid(self):
        for bad in ("", "garbage", "13/40/2026", "2026-13-01"):
            self.assertIsNone(w.parse_date(bad), bad)

    def test_split_bands_separators_and_dedupe(self):
        self.assertEqual(w.split_bands("A / B"), ["A", "B"])
        self.assertEqual(w.split_bands("A|B"), ["A", "B"])
        self.assertEqual(w.split_bands("A;B"), ["A", "B"])
        self.assertEqual(w.split_bands(" A / B / A "), ["A", "B"])
        self.assertEqual(w.split_bands(""), [])
        self.assertEqual(w.split_bands("A/B"), ["A/B"])  # slash needs spaces


class MainFiltering(unittest.TestCase):
    def test_upcoming_past_and_excluded_statuses(self):
        out = build([
            row(),  # upcoming future: listed
            row(**{"Start Date": fmt(TODAY - timedelta(days=30)), "Status": "Past",
                   "Bands Seen": "Past Band", "URL": "https://x/past-1"}),
            row(**{"Status": "Cancelled", "Bands Seen": "Nope Band"}),
            row(**{"Status": "Canceled", "Bands Seen": "Nope 2"}),
            row(**{"Status": "Rescheduled", "Bands Seen": "Nope 3"}),
            row(**{"Status": "POSTPONED", "Bands Seen": "Nope 4"}),
        ])
        self.assertEqual(out["attended"], 1)  # only the Past row
        self.assertEqual([s["title"] for s in out["upcoming"]], ["Future Band"])

    def test_stale_upcoming_skipped_not_counted(self):
        out = build([
            row(**{"Start Date": fmt(TODAY - timedelta(days=1)),
                   "Bands Seen": "Stale Band"}),
        ])
        self.assertEqual(out["upcoming"], [])
        self.assertEqual(out["attended"], 0)

    def test_missing_status_uses_date(self):
        out = build([
            row(**{"Status": "", "Bands Seen": "Future NoStatus"}),
            row(**{"Status": "", "Start Date": fmt(TODAY - timedelta(days=5)),
                   "Bands Seen": "Past NoStatus"}),
            row(**{"Status": "", "Start Date": "garbage", "Bands Seen": "Bad Date"}),
        ])
        self.assertEqual([s["title"] for s in out["upcoming"]], ["Future NoStatus"])
        self.assertEqual(out["attended"], 1)  # past-dated no-status row only

    def test_today_counts_as_upcoming(self):
        out = build([row(**{"Start Date": fmt(TODAY), "Bands Seen": "Tonight Band"})])
        self.assertEqual([s["title"] for s in out["upcoming"]], ["Tonight Band"])
        self.assertEqual(out["upcoming"][0]["date"], TODAY.isoformat())

    def test_past_status_row_with_bad_date_still_counts_attended(self):
        # Documented current behaviour: a "Past" row increments `attended`
        # regardless of whether its date parses.
        out = build([row(**{"Start Date": "garbage", "Status": "Past",
                            "Bands Seen": "Bad Date Past"})])
        self.assertEqual(out["attended"], 1)
        self.assertEqual(out["upcoming"], [])


class MainShape(unittest.TestCase):
    def test_entry_fields_title_with_city_id(self):
        out = build([row(**{"Bands Seen": "Headliner / Opener / Closer",
                            "URL": "https://www.concertarchives.org/x/show-9/"})])
        (show,) = out["upcoming"]
        self.assertEqual(show["title"], "Headliner")
        self.assertEqual(show["with"], ["Opener", "Closer"])
        self.assertEqual(show["venue"], "Neptune Theatre")
        self.assertEqual(show["city"], "Seattle")
        self.assertEqual(show["id"], "show-9")  # trailing slash stripped

    def test_title_falls_back_to_concert_name_then_concert(self):
        out = build([
            row(**{"Bands Seen": "", "Concert Name": "Named Show",
                   "URL": "https://x/named"}),
            row(**{"Bands Seen": "", "Concert Name": "", "Bands Not Seen": "Side Act",
                   "URL": "https://x/side"}),
        ])
        titles = sorted(s["title"] for s in out["upcoming"])
        self.assertEqual(titles, ["Named Show", "Side Act"])

    def test_bands_not_seen_used_when_bands_seen_empty(self):
        out = build([row(**{"Bands Seen": "", "Bands Not Seen": "Only Side",
                            "Start Date": fmt(TODAY + timedelta(days=31))})])
        self.assertEqual(out["upcoming"][0]["title"], "Only Side")

    def test_sorted_by_date_and_capped_at_12(self):
        rows = [row(**{"Start Date": fmt(TODAY + timedelta(days=100 - i)),
                       "Bands Seen": "Band %02d" % i,
                       "URL": "https://x/band-%02d" % i}) for i in range(15)]
        out = build(rows)
        self.assertEqual(len(out["upcoming"]), 12)
        dates = [s["date"] for s in out["upcoming"]]
        self.assertEqual(dates, sorted(dates))
        self.assertEqual(out["upcoming"][0]["date"],
                         (TODAY + timedelta(days=86)).isoformat())  # earliest kept

    def test_generated_timestamp_present(self):
        out = build([row()])
        # Format is wall-clock dependent; check it parses as ISO with tz.
        parsed = datetime.fromisoformat(out["generated"])
        self.assertIsNotNone(parsed.tzinfo)

    def test_empty_csv(self):
        out = build([])
        self.assertEqual(out["attended"], 0)
        self.assertEqual(out["upcoming"], [])


class TimesMerge(unittest.TestCase):
    def test_start_and_doors_come_from_times_json_by_id(self):
        out = build([row()], times={"future-1": {"start": "20:00", "doors": "19:00",
                                                "url": "https://tm.example/x"}})
        (show,) = out["upcoming"]
        self.assertEqual(show["start"], "20:00")
        self.assertEqual(show["doors"], "19:00")
        self.assertNotIn("url", show)  # widget only carries start/doors

    def test_partial_times_and_unknown_id(self):
        out = build([
            row(),
            row(**{"Bands Seen": "Other Band", "URL": "https://x/other-2",
                   "Start Date": fmt(TODAY + timedelta(days=31))}),
        ], times={"future-1": {"start": "20:00"}})
        by_title = {s["title"]: s for s in out["upcoming"]}
        self.assertEqual(by_title["Future Band"]["start"], "20:00")
        self.assertNotIn("doors", by_title["Future Band"])
        self.assertNotIn("start", by_title["Other Band"])

    def test_missing_or_invalid_times_file_is_tolerated(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "concerts.csv")
            dst = os.path.join(d, "widget.json")
            write_csv(src, [row()])
            with redirect_stdout(StringIO()):
                w.main(src, dst, os.path.join(d, "does-not-exist.json"))
            with open(dst, encoding="utf-8") as f:
                self.assertNotIn("start", json.load(f)["upcoming"][0])
            bad = os.path.join(d, "bad.json")
            with open(bad, "w", encoding="utf-8") as f:
                f.write("{not json")
            with redirect_stdout(StringIO()):
                w.main(src, dst, bad)
            with open(dst, encoding="utf-8") as f:
                self.assertNotIn("start", json.load(f)["upcoming"][0])


class ShowId(unittest.TestCase):
    def test_canonical_ids(self):
        self.assertEqual(w.show_id({"URL": "https://www.concertarchives.org/sanchitcop19/concerts/abc-def"}), "abc-def")
        self.assertEqual(w.show_id({"URL": "https://www.ticketmaster.com/x/event/abc", "Source": "ticketmaster", "External ID": "abc"}),
                         "ticketmaster-abc")
        self.assertEqual(w.show_id({"URL": "https://example.com/show/xyz"}), "xyz")
        self.assertEqual(w.show_id({}), "")
        # App-added shows (added_shows.merge ID column) keep their id verbatim.
        self.assertEqual(w.show_id({"ID": "a-new", "URL": "https://www.concertarchives.org/x/y"}), "a-new")

    def test_old_header_row_without_new_columns(self):
        # DictReader on the old 10-column header: no Source/External ID keys at all.
        r = row()
        self.assertEqual(w.show_id(r), "future-1")

    def test_new_header_row_csv_times_beat_times_json(self):
        new_cols = COLUMNS + ["Source", "External ID", "Start Time", "Doors Time"]
        r = row(**{"URL": "https://www.ticketmaster.com/x/event/abc123",
                   "Source": "ticketmaster", "External ID": "abc123",
                   "Start Time": "21:00", "Doors Time": "20:00"})
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "concerts.csv")
            dst = os.path.join(d, "widget.json")
            times_path = os.path.join(d, "times.json")
            with open(src, "w", newline="", encoding="utf-8") as f:
                wr = csv.DictWriter(f, fieldnames=new_cols)
                wr.writeheader()
                wr.writerow(r)
            with open(times_path, "w", encoding="utf-8") as f:
                json.dump({"ticketmaster-abc123": {"start": "18:00", "doors": "17:00"}}, f)
            with redirect_stdout(StringIO()):
                w.main(src, dst, times_path)
            with open(dst, encoding="utf-8") as f:
                out = json.load(f)
        (show,) = out["upcoming"]
        self.assertEqual(show["id"], "ticketmaster-abc123")
        self.assertEqual(show["start"], "21:00")   # CSV wins over times.json
        self.assertEqual(show["doors"], "20:00")


if __name__ == "__main__":
    unittest.main()
