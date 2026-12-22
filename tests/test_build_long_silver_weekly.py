from __future__ import annotations

import csv
import importlib.util
import tempfile
import unittest
from pathlib import Path


ROOT_DIR = Path(__file__).resolve().parents[1]
SCRIPT_PATH = ROOT_DIR / "scripts" / "build_long_silver_weekly.py"

spec = importlib.util.spec_from_file_location("build_long_silver_weekly", SCRIPT_PATH)
assert spec and spec.loader
weekly_builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(weekly_builder)


class BuildLongSilverWeeklyTests(unittest.TestCase):
    def test_iso_utc_emits_millisecond_z_timestamps(self) -> None:
        self.assertEqual(weekly_builder.iso_utc(928368000000), "1999-06-03T00:00:00.000Z")
        self.assertEqual(weekly_builder.iso_utc(928540799999), "1999-06-04T23:59:59.999Z")

    def test_aggregate_weekly_normalizes_ohlc_anomalies_and_sorts_rows(self) -> None:
        # Friday row arrives before Monday row; Monday open exceeds reported high,
        # and Friday close falls below reported low.
        daily_rows = [
            {
                "timestamp": 929059200000,  # 1999-06-11 (Friday)
                "open": 5.05,
                "high": 5.12,
                "low": 4.98,
                "close": 4.89,  # below reported low
                "volume": 310.25,
            },
            {
                "timestamp": 928713600000,  # 1999-06-07 (Monday)
                "open": 5.21,  # above reported high
                "high": 5.15,
                "low": 4.95,
                "close": 5.10,
                "volume": 200.5,
            },
        ]

        weekly_rows = weekly_builder.aggregate_weekly(daily_rows)
        self.assertEqual(len(weekly_rows), 1)
        row = weekly_rows[0]

        self.assertEqual(row["open_time"], 928713600000)
        self.assertEqual(row["close_time"], 929145599999)
        self.assertEqual(row["open_time_utc"], "1999-06-07T00:00:00.000Z")
        self.assertEqual(row["close_time_utc"], "1999-06-11T23:59:59.999Z")
        self.assertEqual(row["open"], "5.21")
        self.assertEqual(row["high"], "5.21")
        self.assertEqual(row["low"], "4.89")
        self.assertEqual(row["close"], "4.89")
        self.assertEqual(row["volume"], "510.75")

        open_val = float(row["open"])
        high_val = float(row["high"])
        low_val = float(row["low"])
        close_val = float(row["close"])
        self.assertLessEqual(low_val, min(open_val, close_val))
        self.assertGreaterEqual(high_val, max(open_val, close_val))

    def test_read_daily_rows_and_write_weekly_csv_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            daily_csv = tmp_path / "daily.csv"
            daily_csv.write_text(
                "timestamp,open,high,low,close,volume\n"
                "928368000000,4.995,4.99,4.87,4.85,297.0\n",
                encoding="utf-8",
            )

            daily_rows = weekly_builder.read_daily_rows(daily_csv)
            weekly_rows = weekly_builder.aggregate_weekly(daily_rows)
            out_csv = tmp_path / "weekly.csv"
            weekly_builder.write_weekly_csv(out_csv, weekly_rows)

            with out_csv.open("r", encoding="utf-8") as handle:
                parsed = list(csv.DictReader(handle))

            self.assertEqual(len(parsed), 1)
            self.assertEqual(parsed[0]["high"], "4.995")
            self.assertEqual(parsed[0]["low"], "4.85")
            self.assertEqual(parsed[0]["open_time_utc"], "1999-06-03T00:00:00.000Z")


if __name__ == "__main__":
    unittest.main()
