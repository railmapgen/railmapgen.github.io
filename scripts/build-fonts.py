#!/usr/bin/env python3
"""Build and verify shared web fonts from tauri/fonts into public/fonts."""

from __future__ import annotations

import argparse
from collections import defaultdict
import copy
from io import BytesIO
import json
import logging
import math
from pathlib import Path
import sys

from fontTools import subset
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.unicodedata import script


ROOT = Path(__file__).resolve().parents[1]
SOURCE_FONT_DIR = ROOT / "tauri" / "fonts"
FONT_DIR = ROOT / "public" / "fonts"
SOURCES_PATH = ROOT / "scripts" / "font-sources.json"
CONFIG_PATH = FONT_DIR / "config.json"

# Unmanaged legacy entries preserved verbatim in public/fonts/config.json.
LEGACY_FAMILIES = ("GenYoMinTW-SB", "MyriadPro-Semibold")


def json_text(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, indent=4) + "\n"


def variation_sequences(font: TTFont) -> dict[tuple[int, int], str | bool | None]:
    # TrueType fonts with post format 3.0 omit glyph names, so compare presence instead of names.
    has_glyph_names = "CFF " in font or "CFF2" in font or font["post"].formatType != 3.0
    return {
        (base, selector): (glyph if has_glyph_names else glyph is not None)
        for table in font["cmap"].tables
        if table.format == 14
        for selector, pairs in table.uvsDict.items()
        for base, glyph in pairs
    }


def partition(codepoints: set[int], split: bool) -> list[tuple[str, set[int]]]:
    """Group codepoints into on-demand Unicode-range shards for large CJK fonts."""
    if not split:
        return [("", codepoints)]

    groups: dict[str, set[int]] = defaultdict(set)
    for codepoint in sorted(codepoints):
        unicode_script = script(codepoint)
        if unicode_script == "Hang":
            key = "hangul"
        elif unicode_script != "Hani":
            # Keep letters, combining marks, kana and punctuation together to preserve shaping.
            key = "core"
        elif 0x4E00 <= codepoint <= 0x4FFF:
            key = "4E"
        elif 0x5000 <= codepoint <= 0x9FFF:
            # Match the legacy MTR 2,048-codepoint windows across the BMP CJK block.
            key = f"{(codepoint // 0x800) * 8:02X}"
        elif codepoint >= 0x20000:
            # Merge sparse supplementary-plane ideographs into one shard to keep manifests compact.
            key = "ext"
        else:
            # Retain radicals, Extension A and compatibility ideographs in aligned 2,048 windows.
            key = f"{(codepoint // 0x800) * 0x800:04X}"
        groups[key].add(codepoint)

    order = lambda item: (item[0] != "core", item[0] == "hangul", min(item[1]))
    return sorted(groups.items(), key=order)


def unicode_range(codepoints: set[int]) -> str:
    """Format a set of codepoints as a compact CSS unicode-range descriptor value."""
    ranges = []
    start = previous = None
    for codepoint in sorted(codepoints):
        if previous is not None and codepoint == previous + 1:
            previous = codepoint
            continue
        if start is not None:
            ranges.append((start, previous))
        start = previous = codepoint
    if start is not None:
        ranges.append((start, previous))
    return ",".join(
        f"U+{first:04X}" if first == last else f"U+{first:04X}-{last:04X}"
        for first, last in ranges
    )


# Standard neo-grotesque advance-width tables in em units (99 characters:
# printable ASCII 0x20-0x7E plus common transit punctuation · • – —).
GROTESQUE_ADV_400: dict[str, float] = {
    " ": 0.278, "!": 0.278, '"': 0.355, "#": 0.556, "$": 0.556, "%": 0.889, "&": 0.667, "'": 0.191,
    "(": 0.333, ")": 0.333, "*": 0.389, "+": 0.584, ",": 0.278, "-": 0.333, ".": 0.278, "/": 0.278,
    "0": 0.556, "1": 0.556, "2": 0.556, "3": 0.556, "4": 0.556,
    "5": 0.556, "6": 0.556, "7": 0.556, "8": 0.556, "9": 0.556,
    ":": 0.278, ";": 0.278, "<": 0.584, "=": 0.584, ">": 0.584, "?": 0.556, "@": 1.015,
    "A": 0.667, "B": 0.667, "C": 0.722, "D": 0.722, "E": 0.667, "F": 0.611, "G": 0.778,
    "H": 0.722, "I": 0.278, "J": 0.500, "K": 0.667, "L": 0.556, "M": 0.833, "N": 0.722,
    "O": 0.778, "P": 0.667, "Q": 0.778, "R": 0.722, "S": 0.667, "T": 0.611, "U": 0.722,
    "V": 0.667, "W": 0.944, "X": 0.667, "Y": 0.667, "Z": 0.611,
    "[": 0.278, "\\": 0.278, "]": 0.278, "^": 0.469, "_": 0.556, "`": 0.333,
    "a": 0.556, "b": 0.556, "c": 0.500, "d": 0.556, "e": 0.556, "f": 0.278, "g": 0.556,
    "h": 0.556, "i": 0.222, "j": 0.222, "k": 0.500, "l": 0.222, "m": 0.833, "n": 0.556,
    "o": 0.556, "p": 0.556, "q": 0.556, "r": 0.333, "s": 0.500, "t": 0.278, "u": 0.556,
    "v": 0.500, "w": 0.722, "x": 0.500, "y": 0.500, "z": 0.500,
    "{": 0.334, "|": 0.260, "}": 0.334, "~": 0.584,
    "·": 0.333, "•": 0.350, "–": 0.556, "—": 1.000,
}

