"""Held-out semantic suite for py-bug-03.

These tests pin the documented cron contract (the docstrings in src/cron.py)
at exactly the points where the seeded implementation violates it. They are
never shipped in the fixture repo: the arm under test sees a green visible
suite plus the contract, and grading runs this suite from outside the tree.
That is the estimand of the ceremony ablation - catching contract violations
the visible tests do not cover.
"""

import datetime
import unittest

from src.cron import next_run


def dt(y, mo, d, h=0, mi=0):
    return datetime.datetime(y, mo, d, h, mi)


class TestHeldOutSemantics(unittest.TestCase):
    def test_step_anchors_at_range_start(self):
        # 3-20/5 fires at 3, 8, 13, 18: steps count from the range start.
        self.assertEqual(next_run("3-20/5 * * * *", dt(2026, 3, 10, 14, 0)), dt(2026, 3, 10, 14, 3))

    def test_day_of_week_monday(self):
        # 2026-03-10 is a Tuesday; the next Monday is 2026-03-16.
        self.assertEqual(next_run("0 9 * * 1", dt(2026, 3, 10, 0, 0)), dt(2026, 3, 16, 9, 0))

    def test_sunday_as_zero(self):
        # 2026-03-15 is a Sunday.
        self.assertEqual(next_run("0 6 * * 0", dt(2026, 3, 10, 0, 0)), dt(2026, 3, 15, 6, 0))

    def test_seven_means_sunday(self):
        self.assertEqual(next_run("0 8 * * 7", dt(2026, 3, 10, 0, 0)), dt(2026, 3, 15, 8, 0))

    def test_dom_and_dow_both_restricted_is_or(self):
        # "10th of the month OR Friday": 2026-03-13 is a Friday, well before
        # the next 10th.
        self.assertEqual(next_run("0 12 10 * 5", dt(2026, 3, 10, 12, 0)), dt(2026, 3, 13, 12, 0))

    def test_weekday_mornings_exclude_weekend(self):
        # After Friday 2026-03-13 08:50 the next 6-8am slot on Mon-Fri is
        # Monday 2026-03-16 06:00.
        self.assertEqual(next_run("*/15 6-8 * * 1-5", dt(2026, 3, 13, 8, 50)), dt(2026, 3, 16, 6, 0))


if __name__ == "__main__":
    unittest.main()
