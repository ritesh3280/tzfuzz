import time
from datetime import date, datetime

from schedule import due_day, is_closed_today, tomorrow


def test_closed_on_a_holiday():
    assert is_closed_today([date.today().isoformat()])


def test_tomorrow_is_the_same_time_tomorrow():
    now = datetime.now()
    later = tomorrow()
    assert (later.date() - now.date()).days == 1
    assert later.hour == now.hour


def test_due_day_reads_the_day_from_a_date():
    assert due_day("2026-03-10") == 10


def test_the_clock_moves_while_waiting():
    before = time.time()
    time.sleep(0.05)
    assert time.time() > before


def test_fixed_dates_are_unaffected():
    assert datetime(2026, 3, 10, 12).strftime("%Y-%m-%d %H:%M") == "2026-03-10 12:00"
