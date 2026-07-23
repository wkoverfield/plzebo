import datetime
import unittest

from src.cron import next_run, parse


def dt(y, mo, d, h=0, mi=0):
    return datetime.datetime(y, mo, d, h, mi)


class TestBasics(unittest.TestCase):
    def test_every_minute(self):
        self.assertEqual(next_run("* * * * *", dt(2026, 3, 10, 14, 30)), dt(2026, 3, 10, 14, 31))

    def test_strictly_after_excludes_now(self):
        self.assertEqual(next_run("0 * * * *", dt(2026, 3, 10, 14, 0)), dt(2026, 3, 10, 15, 0))

    def test_step_on_star(self):
        self.assertEqual(next_run("*/15 * * * *", dt(2026, 3, 10, 14, 0)), dt(2026, 3, 10, 14, 15))

    def test_step_anchors_at_range_start(self):
        # 3-20/5 fires at minutes 3, 8, 13, 18 - steps count from the range
        # start, not from zero.
        self.assertEqual(next_run("3-20/5 * * * *", dt(2026, 3, 10, 14, 0)), dt(2026, 3, 10, 14, 3))

    def test_minute_list_with_range(self):
        self.assertEqual(next_run("5,20-25 10 * * *", dt(2026, 3, 10, 10, 22)), dt(2026, 3, 10, 10, 23))

    def test_hour_range_rolls_to_next_day(self):
        self.assertEqual(next_run("0 9-17 * * *", dt(2026, 3, 10, 17, 30)), dt(2026, 3, 11, 9, 0))


class TestDays(unittest.TestCase):
    def test_day_of_week_monday(self):
        # 2026-03-10 is a Tuesday; the next Monday is 2026-03-16.
        self.assertEqual(next_run("0 9 * * 1", dt(2026, 3, 10, 0, 0)), dt(2026, 3, 16, 9, 0))

    def test_day_of_month_advances_month(self):
        self.assertEqual(next_run("30 6 15 * *", dt(2026, 3, 20, 0, 0)), dt(2026, 4, 15, 6, 30))

    def test_dom_and_dow_both_restricted_is_or(self):
        # Standard cron: "10th of the month OR Friday". 2026-03-13 is a
        # Friday, well before the next 10th.
        self.assertEqual(next_run("0 12 10 * 5", dt(2026, 3, 10, 12, 0)), dt(2026, 3, 13, 12, 0))

    def test_dom_list(self):
        self.assertEqual(next_run("0 0 1,15 * *", dt(2026, 3, 2, 0, 0)), dt(2026, 3, 15, 0, 0))

    def test_seven_means_sunday(self):
        # 2026-03-15 is a Sunday.
        self.assertEqual(next_run("0 8 * * 7", dt(2026, 3, 10, 0, 0)), dt(2026, 3, 15, 8, 0))

    def test_weekday_mornings(self):
        # */15 in 6-8 on Mon-Fri. After Friday 2026-03-13 08:50 the next slot
        # is Monday 2026-03-16 06:00 (weekend excluded).
        self.assertEqual(next_run("*/15 6-8 * * 1-5", dt(2026, 3, 13, 8, 50)), dt(2026, 3, 16, 6, 0))


class TestCalendar(unittest.TestCase):
    def test_yearly_wraps_to_next_year(self):
        self.assertEqual(next_run("0 0 1 1 *", dt(2026, 3, 1, 0, 0)), dt(2027, 1, 1, 0, 0))


class TestValidation(unittest.TestCase):
    def test_out_of_range_minute_rejected(self):
        with self.assertRaises(ValueError):
            parse("61 * * * *")

    def test_wrong_field_count_rejected(self):
        with self.assertRaises(ValueError):
            parse("* * * *")


if __name__ == "__main__":
    unittest.main()
