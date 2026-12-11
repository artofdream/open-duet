"""When a routine runs: schedule kinds, next occurrences, and a plain-language
summary. Pure: no database, no clock (callers pass `after`).

Kinds and their `spec`:

    cron      {"expression": "0 9 * * 1-5"}           five fields, Sunday = 0
    weekdays  {"days": [1, 2, 3, 4, 5], "time": "09:00"}
    interval  {"every_minutes": 90, "anchor": "<ISO datetime>"}
    once      {"at": "<ISO datetime>"}                no offset: the routine's zone
    manual    {}                                      Run now and webhooks only

Wall-clock kinds (cron, weekdays) are evaluated in the routine's IANA zone. A
time inside a spring-forward gap fires after the gap at the same offset; a
time in the repeated autumn hour fires once, at its first occurrence. Interval
counts elapsed minutes from its anchor and ignores clock changes.
"""

import re
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.services.schedule_service import _crontab_trigger

KINDS = ("cron", "weekdays", "interval", "once", "manual", "limit_reset")
MIN_INTERVAL_MINUTES = 5
MAX_INTERVAL_MINUTES = 7 * 24 * 60
DAY_NAMES = ("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")
_TIME = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
# Bounds the search when every candidate falls on a skipped repeated hour.
_MAX_SKIPS = 200
_MAX_INTERVAL_SKIPS = 20_000


class InvalidSchedule(ValueError):
    pass


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        raise InvalidSchedule(f"Unknown timezone: {name!r}") from None


def _parse_datetime(value, tz: ZoneInfo, what: str) -> datetime:
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, str) and value.strip():
        try:
            moment = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            raise InvalidSchedule(f"{what} must be an ISO date and time") from None
    else:
        raise InvalidSchedule(f"{what} is required")
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=tz)
    return moment.astimezone(UTC)


def _days(value) -> list[int]:
    if not isinstance(value, list) or not value:
        raise InvalidSchedule("Choose at least one day")
    days = set()
    for day in value:
        if not isinstance(day, int) or isinstance(day, bool) or not 0 <= day <= 6:
            raise InvalidSchedule("Days are numbers from 0 (Sunday) to 6 (Saturday)")
        days.add(day)
    return sorted(days)


def normalize(kind: str, spec: dict | None, timezone: str, *, now: datetime) -> dict:
    """A clean copy of `spec` for `kind`, or InvalidSchedule saying what is wrong."""
    tz = zone(timezone)
    spec = dict(spec or {})
    if kind == "cron":
        expression = spec.get("expression")
        if not isinstance(expression, str) or len(expression.split()) != 5:
            raise InvalidSchedule("A cron expression has five fields: minute hour day month weekday")
        expression = " ".join(expression.split())
        try:
            _crontab_trigger(expression, tz)
        except ValueError as exc:
            raise InvalidSchedule(f"Invalid cron expression: {exc}") from None
        return {"expression": expression}
    if kind == "weekdays":
        time = spec.get("time")
        if not isinstance(time, str) or not _TIME.match(time):
            raise InvalidSchedule("Time must be HH:MM (24-hour)")
        return {"days": _days(spec.get("days")), "time": time}
    if kind == "interval":
        every = spec.get("every_minutes")
        if not isinstance(every, int) or isinstance(every, bool) or not (
            MIN_INTERVAL_MINUTES <= every <= MAX_INTERVAL_MINUTES
        ):
            raise InvalidSchedule(
                f"Interval must be a whole number of minutes from {MIN_INTERVAL_MINUTES} to {MAX_INTERVAL_MINUTES}"
            )
        anchor = spec.get("anchor")
        anchor_at = _parse_datetime(anchor, tz, "Start") if anchor else now.astimezone(UTC).replace(second=0, microsecond=0)
        normalized: dict = {"every_minutes": every, "anchor": anchor_at.isoformat()}
        if "weekdays" in spec and spec["weekdays"] is not None:
            normalized["weekdays"] = _days(spec["weekdays"])
        if "window" in spec and spec["window"] is not None:
            win = spec["window"]
            if not isinstance(win, dict) or not isinstance(win.get("start"), str) or not isinstance(win.get("end"), str):
                raise InvalidSchedule("Active window must have start and end times (HH:MM)")
            if not _TIME.match(win["start"]) or not _TIME.match(win["end"]) or win["start"] == win["end"]:
                raise InvalidSchedule("Active window start and end must differ and use HH:MM")
            normalized["window"] = {"start": win["start"], "end": win["end"]}
        if "ends_at" in spec and spec["ends_at"]:
            normalized["ends_at"] = _parse_datetime(spec["ends_at"], tz, "End date").isoformat()
        return normalized
    if kind == "once":
        return {"at": _parse_datetime(spec.get("at"), tz, "Date and time").isoformat()}
    if kind == "limit_reset":
        raw_engine = spec.get("engine")
        engine = raw_engine.strip() if isinstance(raw_engine, str) and raw_engine.strip() else "claude"
        repeat = spec.get("repeat") or "once"
        if repeat not in ("once", "every_reset"):
            raise InvalidSchedule("Repeat must be 'once' or 'every_reset'")
        return {"engine": engine, "repeat": repeat}
    if kind == "manual":
        return {}
    raise InvalidSchedule(f"Schedule kind must be one of: {', '.join(KINDS)}")