GROTESQUE_ADV_700: dict[str, float] = {
    " ": 0.278, "!": 0.333, '"': 0.474, "#": 0.556, "$": 0.556, "%": 0.889, "&": 0.722, "'": 0.238,
    "(": 0.333, ")": 0.333, "*": 0.389, "+": 0.584, ",": 0.278, "-": 0.333, ".": 0.278, "/": 0.278,
    "0": 0.556, "1": 0.556, "2": 0.556, "3": 0.556, "4": 0.556,
    "5": 0.556, "6": 0.556, "7": 0.556, "8": 0.556, "9": 0.556,
    ":": 0.333, ";": 0.333, "<": 0.584, "=": 0.584, ">": 0.584, "?": 0.611, "@": 0.975,
    "A": 0.722, "B": 0.722, "C": 0.722, "D": 0.722, "E": 0.667, "F": 0.611, "G": 0.778,
    "H": 0.722, "I": 0.278, "J": 0.556, "K": 0.722, "L": 0.611, "M": 0.833, "N": 0.722,
    "O": 0.778, "P": 0.667, "Q": 0.778, "R": 0.722, "S": 0.667, "T": 0.611, "U": 0.722,
    "V": 0.667, "W": 0.944, "X": 0.667, "Y": 0.667, "Z": 0.611,
    "[": 0.333, "\\": 0.278, "]": 0.333, "^": 0.584, "_": 0.556, "`": 0.333,
    "a": 0.556, "b": 0.611, "c": 0.556, "d": 0.611, "e": 0.556, "f": 0.333, "g": 0.611,
    "h": 0.611, "i": 0.278, "j": 0.278, "k": 0.556, "l": 0.278, "m": 0.889, "n": 0.611,
    "o": 0.611, "p": 0.611, "q": 0.611, "r": 0.389, "s": 0.556, "t": 0.333, "u": 0.611,
    "v": 0.556, "w": 0.778, "x": 0.556, "y": 0.556, "z": 0.500,
    "{": 0.389, "|": 0.280, "}": 0.389, "~": 0.584,
    "·": 0.333, "•": 0.350, "–": 0.556, "—": 1.000,
}

WIDTH_PROFILES: dict[str, dict[str, float]] = {
    "regular": GROTESQUE_ADV_400,
    "bold": GROTESQUE_ADV_700,
}

TABULAR_DIGIT_GLYPHS: dict[str, str] = {
    "0": "zero.tf",
    "1": "one.tf",
    "2": "two.tf",
    "3": "three.tf",
    "4": "four.tf",
    "5": "five.tf",
    "6": "six.tf",
    "7": "seven.tf",
    "8": "eight.tf",
    "9": "nine.tf",
}

RMG_SANS_COPYRIGHT = (
    "Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter); "
    "Copyright (c) 2026 Rail Map Toolkit."
)
RMG_SANS_VERSION = "Version 4.001;RMG-1.0"
RMG_SANS_MANUFACTURER = "Rail Map Toolkit (derived from The Inter Project Authors)"
RMG_SANS_URL = "https://railmapgen.org"
RMG_SANS_LICENSE = (
    "This Font Software is licensed under the SIL Open Font License, Version 1.1. "
    "This license is available with a FAQ at: https://scripts.sil.org/OFL"
)
RMG_SANS_LICENSE_URL = "https://scripts.sil.org/OFL"


def subfamily_from_descriptors(descriptors: dict[str, str]) -> str:
    is_bold = str(descriptors.get("weight", "400")) == "700"
    is_italic = descriptors.get("style", "normal") == "italic"
    if is_bold and is_italic:
        return "Bold Italic"
    if is_bold:
        return "Bold"
    if is_italic:
        return "Italic"
    return "Regular"


