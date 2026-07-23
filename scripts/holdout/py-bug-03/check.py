#!/usr/bin/env python3
"""Holdout grader for py-bug-03: runs the tree's visible suite AND the
held-out semantic suite (which lives beside this script, never in the tree).
Run from the tree under grade; exit 0 = everything green.

The pristine-tree oracle invokes this with cwd = the graded checkout, so the
arm can neither see nor touch the holdout tests.
"""

import importlib.util
import os
import subprocess
import sys
import unittest

tree = os.getcwd()

visible = subprocess.run(
    [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-t", "."],
    cwd=tree,
)
if visible.returncode != 0:
    print("holdout grader: visible suite failed")
    sys.exit(1)

sys.path.insert(0, tree)
holdout_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "holdout_tests.py")
spec = importlib.util.spec_from_file_location("holdout_tests", holdout_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
suite = unittest.defaultTestLoader.loadTestsFromModule(module)
result = unittest.TextTestRunner(verbosity=1).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