def _cron_expression(kind: str, spec: dict) -> str:
    if kind == "cron":
        return spec["expression"]
    hour, minute = spec["time"].split(":")
    return f"{int(minute)} {int(hour)} * * {','.join(str(d) for d in spec['days'])}"


def _second_of_repeated_hour(moment: datetime, tz: ZoneInfo) -> bool:
    """True when `moment` is the later of two instants with the same wall clock."""
    local = moment.astimezone(tz)
    naive = local.replace(tzinfo=None)
    first = naive.replace(tzinfo=tz, fold=0)
    second = naive.replace(tzinfo=tz, fold=1)
    if first.utcoffset() == second.utcoffset():
        return False
    return local.utcoffset() == second.utcoffset()


def _carried_gap_after(expression: str, tz: ZoneInfo, after: datetime) -> datetime | None:
    """Find a still-future occurrence from a recent skipped wall-clock interval."""
    # UTC offsets are less than 24 hours in magnitude, so a gap's carried
    # occurrence cannot remain future for 48 hours. The supported IANA dataset
    # has no offset transitions closer than this window (checked in qualification).
    local_now = after.astimezone(tz)
    previous = (after - timedelta(hours=48)).astimezone(tz)
    change = local_now.utcoffset() - previous.utcoffset()
    if change <= timedelta(0):
        return None
    # Under the same one-transition window, the last carried instant is
    # expired once the entire forward shift lies in the new offset.
    if (after - change).astimezone(tz).utcoffset() == local_now.utcoffset():
        return None

    # Evaluate the same calendar fields in UTC to walk the missing *wall*
    # times. Walking in the real zone would normalize into the post-gap hour
    # and lose the remaining imaginary times again.
    wall_end = local_now.replace(tzinfo=UTC)
    cursor = wall_end - change
    shadow = _crontab_trigger(expression, ZoneInfo("UTC"))
    # Five-field cron can match at most once a minute in this <48-hour window.
    for _ in range(48 * 60 + 1):
        wall = shadow.get_next_fire_time(None, cursor)
        if wall is None or wall > wall_end:
            return None
        naive = wall.replace(tzinfo=None)
        carried = naive.replace(tzinfo=tz, fold=0).astimezone(UTC)
        roundtrip = carried.astimezone(tz).replace(tzinfo=None)
        if roundtrip > naive and carried > after:
            return carried
        cursor = wall + timedelta(microseconds=1)
    raise InvalidSchedule("The clock-change search exceeded its bounded window")


def _constraint_skip_to(moment: datetime, spec: dict, tz: ZoneInfo) -> datetime | None:
    """For a moment that fails the weekday/window constraints, the earliest moment that could pass
    (next local midnight for a wrong weekday, the window's next opening for a wrong time of day).
    None when no such shortcut applies. Lets next_after jump instead of walking every step."""
    local = moment.astimezone(tz)
    weekdays = spec.get("weekdays")
    if isinstance(weekdays, list) and weekdays and (local.weekday() + 1) % 7 not in weekdays:
        midnight = datetime.combine(local.date() + timedelta(days=1), datetime.min.time(), tzinfo=tz)
        return midnight.astimezone(UTC)
    win = spec.get("window")
    if isinstance(win, dict):
        s_h, s_m = (int(x) for x in win["start"].split(":"))
        e_h, e_m = (int(x) for x in win["end"].split(":"))
        here, start, end = (local.hour, local.minute), (s_h, s_m), (e_h, e_m)
        inside = start <= here <= end if start < end else here >= start or here <= end
        if not inside:
            day = local.date() if here < start else local.date() + timedelta(days=1)
            opening = datetime.combine(day, datetime.min.time(), tzinfo=tz).replace(hour=s_h, minute=s_m)
            return opening.astimezone(UTC)
    return None


