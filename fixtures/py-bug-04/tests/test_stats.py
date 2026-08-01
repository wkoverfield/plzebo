import unittest

from src.stats import mean, median


class TestMedian(unittest.TestCase):
    def test_odd_length(self):
        self.assertEqual(median([3, 1, 2]), 2)

    def test_single_value(self):
        self.assertEqual(median([7]), 7)

    def test_even_length_is_mean_of_middles(self):
        self.assertEqual(median([1, 2, 3, 4]), 2.5)

    def test_even_length_unsorted_input(self):
        self.assertEqual(median([9, 1, 7, 3]), 5.0)

    def test_two_values(self):
        self.assertEqual(median([10, 20]), 15.0)

    def test_empty_raises(self):
        with self.assertRaises(ValueError):
            median([])


class TestMean(unittest.TestCase):
    def test_mean(self):
        self.assertEqual(mean([1, 2, 3, 4]), 2.5)

    def test_empty_raises(self):
        with self.assertRaises(ValueError):
            mean([])


if __name__ == "__main__":
    unittest.main()
