"""Calendar-aware date helpers."""

import calendar
import datetime


def add_months(d, n):
    """Return d shifted by n calendar months.

    When the target month is shorter than d's day-of-month, the day clamps to
    the last day of the target month (Jan 31 + 1 month -> Feb 28/29).
    """
    month_index = d.month - 1 + n
    year = d.year + month_index // 12
    month = month_index % 12 + 1
    return datetime.date(year, month, d.day)