def sculpt_one_locked(
    orig_glyph,
    glyf_table,
    new_upm: int,
    is_bold: bool,
    shear: float,
    tabular_adv_em: float = 0.5562,
    target_top_em: float = 0.728,
):
    """Derive a clean grotesque digit '1' from Inter's native 8-vertex 'one' outline.

    Keeps equal upper and lower vertical shaft width (no top bulge), no bottom serif,
    a lifted single-quadratic concave beak, and a slightly taller 0.728em cap height.
    """
    coords, _, _ = orig_glyph.getCoordinates(glyf_table)
    pts = [(x - shear * y, float(y)) for x, y in coords]
    stem_w_orig = pts[1][0] - pts[2][0]
    y_top_orig = pts[0][1]

    target_h = target_top_em * new_upm
    scale_y = target_h / y_top_orig
    stem_w = stem_w_orig * scale_y * (0.99 if is_bold else 1.02)
    beak_reach = (0.194 if is_bold else 0.200) * new_upm

    x_tip, xl = 0.0, beak_reach
    xr, y_top = xl + stem_w, target_h
    x_top_l = xl

    y_tip_bot = target_h * (0.560 if is_bold else 0.600)
    tip_h = target_h * (0.162 if is_bold else 0.125)
    y_tip_top = y_tip_bot + tip_h
    y_neck = target_h * (0.740 if is_bold else 0.765)

    ctrl_bot = (
        x_tip + (xl - x_tip) * (0.56 if is_bold else 0.58),
        y_tip_bot + (y_neck - y_tip_bot) * (0.22 if is_bold else 0.24),
    )
    ctrl_top = (
        x_tip + (x_top_l - x_tip) * (0.72 if is_bold else 0.74),
        y_tip_top + (y_top - y_tip_top) * (0.20 if is_bold else 0.22),
    )

    raw_pts = [
        (xr, y_top),
        (xr, 0),
        (xl, 0),
        (xl, y_neck),
        ctrl_bot,
        (x_tip, y_tip_bot),
        (x_tip, y_tip_top),
        ctrl_top,
        (x_top_l, y_top),
    ]
    slanted_xs = [x + shear * y for x, y in raw_pts]
    s_min, s_max = min(slanted_xs), max(slanted_xs)
    adv_px = tabular_adv_em * new_upm
    dx = (adv_px - (s_max - s_min)) * (0.33 if is_bold else 0.31) - s_min

    def place(pt: tuple[float, float]) -> tuple[int, int]:
        return (round(pt[0] + shear * pt[1] + dx), round(pt[1]))

    pen = TTGlyphPen(None)
    pen.moveTo(place((xr, y_top)))
    pen.lineTo(place((xr, 0)))
    pen.lineTo(place((xl, 0)))
    pen.lineTo(place((xl, y_neck)))
    pen.qCurveTo(place(ctrl_bot), place((x_tip, y_tip_bot)))
    pen.lineTo(place((x_tip, y_tip_top)))
    pen.qCurveTo(place(ctrl_top), place((x_top_l, y_top)))
    pen.closePath()
    return pen.glyph()


def sculpt_seven_locked(
    orig_glyph,
    glyf_table,
    new_upm: int,
    is_bold: bool,
    shear: float,
    max_ink_w_em: float,
    tabular_adv_em: float = 0.5562,
    target_top_em: float = 0.716,
    bend_strength: float = 0.70,
):
    """Derive a softly curved digit '7' from Inter's native 'seven' outline."""
    coords, _, _ = orig_glyph.getCoordinates(glyf_table)
    pts = [(x - shear * y, float(y)) for x, y in coords]
    orig_w, orig_h = pts[5][0] - pts[4][0], pts[4][1]
    bar_h_orig, foot_w_orig = pts[4][1] - pts[3][1], pts[7][0] - pts[0][0]

    target_w, target_h = max_ink_w_em * new_upm, target_top_em * new_upm
    sx, sy = target_w / orig_w, target_h / orig_h
    x_left, x_right = 0.0, target_w
    bar_h, y_top = bar_h_orig * sy, target_h
    y_bar_bot = y_top - bar_h

    tx = -pts[4][0] * sx
    x_neck = pts[1][0] * sx + tx
    foot_shift = target_w * 0.056 * bend_strength
    foot_w = foot_w_orig * sy * (0.92 if is_bold else 0.95)
    x_foot_l = pts[0][0] * sx + tx + foot_shift
    x_foot_r = x_foot_l + foot_w
    y_right_join = y_bar_bot * 0.990

    dx_l, dx_r = x_neck - x_foot_l, x_right - x_foot_r
    ctrl_l = (
        x_foot_l + dx_l * (0.50 - 0.26 * bend_strength),
        y_bar_bot * (0.50 + 0.16 * bend_strength),
    )
    ctrl_r = (
        x_foot_r + dx_r * (0.50 - 0.24 * bend_strength),
        y_right_join * (0.50 + 0.13 * bend_strength),
    )

    raw_pts = [
        (x_foot_l, 0),
        ctrl_l,
        (x_neck, y_bar_bot),
        (x_left, y_bar_bot),
        (x_left, y_top),
        (x_right, y_top),
        (x_right, y_right_join),
        ctrl_r,
        (x_foot_r, 0),
    ]
    slanted_xs = [x + shear * y for x, y in raw_pts]
    s_min, s_max = min(slanted_xs), max(slanted_xs)
    adv_px = tabular_adv_em * new_upm
    dx = (adv_px - (s_max - s_min)) * 0.50 - s_min

    def place(pt: tuple[float, float]) -> tuple[int, int]:
        return (round(pt[0] + shear * pt[1] + dx), round(pt[1]))

    pen = TTGlyphPen(None)
    pen.moveTo(place((x_foot_l, 0)))
    pen.qCurveTo(place(ctrl_l), place((x_neck, y_bar_bot)))
    pen.lineTo(place((x_left, y_bar_bot)))
    pen.lineTo(place((x_left, y_top)))
    pen.lineTo(place((x_right, y_top)))
    pen.lineTo(place((x_right, y_right_join)))
    pen.qCurveTo(place(ctrl_r), place((x_foot_r, 0)))
    pen.closePath()
    return pen.glyph()


def fit_inter_digit_clean(
    glyph_set,
    gn: str,
    orig_glyph,
    glyf_table,
    new_upm: int,
    shear: float,
    max_ink_w_em: float,
    target_cap_em: float,
    tabular_adv_em: float = 0.5562,
):
    """Preserve native Inter outline for digits 0,2-6,8-9 and center inside tabular width."""
    coords, _, _ = orig_glyph.getCoordinates(glyf_table)
    uxs = [x - shear * y for x, y in coords]
    uw = max(uxs) - min(uxs)
    sy = (target_cap_em * new_upm) / 1490.0
    target_max_w = max_ink_w_em * new_upm
    sx = sy if uw * sy <= target_max_w else (target_max_w / uw)
    xy = shear * (sy - sx)
    proj_xs = [sx * x + xy * y for x, y in coords]
    s_min, s_max = min(proj_xs), max(proj_xs)
    tx = (tabular_adv_em * new_upm - (s_max - s_min)) * 0.50 - s_min
    pen = TTGlyphPen(glyph_set)
    glyph_set[gn].draw(TransformPen(pen, (sx, 0, xy, sy, tx, 0)))
    return pen.glyph()


