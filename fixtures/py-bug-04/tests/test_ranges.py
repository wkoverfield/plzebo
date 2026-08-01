import unittest

from src.ranges import parse_ranges


class TestParseRanges(unittest.TestCase):
    def test_single_number(self):
        self.assertEqual(parse_ranges("7"), [7])

    def test_range_includes_both_endpoints(self):
        self.assertEqual(parse_ranges("1-3"), [1, 2, 3])

    def test_mixed_terms(self):
        self.assertEqual(parse_ranges("1-3,7"), [1, 2, 3, 7])

    def test_single_element_range(self):
        self.assertEqual(parse_ranges("5-5"), [5])

    def test_overlapping_terms_dedupe(self):
        self.assertEqual(parse_ranges("1-4,3-6"), [1, 2, 3, 4, 5, 6])

    def test_whitespace_ignored(self):
        self.assertEqual(parse_ranges(" 1-2 , 4 "), [1, 2, 4])

    def test_result_is_sorted(self):
        self.assertEqual(parse_ranges("9,1-2"), [1, 2, 9])

    def test_empty_term_raises(self):
        with self.assertRaises(ValueError):
            parse_ranges("1,,3")

    def test_non_numeric_raises(self):
        with self.assertRaises(ValueError):
            parse_ranges("a-b")

    def test_descending_range_raises(self):
        with self.assertRaises(ValueError):
            parse_ranges("5-2")


if __name__ == "__main__":
    unittest.main()
