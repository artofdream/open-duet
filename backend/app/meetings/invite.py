"""Extract a concrete Google Meet occurrence from an iCalendar invite."""

import re
from datetime import UTC, datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.schemas.meeting import MeetingJoinRequest

_LINK = re.compile(r"https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}(?![a-z0-9/-])", re.I)


def parse_invite(invite: str, viewer_zone: str | None) -> MeetingJoinRequest:
    unfolded = re.sub(r"\r?\n[ \t]", "", invite)
    if not unfolded.lstrip().upper().startswith("BEGIN:VCALENDAR"):
        raise ValueError("Choose an iCalendar (.ics) invite.")
    properties: dict[str, tuple[dict, str]] = {}
    links: set[str] = set()
    events = 0
    depth = 0
    for line in unfolded.splitlines():
        head, delimiter, value = line.partition(":")
        if not delimiter:
            continue
        field, *parameters = head.split(";")
        field = field.upper()
        if field == "METHOD" and value.upper() == "CANCEL":
            raise ValueError("This calendar invite was cancelled.")
        if line.upper() == "BEGIN:VEVENT":
            events += 1
            depth = 1
            continue
        if not depth:
            continue
        if field == "BEGIN":
            depth += 1
            continue
        if field == "END":
            depth -= 1
            continue
        if depth != 1:
            continue
        if field in ("DESCRIPTION", "LOCATION", "URL", "CONFERENCE", "X-GOOGLE-CONFERENCE"):
            links.update(part.lower() for part in _LINK.findall(value))
        elif field in ("DTSTART", "SUMMARY", "STATUS", "RRULE", "RDATE"):
            args = dict(pair.split("=", 1) for pair in parameters if "=" in pair)
            properties[field] = ({key.upper(): val.strip('"') for key, val in args.items()}, value)
    if events != 1 or "DTSTART" not in properties or depth:
        raise ValueError("Choose an invite containing one calendar event with a start time.")
    if properties.get("STATUS", ({}, ""))[1].upper() == "CANCELLED":
        raise ValueError("This calendar event was cancelled.")
    if "RRULE" in properties or "RDATE" in properties:
        raise ValueError("Choose a single occurrence, or enter its start time manually.")
    if len(links) != 1:
        raise ValueError("The calendar invite must contain exactly one Google Meet link.")
    params, raw = properties["DTSTART"]
    try:
        if raw.endswith("Z"):
            at = datetime.strptime(raw, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
        else:
            zone = ZoneInfo(params.get("TZID") or viewer_zone or "UTC")
            wall = datetime.strptime(raw, "%Y%m%dT%H%M%S")
            at = wall.replace(tzinfo=zone)
            if at.utcoffset() != wall.replace(tzinfo=zone, fold=1).utcoffset():
                raise ValueError("The event time is ambiguous.")
    except (ValueError, ZoneInfoNotFoundError):
        raise ValueError("The invite needs an unambiguous start time and time zone.") from None
    title = properties.get("SUMMARY", ({}, "Google Meet call"))[1]
    title = re.sub(r"\\([nN,;\\])", lambda match: " " if match[1].lower() == "n" else match[1], title)
    return MeetingJoinRequest(url=links.pop(), title=title[:160], join_at=at)