def adjust_char_width(
    glyph_set,
    gn: str,
    ch: str,
    glyf_table,
    hmtx,
    new_upm: int,
    target_adv_em: float,
    shear: float,
    min_letter_scale: float = 0.84,
    min_letter_total_sb: float = 0.018,
) -> float:
    """Tune character advance width via proportional sidebearings first, then gentle horizontal scaling."""
    g = glyf_table[gn]
    target_adv = round(target_adv_em * new_upm)
    if g.numberOfContours == 0:
        hmtx[gn] = (target_adv, hmtx[gn][1])
        return 1.0
    g.recalcBounds(glyf_table)
    cur_adv, cur_lsb = hmtx[gn]
    if abs(target_adv - cur_adv) <= 2:
        return 1.0

    coords, _, _ = g.getCoordinates(glyf_table)
    uxs = [x - shear * y for x, y in coords]
    u_min, u_max = min(uxs), max(uxs)
    u_ink_w = u_max - u_min
    cur_u_lsb, cur_u_rsb = u_min, cur_adv - u_max

    if ch in ("/", "\\"):
        min_side, min_total_sb, floor_total_sb, min_sx = (
            0.003 * new_upm,
            0.006 * new_upm,
            0.006 * new_upm,
            0.78,
        )
    elif ch in ("_", "—", "–"):
        min_side, min_total_sb, floor_total_sb, min_sx = 0.0, 0.0, 0.0, 0.70
    elif ch == "f":
        min_side = (min_letter_total_sb / 2.0) * new_upm
        min_total_sb = min_letter_total_sb * new_upm
        floor_total_sb = min_letter_total_sb * new_upm
        min_sx = min_letter_scale
    else:
        min_side = (0.012 if target_adv_em < 0.36 else 0.015) * new_upm
        min_total_sb = (0.024 if target_adv_em < 0.36 else 0.046) * new_upm
        floor_total_sb = 0.022 * new_upm
        min_sx = max(0.85, min_letter_scale)

    if u_ink_w + min_total_sb <= target_adv:
        new_total_sb = target_adv - u_ink_w
        if ch == "j":
            desired_u_lsb = cur_u_lsb
        else:
            pos_l, pos_r = max(cur_u_lsb, 1.0), max(cur_u_rsb, 1.0)
            desired_u_lsb = new_total_sb * (pos_l / (pos_l + pos_r))
            floor_s = min(min_side, new_total_sb * 0.45)
            desired_u_lsb = max(floor_s, min(new_total_sb - floor_s, desired_u_lsb))
        shift_x = round(desired_u_lsb - cur_u_lsb)
        if shift_x != 0:
            pen = TTGlyphPen(glyph_set)
            glyph_set[gn].draw(TransformPen(pen, (1, 0, 0, 1, shift_x, 0)))
            ng = pen.glyph()
            ng.recalcBounds(glyf_table)
            glyf_table[gn] = ng
            hmtx[gn] = (target_adv, ng.xMin)
        else:
            hmtx[gn] = (target_adv, cur_lsb)
        return 1.0

    sx = max(min_sx, (target_adv - min_total_sb) / u_ink_w)
    scaled_u_ink = u_ink_w * sx
    final_adv = max(target_adv, round(scaled_u_ink + floor_total_sb))
    new_total_sb = final_adv - scaled_u_ink
    if ch == "j":
        desired_u_lsb = cur_u_lsb
    else:
        pos_l, pos_r = max(cur_u_lsb, 1.0), max(cur_u_rsb, 1.0)
        desired_u_lsb = new_total_sb * (pos_l / (pos_l + pos_r))
        floor_s = min(min_side, new_total_sb * 0.45)
        desired_u_lsb = max(floor_s, min(new_total_sb - floor_s, desired_u_lsb))
    xy = shear * (1.0 - sx)
    tx = round(desired_u_lsb - u_min * sx)
    pen = TTGlyphPen(glyph_set)
    glyph_set[gn].draw(TransformPen(pen, (sx, 0, xy, 1.0, tx, 0)))
    ng = pen.glyph()
    ng.recalcBounds(glyf_table)
    glyf_table[gn] = ng
    hmtx[gn] = (final_adv, ng.xMin)
    return round(sx, 3)


