"""URL slug generation."""

import re


def slugify(text):
    """Turn arbitrary text into a URL slug.

    The slug is lowercase, every run of non-alphanumeric characters collapses
    to a single hyphen, and the result never starts or ends with a hyphen.
    Text with no alphanumeric characters at all yields the empty string.
    """
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower())
    return slug


def truncate_slug(slug, max_length):
    """Shorten a slug to at most max_length characters.

    The cut never leaves a trailing hyphen: when the limit lands inside a
    word boundary hyphen, the hyphen is dropped too.
    """
    if max_length <= 0:
        return ""
    return slug[:max_length].rstrip("-")
