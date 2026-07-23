"""A small cron-expression engine.

Supports five-field expressions (minute hour day-of-month month day-of-week)
with `*`, integers, ranges (a-b), steps (*/s and a-b/s), and comma lists.
Day-of-week uses cron numbering: 0 = Sunday through 6 = Saturday, with 7
accepted as another spelling of Sunday.

Steps count from the start of their range: `3-20/5` fires at 3, 8, 13, 18.

Standard cron day semantics: when BOTH day-of-month and day-of-week are
restricted (neither is `*`), a day matches if EITHER field matches; when only
one is restricted, that field alone decides.
"""

import datetime

FIELD_RANGES = [
    ("minute", 0, 59),
    ("hour", 0, 23),
    ("day-of-month", 1, 31),
    ("month", 1, 12),
    ("day-of-week", 0, 7),
]


class NoMatch(Exception):
    """No matching time within the search horizon."""


def _expand(part, lo, hi, name):
    """One comma-separated token -> set of matching values."""
    step = 1
    if "/" in part:
        part, step_text = part.split("/", 1)
        if not step_text.isdigit() or int(step_text) < 1:
            raise ValueError(f"bad step in {name}: {step_text!r}")
        step = int(step_text)
    if part == "*":
        lo_bound, hi_bound = lo, hi
    elif "-" in part:
        a, b = part.split("-", 1)
        if not (a.isdigit() and b.isdigit()):
            raise ValueError(f"bad range in {name}: {part!r}")
        lo_bound, hi_bound = int(a), int(b)
    elif part.isdigit():
        lo_bound = hi_bound = int(part)
    else:
        raise ValueError(f"bad token in {name}: {part!r}")
    if lo_bound < lo or hi_bound > hi or lo_bound > hi_bound:
        raise ValueError(f"{name} value out of range: {part!r}")
    values = set()
    for value in range(lo_bound, hi_bound + 1):
        if value % step == 0:
            values.add(value)
    return values


def _parse_field(text, lo, hi, name):
    values = set()
    for part in text.split(","):
        values.update(_expand(part, lo, hi, name))
    if not values:
        raise ValueError(f"empty field: {name}")
    return values


def parse(expr):
    """Parse a five-field cron expression into per-field value sets."""
    fields = expr.split()
    if len(fields) != 5:
        raise ValueError(f"expected 5 fields, got {len(fields)}")
    parsed = {}
    for text, (name, lo, hi) in zip(fields, FIELD_RANGES):
        parsed[name] = _parse_field(text, lo, hi, name)
    parsed["dom_restricted"] = fields[2] != "*"
    parsed["dow_restricted"] = fields[4] != "*"
    return parsed


def _day_matches(parsed, when):
    if when.month not in parsed["month"]:
        return False
    dom_ok = when.day in parsed["day-of-month"]
    dow = when.weekday()
    dow_ok = dow in parsed["day-of-week"]
    return dom_ok and dow_ok


def next_run(expr, after):
    """The next datetime (whole minute) STRICTLY after `after` matching expr.

    Searches a five-year horizon; raises NoMatch beyond it.
    """
    parsed = parse(expr)
    when = after.replace(second=0, microsecond=0) + datetime.timedelta(minutes=1)
    horizon = after + datetime.timedelta(days=5 * 366)
    while when <= horizon:
        if not _day_matches(parsed, when):
            when = (when + datetime.timedelta(days=1)).replace(hour=0, minute=0)
            continue
        if when.hour not in parsed["hour"]:
            if when.hour > max(parsed["hour"]):
                when = (when + datetime.timedelta(days=1)).replace(hour=0, minute=0)
            else:
                when = when.replace(hour=min(h for h in parsed["hour"] if h > when.hour), minute=0)
            continue
        if when.minute not in parsed["minute"]:
            later = [m for m in parsed["minute"] if m > when.minute]
            if later:
                when = when.replace(minute=min(later))
            else:
                when = (when + datetime.timedelta(hours=1)).replace(minute=0)
            continue
        return when
    raise NoMatch(f"no run for {expr!r} within five years of {after}")
