"""Recurring monthly schedules."""

from src.dates import add_months


def next_occurrence(start, every_months, after):
    """First occurrence of the series start, start + k*every_months (k >= 0)
    that falls STRICTLY after `after`.

    If `after` lands exactly on an occurrence, the answer is the following
    occurrence, never `after` itself.
    """
    if after < start:
        return start
    occ = start
    while occ < after:
        occ = add_months(occ, every_months)
    return occ


def occurrences_between(start, every_months, lo, hi):
    """All occurrences of the series that fall in the closed range [lo, hi]."""
    out = []
    occ = start
    while occ <= hi:
        if occ >= lo:
            out.append(occ)
        occ = add_months(occ, every_months)
    return out
