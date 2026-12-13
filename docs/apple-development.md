# Apple Development (iOS)

The iOS (16.0+) Xcode project lives directly in `tauri/gen/apple/railmapgen.xcodeproj` alongside its Swift and Objective-C++ sources.

## Prerequisites

- macOS with full Xcode installed (`sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer`)
- Node.js 24+
- Rust (`rustup`) with iOS targets:
  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim
  ```

## Prepare Resources & Open Xcode

```bash
npm ci
npm run apple:resources
npm run apple:open
```

Options for `npm run apple:resources -- ...`:
- `--refresh-assets`: re-clone cached `gh-pages` bundles of the 8 child applications
- `--offline`: reuse the existing cache without accessing the network
- `--skip-host-build`: reuse an existing `dist/` host build

## Offline Resources

`scripts/apple/resources.mjs` builds the local host app (`npm run build`), downloads the `gh-pages` branch of each child application (`rmg`, `rmg-palette`, `rmg-templates`, `rmp`, `rmp-gallery`, `rmp-designer`, `rma`, `rsg`) into `tauri/.build/apple-cache/repos/`, sets `instance: "AppStore"` in each `info.json`, validates font manifests, and stages the result into `tauri/ui/`.

During iOS builds, `scripts/apple/build.mjs` compiles the Rust static library (`libapp.a`) and copies `tauri/ui/` into `.app/assets/ui` and `tauri/fonts/` + `tauri/ui/rmp/fonts/` into `.app/assets/fonts` for native `resvg` PNG exports.

## App Store Connect Upload Workflow

`.github/workflows/upload-ios.yml` runs native checks and an unsigned `xcodebuild` on `macos-26` for pull requests and pushes to `main`. Manual `workflow_dispatch` (or the monthly schedule on `main`) supports three `release_mode` values:
- `publish`: upload IPA, poll build processing, update localized release notes from `scripts/apple/release-notes.json`, and submit for App Review with `AFTER_APPROVAL` automatic release (main branch only).
- `appstore-upload`: upload signed IPA without submitting for App Review (main branch only).
- `internal`: upload signed IPA for TestFlight internal testing only.

## Local Tests

```bash
npm run apple:test
python3 -m unittest discover -s scripts/apple/tests -p 'test_*.py'
```
