import calendar
import datetime as _datetime
import importlib.util
import json
import os
import re
import sys
import time as _time
from importlib.machinery import PathFinder

EPOCH_MS = re.compile(r"-?\d+")
ISO_WITH_OFFSET = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):(\d{2}))"
)
MAX_MS = 8_640_000_000_000_000


def fail(message):
    sys.stderr.write(f"tzfuzz: {message}\n")
    sys.stderr.flush()
    os._exit(1)


def parse_now(raw):
    if EPOCH_MS.fullmatch(raw):
        now = int(raw)
    else:
        iso = ISO_WITH_OFFSET.fullmatch(raw)
        if not iso:
            fail(
                "TZFUZZ_NOW must be epoch ms or an ISO date-time with Z or an offset "
                f'(like 2026-03-08T07:00:00Z), got "{raw}"'
            )
        year, month, day, hour, minute = (int(iso.group(i)) for i in range(1, 6))
        second = int(iso.group(6) or 0)
        millis = int((iso.group(7) or "0")[:3].ljust(3, "0"))
        sign = -1 if iso.group(9) == "-" else 1
        offset_hours, offset_minutes = int(iso.group(10) or 0), int(iso.group(11) or 0)
        end_of_day = hour == 24 and minute == 0 and second == 0 and millis == 0
        valid = (
            1 <= month <= 12
            and 1 <= day <= calendar.monthrange(year, month)[1]
            and (hour <= 23 or end_of_day)
            and minute <= 59
            and second <= 59
            and offset_hours <= 23
            and offset_minutes <= 59
        )
        if not valid:
            fail(f'TZFUZZ_NOW is not a real date and time: "{raw}"')
        days = (_datetime.date(year, month, day) - _datetime.date(1970, 1, 1)).days
        local_ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis
        now = local_ms - sign * (offset_hours * 60 + offset_minutes) * 60_000
    if abs(now) > MAX_MS:
        fail(f'TZFUZZ_NOW is not a real date and time: "{raw}"')
    return now


def clock_from_env(env):
    raw = env.get("TZFUZZ_NOW", "").strip()
    if not raw:
        return None
    now = parse_now(raw)
    tick = env.get("TZFUZZ_TICK", "").strip()
    if tick not in ("", "0", "1"):
        fail(f'TZFUZZ_TICK must be 0 (frozen) or 1 (ticking), got "{tick}"')
    zone = env.get("TZ", "").removeprefix(":")
    if zone and not zone.startswith("/") and not re.search(r"\d", zone):
        try:
            from zoneinfo import ZoneInfo

            ZoneInfo(zone)
        except Exception:
            fail(
                f'TZ="{env["TZ"]}" is not a time zone this system knows, so it would silently run as UTC. '
                "Use an IANA name like Asia/Tokyo."
            )
    return now, tick != "0"


def same_zone_as(expected):
    from zoneinfo import ZoneInfo

    zone = ZoneInfo(expected)
    year = _datetime.date.fromtimestamp(_real_time_ns() // 10**9).year
    for month in range(1, 13):
        for day in (1, 15):
            instant = calendar.timegm((year, month, day, 0, 0, 0))
            local = _time.localtime(instant).tm_gmtoff
            wanted = _datetime.datetime.fromtimestamp(instant, zone).utcoffset().total_seconds()
            if local != wanted:
                return False
    return True


def watch_zone(expected, report_file):
    real_tzset = _time.tzset
    reported = False

    def tzset():
        nonlocal reported
        real_tzset()
        if reported:
            return
        actual = os.environ.get("TZ")
        if actual is not None and actual.removeprefix(":") == expected:
            return
        try:
            if same_zone_as(expected):
                return
            reported = True
            line = {"pid": os.getpid(), "file": None, "expected": expected, "actual": actual}
            with open(report_file, "a") as out:
                out.write(json.dumps(line) + "\n")
        except Exception:
            pass

    _time.tzset = tzset


_real_time_ns = _time.time_ns


def install(now_ms, tick):
    real_localtime, real_gmtime = _time.localtime, _time.gmtime
    real_ctime, real_asctime, real_strftime = _time.ctime, _time.asctime, _time.strftime
    monotonic_ns = _time.monotonic_ns
    start_ns = now_ms * 1_000_000
    installed_at = monotonic_ns()

    def now_ns():
        return start_ns + (monotonic_ns() - installed_at) if tick else start_ns

    def seconds():
        return now_ns() / 1e9

    _time.time = seconds
    _time.time_ns = now_ns
    _time.localtime = lambda secs=None: real_localtime(seconds() if secs is None else secs)
    _time.gmtime = lambda secs=None: real_gmtime(seconds() if secs is None else secs)
    _time.ctime = lambda secs=None: real_ctime(seconds() if secs is None else secs)
    _time.asctime = lambda t=None: real_asctime(real_localtime(seconds()) if t is None else t)
    _time.strftime = lambda fmt, t=None: real_strftime(fmt, real_localtime(seconds()) if t is None else t)

    real_datetime = _datetime.datetime

    def split(ns):
        return ns // 10**9, (ns // 1000) % 10**6

    class DatetimeType(type(real_datetime)):
        def __instancecheck__(cls, obj):
            return isinstance(obj, real_datetime)

        def __subclasscheck__(cls, sub):
            return issubclass(sub, real_datetime)

    class datetime(real_datetime, metaclass=DatetimeType):
        @classmethod
        def now(cls, tz=None):
            whole, micro = split(now_ns())
            return cls.fromtimestamp(whole, tz).replace(microsecond=micro)

        @classmethod
        def utcnow(cls):
            return cls.now(_datetime.timezone.utc).replace(tzinfo=None)

    datetime.__module__ = "datetime"
    datetime.__qualname__ = "datetime"
    datetime.__name__ = "datetime.datetime"
    _datetime.datetime = datetime


def chain_project_sitecustomize():
    here = os.path.dirname(os.path.abspath(__file__))
    rest = [entry for entry in sys.path if os.path.abspath(entry or os.curdir) != here]
    spec = PathFinder.find_spec("sitecustomize", rest)
    if spec is None or spec.loader is None:
        return
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)


settings = clock_from_env(os.environ)
if settings:
    expected, report_file = os.environ.get("TZFUZZ_ZONE"), os.environ.get("TZFUZZ_REPORT")
    if expected and report_file:
        watch_zone(expected, report_file)
    install(*settings)
chain_project_sitecustomize()