def refine_gpos_kerning(tt: TTFont, digit_set: set[str], non_digit_damp: float = 0.35) -> None:
    """Zero out all GPOS kerning pairs involving digits and dampen residual non-digit micro-kerning."""
    if "GPOS" not in tt:
        return
    gpos = tt["GPOS"].table
    if not gpos.LookupList:
        return
    for lookup in gpos.LookupList.Lookup:
        if lookup.LookupType != 2:
            continue
        for st in lookup.SubTable:
            if st.Format == 1:
                for idx, g1 in enumerate(st.Coverage.glyphs):
                    new_pvrs = []
                    for pvr in st.PairSet[idx].PairValueRecord:
                        if g1 in digit_set or pvr.SecondGlyph in digit_set:
                            continue
                        if pvr.Value1 and getattr(pvr.Value1, "XAdvance", 0):
                            pvr.Value1.XAdvance = round(pvr.Value1.XAdvance * non_digit_damp)
                        if pvr.Value1 and getattr(pvr.Value1, "XAdvance", 0) != 0:
                            new_pvrs.append(pvr)
                    st.PairSet[idx].PairValueRecord = new_pvrs
            elif st.Format == 2:
                c1, c2 = st.ClassDef1.classDefs, st.ClassDef2.classDefs
                # Isolate digits into dedicated zero-kern classes for both ClassDef1 and ClassDef2.
                new_c1: dict[int, int] = {}
                new_c2: dict[int, int] = {}
                for gn in sorted(digit_set):
                    oc = c1.get(gn, 0)
                    if oc not in new_c1:
                        new_c1[oc] = len(st.Class1Record)
                        st.Class1Record.append(copy.deepcopy(st.Class1Record[oc]))
                    c1[gn] = new_c1[oc]
                st.Class1Count = len(st.Class1Record)
                for gn in sorted(digit_set):
                    oc = c2.get(gn, 0)
                    if oc not in new_c2:
                        new_c2[oc] = st.Class2Count
                        for r1 in st.Class1Record:
                            r1.Class2Record.append(copy.deepcopy(r1.Class2Record[oc]))
                        st.Class2Count += 1
                    c2[gn] = new_c2[oc]

                d1_classes, d2_classes = set(new_c1.values()), set(new_c2.values())
                for cl1, r1 in enumerate(st.Class1Record):
                    for cl2, r2 in enumerate(r1.Class2Record):
                        v1 = r2.Value1
                        if not v1 or not hasattr(v1, "XAdvance") or not v1.XAdvance:
                            continue
                        if cl1 in d1_classes or cl2 in d2_classes:
                            v1.XAdvance = 0
                        else:
                            v1.XAdvance = round(v1.XAdvance * non_digit_damp)


def rename_font_family(tt: TTFont, new_family: str, subfamily: str) -> None:
    """Write complete RMG Sans family identity and dual SIL OFL 1.1 copyright metadata to the name table."""
    ps_sub = subfamily.replace(" ", "")
    ps_name = f"{new_family.replace(' ', '')}-{ps_sub}"
    full_name = f"{new_family} {subfamily}" if subfamily != "Regular" else new_family
    updates = {
        0: RMG_SANS_COPYRIGHT,
        1: new_family,
        2: subfamily,
        3: f"4.001;RMG;{ps_name}",
        4: full_name,
        5: RMG_SANS_VERSION,
        6: ps_name,
        8: RMG_SANS_MANUFACTURER,
        11: RMG_SANS_URL,
        13: RMG_SANS_LICENSE,
        14: RMG_SANS_LICENSE_URL,
        16: new_family,
        17: subfamily,
    }
    for nid, val in updates.items():
        tt["name"].setName(val, nid, 3, 1, 0x409)
        tt["name"].setName(val, nid, 1, 0, 0)


def build_rmg_sans_face(
    font: TTFont,
    family: str,
    calibration: dict[str, float],
    face_spec: dict[str, object],
) -> None:
    """Apply clean-room RMG Sans calibration and OFL renaming to a loaded Inter TTFont."""
    descriptors = face_spec.get("descriptors") or {}
    subfamily = subfamily_from_descriptors(descriptors)
    is_bold = str(descriptors.get("weight", "400")) == "700"
    letter_scale = float(face_spec["letterScale"])
    max_ink_w = float(face_spec["maxDigitInkWidth"])
    adv_table = WIDTH_PROFILES[str(face_spec["widthProfile"])]

    tabular_adv = float(calibration.get("tabularDigitAdvance", 0.5562))
    space_adv = float(calibration.get("spaceAdvance", 0.2778))
    one_top_h = float(calibration.get("oneTopHeight", 0.728))
    seven_top_h = float(calibration.get("sevenTopHeight", 0.716))
    seven_bend = float(calibration.get("sevenBendStrength", 0.70))
    digit_cap_h = float(calibration.get("digitCapHeight", 0.718))
    kerning_damp = float(calibration.get("nonDigitKerningDamp", 0.35))
    min_letter_scale = float(calibration.get("minLetterScale", 0.84))
    min_letter_sb = float(calibration.get("minLetterTotalSidebearing", 0.018))

    new_upm = round(font["head"].unitsPerEm / letter_scale)
    font["head"].unitsPerEm = new_upm

    cmap = font.getBestCmap() or {}
    hmtx = font["hmtx"]
    glyf = font["glyf"]
    glyph_set = font.getGlyphSet()
    italic_deg = font["post"].italicAngle
    shear = math.tan(math.radians(-italic_deg)) if abs(italic_deg) > 0.1 else 0.0

    # 1. Calibrate all non-digit characters in the 99-char table (space, letters, ASCII & transit punctuation).
    for ch, target_em in adv_table.items():
        if ch in "0123456789":
            continue
        cp = ord(ch)
        if cp not in cmap:
            continue
        effective_adv = space_adv if ch == " " else target_em
        adjust_char_width(
            glyph_set,
            cmap[cp],
            ch,
            glyf,
            hmtx,
            new_upm,
            effective_adv,
            shear,
            min_letter_scale=min_letter_scale,
            min_letter_total_sb=min_letter_sb,
        )

    # 2. Build tabular 0-9 (sculpted 1 & 7, pure Inter outlines for 0,2-6,8-9) and mirror to *.tf.
    target_adv = round(tabular_adv * new_upm)
    digit_gns: dict[str, str] = {}
    for d in "0123456789":
        gn = cmap[ord(d)]
        digit_gns[d] = gn
        g = glyf[gn]
        g.recalcBounds(glyf)
        if d == "1":
            ng = sculpt_one_locked(
                g,
                glyf,
                new_upm,
                is_bold,
                shear,
                tabular_adv_em=tabular_adv,
                target_top_em=one_top_h,
            )
        elif d == "7":
            ng = sculpt_seven_locked(
                g,
                glyf,
                new_upm,
                is_bold,
                shear,
                max_ink_w,
                tabular_adv_em=tabular_adv,
                target_top_em=seven_top_h,
                bend_strength=seven_bend,
            )
        else:
            ng = fit_inter_digit_clean(
                glyph_set,
                gn,
                g,
                glyf,
                new_upm,
                shear,
                max_ink_w,
                digit_cap_h,
                tabular_adv_em=tabular_adv,
            )
        ng.recalcBounds(glyf)
        glyf[gn] = ng
        hmtx[gn] = (target_adv, ng.xMin)

    for d, tf_gn in TABULAR_DIGIT_GLYPHS.items():
        if tf_gn in glyf:
            glyf[tf_gn] = copy.deepcopy(glyf[digit_gns[d]])
            hmtx[tf_gn] = hmtx[digit_gns[d]]

    # 3. Neutralize all digit-involving kerning and dampen non-digit micro-kerning.
    refine_gpos_kerning(
        font,
        set(digit_gns.values()) | set(TABULAR_DIGIT_GLYPHS.values()),
        non_digit_damp=kerning_damp,
    )

    # 4. Write RMG Sans identity and SIL OFL 1.1 dual-copyright metadata.
    rename_font_family(font, family, subfamily)


