import unittest

from src.intervals import merge_intervals, total_covered


class TestMergeIntervals(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(merge_intervals([]), [])

    def test_single(self):
        self.assertEqual(merge_intervals([(1, 4)]), [(1, 4)])

    def test_disjoint_stay_separate(self):
        self.assertEqual(merge_intervals([(5, 6), (1, 2)]), [(1, 2), (5, 6)])

    def test_overlapping_merge(self):
        self.assertEqual(merge_intervals([(1, 4), (3, 6)]), [(1, 6)])

    def test_contained_is_absorbed(self):
        self.assertEqual(merge_intervals([(1, 10), (2, 3)]), [(1, 10)])

    def test_touching_intervals_merge(self):
        self.assertEqual(merge_intervals([(1, 2), (2, 3)]), [(1, 3)])

    def test_touching_chain_collapses(self):
        self.assertEqual(merge_intervals([(1, 2), (2, 3), (3, 4)]), [(1, 4)])


class TestTotalCovered(unittest.TestCase):
    def test_overlap_counted_once(self):
        self.assertEqual(total_covered([(0, 2), (1, 3)]), 3)

    def test_touching_covered_fully(self):
        self.assertEqual(total_covered([(0, 1), (1, 2)]), 2)


if __name__ == "__main__":
    unittest.main()
