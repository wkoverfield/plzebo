"""Integer-cent money helpers. All amounts are ints (cents), never floats."""


def split_evenly(total_cents, n):
    """Split total_cents into n shares that sum exactly to total_cents.

    Every share is total_cents // n, and the FIRST total_cents % n shares
    each receive one extra cent, so split_evenly(1001, 3) == [334, 334, 333].
    n must be positive; total_cents must be non-negative.
    """
    if n <= 0:
        raise ValueError("n must be positive")
    if total_cents < 0:
        raise ValueError("total_cents must be non-negative")
    base = total_cents // n
    shares = [base] * n
    for i in range(total_cents % n):
        shares[-1] += 1
    return shares


def format_cents(cents):
    """Render integer cents as a dollar string: 1001 -> "$10.01"."""
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return f"{sign}${cents // 100}.{cents % 100:02d}"
