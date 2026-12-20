#!/usr/bin/env python3
"""Build and verify shared web fonts from tauri/fonts into public/fonts."""

from __future__ import annotations

import argparse
from collections import defaultdict
from io import BytesIO
import json
import logging
from pathlib import Path
import sys

from fontTools import subset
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


def encode_font(source_bytes: bytes, codepoints: set[int], split: bool) -> bytes:
    """Subset (when split=True) and compress a source font into WOFF2 bytes."""
    font = TTFont(BytesIO(source_bytes), recalcTimestamp=False)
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
) -> None:
    """Verify WOFF2 signature and exact cmap / variation-sequence parity with the source."""
    if content[:4] != b"wOF2":
        raise ValueError("Generated resource is not a WOFF2 font")
    generated = TTFont(BytesIO(content), recalcTimestamp=False)
    actual_cmap = generated.getBestCmap() or {}
    if set(actual_cmap) != expected:
        raise ValueError("Generated cmap differs from its assigned Unicode range")
    if variation_sequences(generated) != expected_uvs:
        raise ValueError("Generated variation sequences differ from the original")
    generated.close()


def process(check: bool) -> None:
    sources = json.loads(SOURCES_PATH.read_text(encoding="utf-8"))
    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    expected_config = {family: config[family] for family in LEGACY_FAMILIES if family in config}
    total_source = total_generated = 0

    for family, metadata in sources.items():
        # Families with multiple weights/styles declare "faces"; single-face families use "file".
        face_specs = metadata.get("faces") or [{"file": metadata["file"]}]
        family_faces = []

        for face_spec in face_specs:
            source_path = SOURCE_FONT_DIR / face_spec["file"]
            source_bytes = source_path.read_bytes()
            original = TTFont(BytesIO(source_bytes), recalcTimestamp=False)
            original_cmap = original.getBestCmap() or {}
            original_uvs = variation_sequences(original)
            groups = partition(set(original_cmap), metadata["split"])
            stem = Path(face_spec["file"]).stem
            expected_names: set[str] = set()
            all_codepoints: set[int] = set()
            all_uvs = {}
            face_size = 0
            print(f"{'Checking' if check else 'Building'} {family} ({face_spec['file']}): {len(groups)} face(s)", flush=True)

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
                    content = encode_font(source_bytes, codepoints, metadata["split"])
                verify_font(content, codepoints, expected_uvs)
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

            # Match only exact stem or stem.<shard>.woff2 so e.g. Arimo-Bold does not match Arimo-BoldItalic.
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