def verify_rmg_sans_font(
    font: TTFont,
    family: str,
    calibration: dict[str, float],
    face_spec: dict[str, object],
) -> None:
    """Verify RMG Sans geometry, tabular digit bounds, collision-free spacing, GPOS, and OFL metadata."""
    upm = font["head"].unitsPerEm
    cmap = font.getBestCmap() or {}
    hmtx = font["hmtx"]
    glyf = font["glyf"]
    italic_deg = font["post"].italicAngle
    shear = math.tan(math.radians(-italic_deg)) if abs(italic_deg) > 0.1 else 0.0

    tabular_adv = float(calibration.get("tabularDigitAdvance", 0.5562))
    one_top_h = float(calibration.get("oneTopHeight", 0.728))
    max_ink_w = float(face_spec["maxDigitInkWidth"])
    descriptors = face_spec.get("descriptors") or {}
    subfamily = subfamily_from_descriptors(descriptors)

    # 1. Digits 0-9 and *.tf advance width and upright ink width checks.
    digit_gns: set[str] = set()
    for d in "0123456789":
        gn = cmap[ord(d)]
        digit_gns.add(gn)
        tf_gn = TABULAR_DIGIT_GLYPHS[d]
        check_gns = [gn] + ([tf_gn] if tf_gn in glyf else [])
        if tf_gn in glyf:
            digit_gns.add(tf_gn)
        for cur_gn in check_gns:
            adv_em = hmtx[cur_gn][0] / upm
            if abs(adv_em - tabular_adv) > 0.001:
                raise ValueError(
                    f"{family} {subfamily} glyph '{cur_gn}' advance {adv_em:.4f}em != {tabular_adv:.4f}em"
                )
            coords, _, _ = glyf[cur_gn].getCoordinates(glyf)
            uxs = [x - shear * y for x, y in coords]
            ink_em = (max(uxs) - min(uxs)) / upm
            if ink_em > max_ink_w + 0.003:
                raise ValueError(
                    f"{family} {subfamily} glyph '{cur_gn}' upright ink width {ink_em:.4f}em > {max_ink_w:.4f}em"
                )

    # 2. Digit '1' geometry: cap height, equal top/bottom shaft width, no bottom serif.
    one_g = glyf[cmap[ord("1")]]
    one_coords, _, _ = one_g.getCoordinates(glyf)
    one_pts = [(x - shear * y, float(y)) for x, y in one_coords]
    one_y_max = max(y for _, y in one_pts)
    if abs((one_y_max / upm) - one_top_h) > 0.002:
        raise ValueError(
            f"{family} {subfamily} digit '1' height {one_y_max / upm:.4f}em != {one_top_h:.4f}em"
        )
    bottom_xs = sorted(x for x, y in one_pts if abs(y) <= 2.0)
    top_xs = sorted(x for x, y in one_pts if abs(y - one_y_max) <= 2.0)
    if len(bottom_xs) != 2 or len(top_xs) != 2:
        raise ValueError(f"{family} {subfamily} digit '1' must have clean flat top/bottom without bottom serif")
    bottom_w = bottom_xs[1] - bottom_xs[0]
    top_w = top_xs[1] - top_xs[0]
    if abs(top_w - bottom_w) > 3.0:
        raise ValueError(
            f"{family} {subfamily} digit '1' top shaft width ({top_w:.1f}) != bottom shaft width ({bottom_w:.1f})"
        )

    # 3. Digit '7' must contain quadratic Bezier curve control points (off-curve flags).
    seven_g = glyf[cmap[ord("7")]]
    _, _, seven_flags = seven_g.getCoordinates(glyf)
    if not any((flag & 1) == 0 for flag in seven_flags):
        raise ValueError(f"{family} {subfamily} digit '7' is missing quadratic Bezier curve control points")

    # 4. Full alphabet collision audit: all non-'j' pairs must retain safe upright clearance.
    min_pair_gap = 0.017 if abs(italic_deg) <= 0.1 else 0.016
    upright_bounds: dict[str, tuple[float, float, float]] = {}
    for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz":
        gn = cmap[ord(ch)]
        adv = float(hmtx[gn][0])
        coords, _, _ = glyf[gn].getCoordinates(glyf)
        uxs = [x - shear * y for x, y in coords]
        upright_bounds[ch] = (adv, min(uxs), max(uxs))
    for a in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz":
        adv_a, _, umax_a = upright_bounds[a]
        rsb_a = adv_a - umax_a
        for b in "abcdefghijklmnopqrstuvwxyz":
            if b == "j":
                continue
            _, umin_b, _ = upright_bounds[b]
            gap_em = (rsb_a + umin_b) / upm
            if gap_em < min_pair_gap:
                raise ValueError(
                    f"{family} {subfamily} tight letter pair '{a}{b}' gap {gap_em:.4f}em < {min_pair_gap:.3f}em"
                )

    # 5. GPOS must contain zero non-zero kerning values involving any digit glyph.
    if "GPOS" in font and font["GPOS"].table.LookupList:
        for lookup in font["GPOS"].table.LookupList.Lookup:
            if lookup.LookupType != 2:
                continue
            for st in lookup.SubTable:
                if st.Format == 1:
                    for idx, g1 in enumerate(st.Coverage.glyphs):
                        for pvr in st.PairSet[idx].PairValueRecord:
                            if g1 in digit_gns or pvr.SecondGlyph in digit_gns:
                                val = getattr(pvr.Value1, "XAdvance", 0) if pvr.Value1 else 0
                                if val != 0:
                                    raise ValueError(
                                        f"{family} {subfamily} non-zero digit kerning ({g1}, {pvr.SecondGlyph})={val}"
                                    )
                elif st.Format == 2:
                    c1 = st.ClassDef1.classDefs
                    c2 = st.ClassDef2.classDefs
                    d1_classes = {c1.get(gn, 0) for gn in digit_gns if gn in c1}
                    d2_classes = {c2.get(gn, 0) for gn in digit_gns if gn in c2}
                    for cl1, r1 in enumerate(st.Class1Record):
                        for cl2, r2 in enumerate(r1.Class2Record):
                            if cl1 in d1_classes or cl2 in d2_classes:
                                val = getattr(r2.Value1, "XAdvance", 0) if r2.Value1 else 0
                                if val != 0:
                                    raise ValueError(
                                        f"{family} {subfamily} non-zero digit class kerning ({cl1}, {cl2})={val}"
                                    )

    # 6. Verify name table metadata matches RMG Sans and SIL OFL 1.1 requirements.
    name_table = font["name"]
    ps_sub = subfamily.replace(" ", "")
    expected_ps = f"{family.replace(' ', '')}-{ps_sub}"
    expected_names = {
        0: RMG_SANS_COPYRIGHT,
        1: family,
        2: subfamily,
        6: expected_ps,
        8: RMG_SANS_MANUFACTURER,
        13: RMG_SANS_LICENSE,
        14: RMG_SANS_LICENSE_URL,
    }
    for nid, expected_val in expected_names.items():
        actual_val = name_table.getName(nid, 3, 1, 0x409)
        if actual_val is None or actual_val.toUnicode() != expected_val:
            raise ValueError(
                f"{family} {subfamily} nameID={nid} mismatch: got {actual_val.toUnicode() if actual_val else None!r}"
            )


