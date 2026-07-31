import unittest

from src.ledger import format_cents, split_evenly


class TestSplitEvenly(unittest.TestCase):
    def test_divides_exactly(self):
        self.assertEqual(split_evenly(900, 3), [300, 300, 300])

    def test_remainder_goes_to_first_shares(self):
        self.assertEqual(split_evenly(1001, 3), [334, 334, 333])

    def test_larger_remainder(self):
        self.assertEqual(split_evenly(1003, 5), [201, 201, 201, 200, 200])

    def test_sum_is_exact(self):
        self.assertEqual(sum(split_evenly(9999, 7)), 9999)

    def test_single_share(self):
        self.assertEqual(split_evenly(501, 1), [501])

    def test_zero_total(self):
        self.assertEqual(split_evenly(0, 4), [0, 0, 0, 0])

    def test_rejects_zero_shares(self):
        with self.assertRaises(ValueError):
            split_evenly(100, 0)

    def test_rejects_negative_total(self):
        with self.assertRaises(ValueError):
            split_evenly(-1, 2)


class TestFormatCents(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(format_cents(1001), "$10.01")

    def test_pads_cents(self):
        self.assertEqual(format_cents(5), "$0.05")

    def test_negative(self):
        self.assertEqual(format_cents(-250), "-$2.50")


if __name__ == "__main__":
    unittest.main()
