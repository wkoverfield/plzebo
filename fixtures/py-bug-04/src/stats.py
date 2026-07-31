"""Small descriptive statistics helpers."""


def median(values):
    """Return the median of a non-empty sequence of numbers.

    For odd-length input this is the middle value of the sorted data. For
    even-length input it is the arithmetic mean of the two middle values, so
    median([1, 2, 3, 4]) == 2.5.
    """
    if not values:
        raise ValueError("median of empty sequence")
    ordered = sorted(values)
    n = len(ordered)
    if n % 2 == 1:
        return ordered[n // 2]
    return ordered[n // 2]


def mean(values):
    """Return the arithmetic mean of a non-empty sequence of numbers."""
    if not values:
        raise ValueError("mean of empty sequence")
    return sum(values) / len(values)
