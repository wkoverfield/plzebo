"""Page-range expression parsing, as found in print dialogs: "1-5,8,10-12"."""


def parse_ranges(expr):
    """Expand a range expression into a sorted list of unique integers.

    The expression is comma-separated terms; each term is either a single
    integer or "lo-hi" with BOTH endpoints included, so "1-3,7" yields
    [1, 2, 3, 7]. Whitespace around terms is ignored. Raises ValueError on
    empty terms, non-numeric input, or a descending range (hi < lo).
    """
    values = set()
    for term in expr.split(","):
        term = term.strip()
        if not term:
            raise ValueError("empty term in range expression")
        if "-" in term:
            lo_text, _, hi_text = term.partition("-")
            lo, hi = int(lo_text), int(hi_text)
            if hi < lo:
                raise ValueError(f"descending range: {term}")
            values.update(range(lo, hi))
        else:
            values.add(int(term))
    return sorted(values)
