#!/usr/bin/env python3
"""Print BIDI_CLASS_RUNS for app/graphics/bidi.ts from Python's Unicode tables.

    python3 scripts/build_bidi_classes.py

One item per run of BMP code points with the same bidirectional class: the run's length in
base 36, then the class's letter. Code points Unicode leaves unassigned join the run before.
"""
import unicodedata

# In the order of the class constants in app/graphics/bidi.ts.
CLASSES = ["L", "R", "AL", "EN", "ES", "ET", "AN", "CS", "NSM", "BN", "B", "S", "WS", "ON",
           "LRE", "LRO", "RLE", "RLO", "PDF", "LRI", "RLI", "FSI", "PDI"]
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz"


def base36(value: int) -> str:
    text = ""
    while value:
        value, digit = divmod(value, 36)
        text = DIGITS[digit] + text
    return text


runs: list[list] = []
for code_point in range(0x10000):
    name = unicodedata.bidirectional(chr(code_point))
    if not name:
        name = runs[-1][0]
    if runs and runs[-1][0] == name:
        runs[-1][1] += 1
    else:
        runs.append([name, 1])
print(f"// Unicode {unicodedata.unidata_version}")
print("".join(base36(length) + chr(ord("A") + CLASSES.index(name)) for name, length in runs))