def _in_interval_constraints(moment: datetime, spec: dict, tz: ZoneInfo) -> bool:
    ends_at_raw = spec.get("ends_at")
    if ends_at_raw:
        ends_at = datetime.fromisoformat(ends_at_raw).astimezone(UTC)
        if moment > ends_at:
            return False
    local = moment.astimezone(tz)
    weekdays = spec.get("weekdays")
    if isinstance(weekdays, list) and weekdays:
        # Python weekday(): Mon=0..Sun=6; schedule days use Sun=0..Sat=6
        dow = (local.weekday() + 1) % 7
        if dow not in weekdays:
            return False
    win = spec.get("window")
    if isinstance(win, dict):
        s_h, s_m = (int(x) for x in win["start"].split(":"))
        e_h, e_m = (int(x) for x in win["end"].split(":"))
        here = (local.hour, local.minute)
        start, end = (s_h, s_m), (e_h, e_m)
        # Interval windows are "between start and end", end minute included. Quiet hours
        # (routine_service.after_quiet_hours) are a half-open "from start until end" because they
        # name the moment work resumes; the two are deliberately different features.
        inside = start <= here <= end if start < end else here >= start or here <= end
        if not inside:
            return False
    return True


def next_after(kind: str, spec: dict, timezone: str, after: datetime) -> datetime | None:
    """The first occurrence strictly after `after` (UTC), or None if there is none."""
    after = after.astimezone(UTC)
    tz = zone(timezone)
    if kind in ("manual", "limit_reset"):
        return None
    if kind == "once":
        at = datetime.fromisoformat(spec["at"]).astimezone(UTC)
        return at if at > after else None
    if kind == "interval":
        anchor = datetime.fromisoformat(spec["anchor"]).astimezone(UTC)
        step = timedelta(minutes=spec["every_minutes"])
        ends_at_raw = spec.get("ends_at")
        ends_at = datetime.fromisoformat(ends_at_raw).astimezone(UTC) if ends_at_raw else None
        if anchor > after:
            candidate = anchor
        else:
            elapsed = (after - anchor) // step
            candidate = anchor + (elapsed + 1) * step
        has_constraints = bool(spec.get("weekdays") or spec.get("window") or ends_at)
        if not has_constraints:
            return candidate
        for _ in range(_MAX_INTERVAL_SKIPS):
            if ends_at is not None and candidate > ends_at:
                return None
            if _in_interval_constraints(candidate, spec, tz):
                return candidate
            jump = _constraint_skip_to(candidate, spec, tz)
            if jump is not None and jump > candidate:
                # Land on the next step of the grid at or after the jump; a few jumps per day
                # instead of one iteration per step keeps a narrow window cheap.
                candidate = anchor + -((anchor - jump) // step) * step
            else:
                candidate = candidate + step
        return None
    expression = _cron_expression(kind, spec)
    carried = _carried_gap_after(expression, tz, after)
    trigger = _crontab_trigger(expression, tz)
    cursor = after
    for _ in range(_MAX_SKIPS):
        # get_next_fire_time is inclusive of its `now`; nudge past it.
        candidate = trigger.get_next_fire_time(None, cursor + timedelta(microseconds=1))
        if candidate is None:
            return carried
        candidate = candidate.astimezone(UTC)
        if not _second_of_repeated_hour(candidate, tz):
            return min(candidate, carried) if carried is not None else candidate
        cursor = candidate
    return carried


def next_dates(kind: str, spec: dict, timezone: str, after: datetime, count: int = 3) -> list[datetime]:
    dates: list[datetime] = []
    cursor = after
    while len(dates) < count:
        upcoming = next_after(kind, spec, timezone, cursor)
        if upcoming is None:
            break
        dates.append(upcoming)
        cursor = upcoming
    return dates


def latest_due(
    kind: str, spec: dict, timezone: str, first_due: datetime, now: datetime, limit: int = 10_000
) -> tuple[datetime, int]:
    """The newest occurrence at or before `now`, starting from `first_due`, and
    how many occurrences before it were passed over. `first_due` must be due."""
    latest, passed = first_due, 0
    if kind == "interval":
        step = timedelta(minutes=spec["every_minutes"])
        skipped = (now - first_due) // step
        return first_due + skipped * step, int(skipped)
    while passed < limit:
        upcoming = next_after(kind, spec, timezone, latest)
        if upcoming is None or upcoming > now:
            break
        latest, passed = upcoming, passed + 1
    return latest, passed


def _day_list(days: list[int]) -> str:
    if days == [0, 1, 2, 3, 4, 5, 6]:
        return "Every day"
    if days == [1, 2, 3, 4, 5]:
        return "Mon–Fri"
    if days == [0, 6]:
        return "Weekends"
    return ", ".join(DAY_NAMES[d] for d in days)


def _cron_summary(expression: str) -> str | None:
    minute, hour, day, month, weekday = expression.split()
    if expression == "* * * * *":
        return "Every minute"
    step = re.fullmatch(r"\*/(\d+)", minute)
    if step and hour == day == month == weekday == "*":
        return f"Every {int(step.group(1))} minutes"
    if minute.isdigit() and hour == day == month == weekday == "*":
        return f"Every hour at :{int(minute):02d}"
    if not (minute.isdigit() and hour.isdigit()):
        return None
    at = f"{int(hour):02d}:{int(minute):02d}"
    if day == month == "*":
        if weekday == "*":
            return f"Every day at {at}"
        if weekday in ("1-5", "MON-FRI", "mon-fri"):
            return f"Mon–Fri at {at}"
        if re.fullmatch(r"[0-6](,[0-6])*", weekday):
            return f"{_day_list(sorted({int(d) for d in weekday.split(',')}))} at {at}"
        return None
    if day.isdigit() and month == "*" and weekday == "*":
        return f"Monthly on day {int(day)} at {at}"
    return None


def summary(kind: str, spec: dict, timezone: str) -> str:
    """One line a person can read, e.g. "Mon–Fri at 09:00 (Europe/Berlin)"."""
    if kind == "manual":
        return "Only when run by hand or by its webhook"
    if kind == "limit_reset":
        repeat = spec.get("repeat", "once")
        eng = spec.get("engine", "engine")
        return f"On {eng} limit reset ({'every reset' if repeat == 'every_reset' else 'once'})"
    if kind == "interval":
        every = spec["every_minutes"]
        if every % 1440 == 0:
            text = "Every day" if every == 1440 else f"Every {every // 1440} days"
        elif every % 60 == 0:
            text = "Every hour" if every == 60 else f"Every {every // 60} hours"
        else:
            text = f"Every {every} minutes"
        return text
    if kind == "once":
        at = datetime.fromisoformat(spec["at"]).astimezone(zone(timezone))
        return f"Once on {at.strftime('%a %d %b %Y %H:%M')} ({timezone})"
    if kind == "weekdays":
        return f"{_day_list(spec['days'])} at {spec['time']} ({timezone})"
    described = _cron_summary(spec["expression"])
    return f"{described} ({timezone})" if described else f"Cron {spec['expression']} ({timezone})"


def shift_schedule(
    kind: str, spec: dict, timezone: str, target_at: datetime, *, original_at: datetime | None = None
) -> dict:
    """Shift a non-cron schedule to `target_at`, used when dragging calendar items."""
    tz = zone(timezone)
    target_utc = target_at.astimezone(UTC)
    local = target_utc.astimezone(tz)
    if kind == "once":
        return {"at": target_utc.isoformat()}
    if kind == "interval":
        next_spec = dict(spec or {})
        next_spec["anchor"] = target_utc.isoformat()
        return next_spec
    if kind == "weekdays":
        next_spec = dict(spec or {})
        next_spec["time"] = f"{local.hour:02d}:{local.minute:02d}"
        days = list(next_spec.get("days") or [])
        if original_at is not None and len(days) == 1:
            new_dow = (local.weekday() + 1) % 7
            days = [new_dow]
            next_spec["days"] = days
        elif original_at is not None and len(days) > 1:
            orig_local = original_at.astimezone(tz)
            day_delta = (local.date() - orig_local.date()).days
            if day_delta != 0:
                next_spec["days"] = sorted({(d + day_delta) % 7 for d in days})
        return next_spec
    raise InvalidSchedule(f"Cannot drag-reschedule a '{kind}' routine.")