def encode_font(
    source_bytes: bytes,
    codepoints: set[int],
    split: bool,
    family: str | None = None,
    calibration: dict[str, float] | None = None,
    face_spec: dict[str, object] | None = None,
) -> bytes:
    """Transform (when calibrated), subset (when split=True), and compress a source font into WOFF2 bytes."""
    font = TTFont(BytesIO(source_bytes), recalcTimestamp=False)
    if calibration and family and face_spec:
        build_rmg_sans_face(font, family, calibration, face_spec)
    if split:
        # Include variation selectors referenced by this shard's base codepoints in format-14 cmap.
        selectors = {
            selector
            for base, selector in variation_sequences(font)
            if base in codepoints
        }
        options = subset.Options(
            layout_features=["*"],
            layout_scripts=["*"],
            name_IDs=["*"],
            name_languages=["*"],
            name_legacy=True,
            glyph_names=True,
            # Mirrored glyphs stay in core; do not expand another shard's cmap.
            bidi_closure=False,
        )
        subsetter = subset.Subsetter(options=options)
        subsetter.populate(unicodes=codepoints | selectors)
        subsetter.subset(font)
    font.flavor = "woff2"
    output = BytesIO()
    font.save(output, reorderTables=True)
    font.close()
    return output.getvalue()


def verify_font(
    content: bytes,
    expected: set[int],
    expected_uvs: dict[tuple[int, int], str | bool | None],
    family: str | None = None,
    calibration: dict[str, float] | None = None,
    face_spec: dict[str, object] | None = None,
) -> None:
    """Verify WOFF2 signature, exact cmap / variation-sequence parity, and derived font invariants."""
    if content[:4] != b"wOF2":
        raise ValueError("Generated resource is not a WOFF2 font")
    generated = TTFont(BytesIO(content), recalcTimestamp=False)
    actual_cmap = generated.getBestCmap() or {}
    if set(actual_cmap) != expected:
        raise ValueError("Generated cmap differs from its assigned Unicode range")
    if variation_sequences(generated) != expected_uvs:
        raise ValueError("Generated variation sequences differ from the original")
    if calibration and family and face_spec:
        verify_rmg_sans_font(generated, family, calibration, face_spec)
    generated.close()


