import json, os, sys, tempfile, unittest
from datetime import date

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "mcp"))
import server as m

CONCERTS_CSV = """Start Date,End Date,Nonstandard Concert Type,Status,Concert Name,Bands Seen,Bands Not Seen,Venue,Location,URL
05/12/2019,,,Past,,Russian Circles,,The Crocodile,"Seattle, Washington, United States",https://example.org/concerts/1
06/01/2021,,,Past,Summer Tour,Artist A / Opener B,Side Act,Neptune Theatre,"Seattle, Washington, United States",https://example.org/concerts/2
07/04/2099,,,Upcoming,,Future Band,,Paramount Theatre,"Seattle, Washington, United States",https://example.org/concerts/3
08/01/2022,,,Cancelled,,Never Band,,Club X,"Portland, Oregon, United States",https://example.org/concerts/4
"""

SAMPLE_CSV = """Date,Concert Name,Bands,Venue,City,State,Country
2019-03-14,Spring Kickoff,The Paper Lanterns; Nightjar,The Fillmore,San Francisco,CA,United States
"""


class McpTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.csv_path = os.path.join(self.tmp.name, "concerts.csv")
        with open(self.csv_path, "w", encoding="utf-8") as f:
            f.write(CONCERTS_CSV)
        self.state_path = os.path.join(self.tmp.name, "setlists.json")
        self.ctx = m.Context(csv_path=self.csv_path, state_path=self.state_path,
                             today=date(2026, 12, 10))

    def tearDown(self):
        self.tmp.cleanup()

    def rpc(self, method, params=None, msg_id=1):
        return m.handle_message({"jsonrpc": "2.0", "id": msg_id,
                                 "method": method, "params": params or {}}, self.ctx)

    def test_load_concerts_export_schema(self):
        concerts = m.load_concerts(self.csv_path)
        self.assertEqual([c["date"] for c in concerts],
                         ["2019-05-12", "2021-06-01", "2022-08-01", "2099-07-04"])
        show = concerts[1]
        self.assertEqual(show["bands"], ["Artist A", "Opener B"])
        self.assertEqual(show["bands_not_seen"], ["Side Act"])
        self.assertEqual(show["city"], "Seattle")
        self.assertEqual(show["concert_name"], "Summer Tour")

    def test_load_concerts_sample_schema(self):
        path = os.path.join(self.tmp.name, "sample.csv")
        with open(path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_CSV)
        (show,) = m.load_concerts(path)
        self.assertEqual(show["bands"], ["The Paper Lanterns", "Nightjar"])
        self.assertEqual(show["location"], "San Francisco, CA, United States")

    def test_search_filters(self):
        r = self.rpc("tools/call", {"name": "search_concerts",
                                    "arguments": {"artist": "opener b"}})
        hit = json.loads(r["result"]["content"][0]["text"])
        self.assertEqual(hit["total"], 1)
        self.assertEqual(hit["concerts"][0]["bands"][0], "Artist A")
        r = self.rpc("tools/call", {"name": "search_concerts", "arguments": {"year": 2019}})
        self.assertEqual(json.loads(r["result"]["content"][0]["text"])["total"], 1)

    def test_stats_exclude_cancelled(self):
        stats = self.ctx.call_tool("concert_stats", {})
        self.assertEqual(stats["total_shows"], 3)
        self.assertEqual(stats["by_year"], {"2019": 1, "2021": 1, "2099": 1})
        self.assertEqual(stats["top_artists"][0], {"artist": "Russian Circles", "shows": 1})
        self.assertEqual(stats["recent"][0]["bands"], ["Future Band"])

    def test_upcoming(self):
        up = self.ctx.call_tool("upcoming_concerts", {})
        self.assertEqual([c["bands"] for c in up["concerts"]], [["Future Band"]])

    def test_protocol_roundtrip(self):
        r = self.rpc("initialize", {"protocolVersion": "2025-03-26"})
        self.assertEqual(r["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(r["result"]["serverInfo"]["name"], "concerts")
        tools = self.rpc("tools/list")["result"]["tools"]
        self.assertEqual([t["name"] for t in tools],
                         ["search_concerts", "concert_stats", "upcoming_concerts", "get_setlist"])
        self.assertIsNone(m.handle_message(
            {"jsonrpc": "2.0", "method": "notifications/initialized"}, self.ctx))
        self.assertEqual(self.rpc("nope/nope")["error"]["code"], -32601)

    def test_resources(self):
        uris = [r["uri"] for r in self.rpc("resources/list")["result"]["resources"]]
        self.assertIn("concerts://stats", uris)
        r = self.rpc("resources/read", {"uri": "concerts://upcoming"})
        data = json.loads(r["result"]["contents"][0]["text"])
        self.assertEqual(data["concerts"][0]["venue"], "Paramount Theatre")
        self.assertEqual(self.rpc("resources/read", {"uri": "concerts://bogus"})["error"]["code"], -32002)

    def test_unknown_tool_is_tool_error(self):
        r = self.rpc("tools/call", {"name": "bogus", "arguments": {}})
        self.assertTrue(r["result"]["isError"])

    def test_get_setlist_missing_cache_and_found(self):
        concert = self.ctx.call_tool("search_concerts", {"artist": "Russian"})["concerts"][0]
        self.assertFalse(self.ctx.call_tool("get_setlist", {"concert": concert})["found"])
        state = {"shows": {concert["url"]: {"sets": [
            {"artist": "Russian Circles", "songs": [{"name": "Harper Lewis"}]}]}}}
        with open(self.state_path, "w", encoding="utf-8") as f:
            json.dump(state, f)
        found = self.ctx.call_tool("get_setlist", {"concert": concert})
        self.assertTrue(found["found"])
        self.assertEqual(found["sets"][0]["songs"][0]["name"], "Harper Lewis")

    def test_stdio_main(self):
        import io
        inp = io.StringIO("\n".join(json.dumps(x) for x in [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        ]) + "\n")
        out = io.StringIO()
        # Context inside main() defaults to the repo CSV; just check framing.
        m.main(stdin=inp, stdout=out)
        lines = [json.loads(x) for x in out.getvalue().splitlines()]
        self.assertEqual([x["id"] for x in lines], [1, 2])


if __name__ == "__main__":
    unittest.main()
