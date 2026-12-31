#!/usr/bin/env python3
"""Build app/fonts/vazirmatn/Vazirmatn-*.ttf, the Arabic-script faces of graphics/arabic-font.ts.

    python3 scripts/build_arabic_font.py <vazirmatn-arabic-wght-normal.woff2>

The source is the Arabic subset of the variable Vazirmatn (SIL OFL 1.1) as the npm package
@fontsource-variable/vazirmatn ships it; the bundled faces come from version 33.003 of the font. Text is shaped by the app, to the code points of the
joined forms (graphics/arabic-forms.ts), so the faces keep only the glyphs a code point names
and none of the layout tables. Needs fontTools and brotli.
"""
import shutil
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# Style names as in the bundled Latin faces' file names; see ArabicStyle in graphics/arabic-font.ts.
WEIGHTS = {"Light": 300, "Regular": 400, "Bold": 700}
# Letters, marks, digits and punctuation, then their presentation forms. The rest of a line
# (spaces, Latin, brackets) is the UI font's.
RANGES = [(0x0600, 0x06FF), (0x0750, 0x077F), (0xFB50, 0xFDFF), (0xFE70, 0xFEFC)]
OUT = Path(__file__).resolve().parent.parent / "app/fonts/vazirmatn"


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    source = Path(sys.argv[1])
    OUT.mkdir(parents=True, exist_ok=True)
    for style, weight in WEIGHTS.items():
        font = instancer.instantiateVariableFont(TTFont(source), {"wght": weight})
        options = subset.Options()
        options.layout_features = []
        options.drop_tables += ["GSUB", "GPOS", "GDEF", "STAT"]
        options.hinting = False
        options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
        subsetter = subset.Subsetter(options)
        subsetter.populate(unicodes=[cp for low, high in RANGES for cp in range(low, high + 1)])
        subsetter.subset(font)
        font.flavor = None
        names = {1: "Vazirmatn", 2: style, 3: f"Vazirmatn {style} (Faceclaw subset)",
                 4: f"Vazirmatn {style}", 6: f"Vazirmatn-{style}"}
        for name_id, text in names.items():
            font["name"].setName(text, name_id, 3, 1, 0x409)
        font["OS/2"].usWeightClass = weight
        target = OUT / f"Vazirmatn-{style}.ttf"
        font.save(target)
        print(f"{target.name}: {len(font.getBestCmap())} code points, {target.stat().st_size} bytes")
    shutil.copyfile(source.parent.parent / "LICENSE", OUT / "LICENSE.txt")


if __name__ == "__main__":
    main()