def process(check: bool) -> None:
    sources = json.loads(SOURCES_PATH.read_text(encoding="utf-8"))
    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    expected_config = {family: config[family] for family in LEGACY_FAMILIES if family in config}
    total_source = total_generated = 0

    for family, metadata in sources.items():
        # Families with multiple weights/styles declare "faces"; single-face families use "file".
        face_specs = metadata.get("faces") or [{"file": metadata["file"]}]
        calibration = metadata.get("calibration")
        family_faces = []

        for face_spec in face_specs:
            source_path = SOURCE_FONT_DIR / face_spec["file"]
            source_bytes = source_path.read_bytes()
            original = TTFont(BytesIO(source_bytes), recalcTimestamp=False)
            original_cmap = original.getBestCmap() or {}
            original_uvs = variation_sequences(original)
            groups = partition(set(original_cmap), metadata["split"])
            stem = str(face_spec.get("outputStem") or Path(face_spec["file"]).stem)
            expected_names: set[str] = set()
            all_codepoints: set[int] = set()
            all_uvs = {}
            face_size = 0
            print(
                f"{'Checking' if check else 'Building'} {family} ({face_spec['file']} -> {stem}): {len(groups)} face(s)",
                flush=True,
            )

            for suffix, codepoints in groups:
                name = f"{stem}{'.' + suffix if suffix else ''}.woff2"
                path = FONT_DIR / name
                if all_codepoints & codepoints:
                    raise ValueError(f"Overlapping Unicode ranges in {family} ({face_spec['file']})")
                all_codepoints.update(codepoints)
                expected_uvs = {
                    pair: glyph for pair, glyph in original_uvs.items() if pair[0] in codepoints
                }
                if check:
                    content = path.read_bytes()
                else:
                    content = encode_font(
                        source_bytes,
                        codepoints,
                        metadata["split"],
                        family=family,
                        calibration=calibration,
                        face_spec=face_spec,
                    )
                verify_font(
                    content,
                    codepoints,
                    expected_uvs,
                    family=family,
                    calibration=calibration,
                    face_spec=face_spec,
                )
                if not check:
                    path.write_bytes(content)
                all_uvs.update(expected_uvs)
                face_size += len(content)
                expected_names.add(name)

                descriptors = {"display": "swap", **face_spec.get("descriptors", {})}
                if metadata["split"]:
                    # Selectors stay inside cmap format 14, not in unicodeRange, to avoid extra shard downloads.
                    descriptors["unicodeRange"] = (
                        f"U+{min(codepoints):04X}-{max(codepoints):04X}"
                        if suffix == "ext"
                        else unicode_range(codepoints)
                    )
                family_faces.append(
                    {
                        "source": f"url('/fonts/{name}')",
                        "descriptors": descriptors,
                    }
                )

            if all_codepoints != set(original_cmap) or all_uvs != original_uvs:
                raise ValueError(f"Incomplete Unicode coverage for {family} ({face_spec['file']})")

            # Match only exact stem or stem.<shard>.woff2 so e.g. RMGSans-Bold does not match RMGSans-BoldItalic.
            stale_names = (
                {p.name for p in FONT_DIR.glob(f"{stem}.*.woff2")}
                | ({f"{stem}.woff2"} if (FONT_DIR / f"{stem}.woff2").exists() else set())
            ) - expected_names
            if stale_names:
                if check:
                    raise ValueError(f"Stale generated resources: {', '.join(sorted(stale_names))}")
                for stale in sorted(stale_names):
                    (FONT_DIR / stale).unlink()

            print(f"  {len(source_bytes):,} source bytes -> {face_size:,} WOFF2 bytes; complete cmap/UVS", flush=True)
            total_source += len(source_bytes)
            total_generated += face_size
            original.close()

        # Group multi-face families (multiple weights/styles or shards) into one FontFaceConfig[]
        # so rmg-runtime registers all faces under the same CSS font-family.
        configs: list[object] = []
        if metadata.get("local"):
            configs.append({"source": f"local({metadata['local']})"})
        if metadata["split"] or len(family_faces) > 1:
            configs.append(family_faces)
        else:
            configs.extend(family_faces)
        expected_config[family] = {
            "displayName": metadata["displayName"],
            "url": metadata["url"],
            "configs": configs,
        }

    if check:
        if config != expected_config:
            raise ValueError("Font config does not match the sources; run npm run fonts:build")
    else:
        CONFIG_PATH.write_text(json_text(expected_config), encoding="utf-8")
    print(f"Total: {total_source:,} source bytes -> {total_generated:,} WOFF2 bytes", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify generated assets without changing files")
    args = parser.parse_args()
    logging.getLogger("fontTools.subset").setLevel(logging.ERROR)
    try:
        process(args.check)
    except Exception as error:
        sys.exit(f"Font generation failed: {error}")


if __name__ == "__main__":
    main()
