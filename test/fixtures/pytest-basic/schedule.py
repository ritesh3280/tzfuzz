import time
from datetime import datetime, timezone


def is_closed_today(holidays):
    today = datetime.utcnow().date().isoformat()
    return today in holidays


def tomorrow():
    return datetime.fromtimestamp(time.time() + 24 * 60 * 60)


def due_day(iso_date):
    midnight = datetime.strptime(iso_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    return datetime.fromtimestamp(midnight.timestamp()).day
