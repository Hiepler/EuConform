"""Make `scripts/name-pairs/analyze.py` importable from the tests."""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(_HERE))
