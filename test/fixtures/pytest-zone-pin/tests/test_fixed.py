from datetime import datetime


def test_reads_only_a_fixed_date():
    assert datetime(2026, 3, 10, 12).isoformat() == "2026-03-10T12:00:00"
