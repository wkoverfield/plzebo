import datetime
import unittest

from src.dates import add_months
from src.schedule import next_occurrence, occurrences_between


def d(y, m, day):
    return datetime.date(y, m, day)


class TestAddMonths(unittest.TestCase):
    def test_plain_shift(self):
        self.assertEqual(add_months(d(2026, 3, 15), 2), d(2026, 5, 15))

    def test_year_rollover(self):
        self.assertEqual(add_months(d(2026, 11, 5), 3), d(2027, 2, 5))

    def test_negative_shift(self):
        self.assertEqual(add_months(d(2026, 3, 15), -1), d(2026, 2, 15))

    def test_clamps_to_short_month(self):
        self.assertEqual(add_months(d(2026, 1, 31), 1), d(2026, 2, 28))

    def test_clamps_to_thirty_day_month(self):
        self.assertEqual(add_months(d(2026, 10, 31), 1), d(2026, 11, 30))

    def test_leap_day_to_common_year(self):
        self.assertEqual(add_months(d(2028, 2, 29), 12), d(2029, 2, 28))


class TestNextOccurrence(unittest.TestCase):
    def test_before_series_starts(self):
        self.assertEqual(next_occurrence(d(2026, 6, 10), 1, d(2026, 1, 1)), d(2026, 6, 10))

    def test_between_occurrences(self):
        self.assertEqual(next_occurrence(d(2026, 1, 10), 1, d(2026, 2, 20)), d(2026, 3, 10))

    def test_exactly_on_an_occurrence_is_not_returned(self):
        # "STRICTLY after": landing on an occurrence must yield the next one.
        self.assertEqual(next_occurrence(d(2026, 1, 10), 1, d(2026, 3, 10)), d(2026, 4, 10))

    def test_quarterly_series(self):
        self.assertEqual(next_occurrence(d(2026, 1, 5), 3, d(2026, 7, 5)), d(2026, 10, 5))

    def test_month_end_series_clamps(self):
        self.assertEqual(next_occurrence(d(2026, 1, 31), 1, d(2026, 2, 10)), d(2026, 2, 28))


class TestOccurrencesBetween(unittest.TestCase):
    def test_window_inside_series(self):
        self.assertEqual(
            occurrences_between(d(2026, 1, 10), 1, d(2026, 2, 1), d(2026, 4, 30)),
            [d(2026, 2, 10), d(2026, 3, 10), d(2026, 4, 10)],
        )

    def test_closed_range_includes_endpoints(self):
        self.assertEqual(
            occurrences_between(d(2026, 1, 10), 2, d(2026, 1, 10), d(2026, 5, 10)),
            [d(2026, 1, 10), d(2026, 3, 10), d(2026, 5, 10)],
        )


if __name__ == "__main__":
    unittest.main()
