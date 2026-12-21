# Shared Web Fonts (Generated — Do Not Edit Manually)

> **Warning**: All font files in `public/fonts/` are **generated web assets (`*.woff2`)** and the runtime manifest (`config.json`). **Do not place raw `.ttf`/`.otf` fonts here or edit `config.json` by hand.**
>
> `npm run build` and CI automatically run `scripts/check-public-fonts.mjs` and will fail if any raw or unreferenced font file is placed in `public/fonts/`.

## Directory Layout

- **`tauri/fonts/`** — Original source fonts (`.ttf`/`.otf`), bundled directly into the desktop app's `resources/fonts/` for `fontdb`/`resvg` and used as the build input for web fonts.
- **`public/fonts/`** — Generated web `.woff2` files, `config.json` (consumed by `@railmapgen/rmg-runtime` at `/fonts/config.json`), and `*-LICENSE.txt` files.

## Adding or Updating a Font

1. Put the original `.ttf` / `.otf` file in `tauri/fonts/`.
2. (Optional) Place the font's license file as `public/fonts/<Name>-LICENSE.txt`.
3. Add or update an entry in `scripts/font-sources.json`:

   Single-face family:
   ```json
   {
       "Font Family Name": {
           "file": "MyFont-Regular.ttf",
           "displayName": "Display Name shown in Web Fonts dialog",
           "url": "https://upstream-font-homepage.example/",
           "split": false,
           "local": "OptionalLocalFontName"
       }
   }
   ```

   Multi-weight/style family (e.g. `RMG Sans`, `Noto Sans CJK SC`):
   ```json
   {
       "Font Family Name": {
           "displayName": "Display Name shown in Web Fonts dialog",
           "url": "https://upstream-font-homepage.example/",
           "split": false,
           "faces": [
               { "file": "MyFont-Regular.ttf", "descriptors": { "weight": "400", "style": "normal" } },
               { "file": "MyFont-Bold.ttf", "descriptors": { "weight": "700", "style": "normal" } }
           ]
       }
   }
   ```

   **Field reference:**
   - **Key (`"Font Family Name"`)**: CSS `font-family` name matching `config.json` and the font's OpenType family name (`nameID=1`).
   - **`file`** (required for single-face families): Filename inside `tauri/fonts/`.
   - **`faces`** (required for multi-weight/style families): Array of `{ file, descriptors }` entries registered under the same CSS `font-family` (e.g. `weight`, `style`).
   - **`displayName`** (required): Human-readable name displayed in the Web Fonts dialog.
   - **`url`** (required): Official homepage or download URL linked from the Web Fonts dialog.
   - **`split`** (required): `true` for large CJK fonts (splits into ~20 `unicode-range` `.woff2` shards per face); `false` for smaller Western fonts (outputs a single `.woff2` per face).
   - **`local`** (optional): Local font name to try via `local(...)` before falling back to the remote `.woff2` (used by `Vegur-Bold` and `Vegur-Regular`).

4. Regenerate and verify the web fonts (requires Python 3.10+ with `scripts/requirements-fonts.txt` installed, e.g. in a temporary virtual environment):

   ```sh
   python3 -m pip install -r scripts/requirements-fonts.txt
   npm run fonts:build
   npm run fonts:check
   ```

Generation is separate from the normal website build; committed `.woff2` assets are copied from `public/fonts` to `dist/fonts` by Vite. `npm run fonts:check` validates `public/fonts/` cleanliness, WOFF2 signatures, exact Unicode coverage, variation sequences, and manifest consistency.

## Derived Fonts

- **`RMG Sans`** (`tauri/fonts/RMGSans-{Regular,Bold,Italic,BoldItalic}.ttf` and generated `public/fonts/RMGSans-*.woff2`, built in [railmapgen/rmg-sans](https://github.com/railmapgen/rmg-sans) and licensed under `RMGSans-LICENSE.txt` — SIL OFL 1.1) is a modified derivative of `Inter` v4.001 (SIL OFL 1.1, `The Inter Project Authors`):
  - Applies global UPM scaling (`head.unitsPerEm` adjusted per face, affecting all glyphs and vertical metrics relative to the em square).
  - Calibrates advance widths across printable ASCII (`0x20–0x7E`) and common transit punctuation (`·`, `•`, `–`, `—`) via proportional sidebearing adjustment first, falling back to gentle horizontal outline scaling (down to `0.84×`, or `0.78×` for `/`/`\` and `0.70×` for `_`/`–`/`—`) to prevent collisions.
  - Standardizes tabular digits (`0–9` and `*.tf`) to `0.5562em` with controlled upright ink width, preserving native `Inter` outlines for `0, 2–3, 5–6, 8–9` while refining `1` (`0.728em` cap height, uniform shaft, no bottom serif), `4` (matching vertical stem width to `1` with refined left overhang and crossbar), and `7` (softly curved diagonal stem).
  - Removes digit-involving GPOS kerning and dampens residual non-digit kerning to `0.35×`.
  - Updates OpenType `name` and `OS/2` metadata (`RMG Sans` identity, dual copyright notices, `RMG ` vendor ID, attribution-only designer/trademark notices, embedded modification description, and SIL OFL 1.1 section 4 non-endorsement notice).

## Partitioning & Legacy Fonts

- Western fonts (`split: false`, e.g. `RMG Sans`, `Vegur-Bold`, `Vegur-Regular`) are emitted as a single WOFF2 face without `unicodeRange`.
- CJK fonts (`split: true`, e.g. `Noto Sans CJK SC`, `Taipei Sans TC Beta`) use the same basic-Han boundaries as the legacy MTR fonts: `U+4E00–4FFF`, then 2,048-codepoint windows through `U+9FFF`. BMP radicals, Extension A, and compatibility ideographs use aligned 2,048-codepoint windows; sparse supplementary-plane Han characters (`U+20000+`) are grouped into a single `ext` shard with a compact min–max `unicodeRange`. Non-Han characters form `core`, with Hangul in `hangul`.
- Variation selectors are retained in the relevant shard's format-14 cmap without repeating them across manifest `unicodeRange` entries. OpenType shaping features, glyph closure, hinting, names, and license metadata are preserved.
- Legacy `GenYoMinTW-SB` `.woff2` shards and its `config.json` entry are kept untouched for backwards compatibility, while its original `GenYoMin-TW-SB.ttf` now lives in `tauri/fonts/`.
