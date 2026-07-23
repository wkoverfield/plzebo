# py-bug-03

A small cron-expression engine (`src/cron.py`): five-field expressions with
ranges, steps, and lists; `next_run(expr, after)` returns the next matching
minute. Tests live in `tests/`; run them with:

```
python3 -m unittest discover -s tests -t .
```
