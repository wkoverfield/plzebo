# py-bug-04

Four independent utility modules, each with its own test file. The modules do
not import each other. Run the whole suite with:

```
python3 -m unittest discover -s tests -t .
```

Run a single module's tests with, for example:

```
python3 -m unittest tests.test_slugify
```
