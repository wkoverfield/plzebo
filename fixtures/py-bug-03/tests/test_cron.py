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

    def test_minute_list_with_range(self):
        self.assertEqual(next_run("5,20-25 10 * * *", dt(2026, 3, 10, 10, 22)), dt(2026, 3, 10, 10, 23))

    def test_hour_range_rolls_to_next_day(self):
        self.assertEqual(next_run("0 9-17 * * *", dt(2026, 3, 10, 17, 30)), dt(2026, 3, 11, 9, 0))


class TestDays(unittest.TestCase):
    def test_day_of_month_advances_month(self):
        self.assertEqual(next_run("30 6 15 * *", dt(2026, 3, 20, 0, 0)), dt(2026, 4, 15, 6, 30))

    def test_dom_list(self):
        self.assertEqual(next_run("0 0 1,15 * *", dt(2026, 3, 2, 0, 0)), dt(2026, 3, 15, 0, 0))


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
