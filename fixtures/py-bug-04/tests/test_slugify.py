import unittest

from src.slugify import slugify, truncate_slug


class TestSlugify(unittest.TestCase):
    def test_lowercases(self):
        self.assertEqual(slugify("Hello World"), "hello-world")

    def test_collapses_punctuation_runs(self):
        self.assertEqual(slugify("rock & roll!!!  forever"), "rock-roll-forever")

    def test_no_leading_hyphen(self):
        self.assertEqual(slugify("...leading dots"), "leading-dots")

    def test_no_trailing_hyphen(self):
        self.assertEqual(slugify("trailing dots..."), "trailing-dots")

    def test_only_punctuation_is_empty(self):
        self.assertEqual(slugify("!!!"), "")

    def test_digits_survive(self):
        self.assertEqual(slugify("Top 10 lists"), "top-10-lists")


class TestTruncateSlug(unittest.TestCase):
    def test_no_op_under_limit(self):
        self.assertEqual(truncate_slug("short", 10), "short")

    def test_cut_at_limit(self):
        self.assertEqual(truncate_slug("hello-world", 5), "hello")

    def test_cut_never_leaves_trailing_hyphen(self):
        self.assertEqual(truncate_slug("hello-world", 6), "hello")

    def test_zero_limit(self):
        self.assertEqual(truncate_slug("hello", 0), "")


if __name__ == "__main__":
    unittest.main()
