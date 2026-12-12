# Apple Development (iOS & macOS)

This repository generates standalone Xcode projects for iOS (16.0+) and local macOS development with offline-bundled Rail Map Toolkit applications.

## Prerequisites

- macOS with full Xcode installed (`sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer`)
- Node.js 24+
- Rust (`rustup`) with iOS targets:
  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim
  ```
- XcodeGen (`brew install xcodegen`)

## Generate & Open Xcode Workspace

```bash
npm ci
npm run apple:generate
npm run apple:open
```

Options for `npm run apple:generate -- ...`:
- `--ios-only`: skip generating the macOS aggregate project
- `--ci`: CI mode (requires only `aarch64-apple-ios` and remaps workspace paths)
- `--refresh-assets`: re-clone cached `gh-pages` bundles of the 8 child applications
- `--channel stable|TestFlight`: set `RMT_APPLE_CHANNEL`
- `--build-number NUMBER`: set iOS `CFBundleVersion` (1–3 dot-separated integers, starting with a positive integer)

## Offline Resources

`scripts/apple/resources.mjs` builds the local host app (`npm run build`), downloads the `gh-pages` branch of each child application (`rmg`, `rmg-palette`, `rmg-templates`, `rmp`, `rmp-gallery`, `rmp-designer`, `rma`, `rsg`) into `tauri/.build/apple-cache/repos/`, rewrites child `env(safe-area-inset-*)` literals to host-managed CSS variables, injects `edge-to-edge.css`, sets `instance: "AppStore"` in each `info.json`, and stages the result into `tauri/ui/`.

During iOS builds, `scripts/apple/build.mjs` copies `tauri/ui/` into `.app/assets/ui` and merges `tauri/fonts/` + `tauri/ui/rmp/fonts/` into `.app/assets/fonts` for native `resvg` PNG exports.

## App Store Connect Upload Workflow

`.github/workflows/upload-ios.yml` runs native checks on `macos-26` for pull requests and pushes to `main`. Manual `workflow_dispatch` (or the monthly schedule on `main`) supports three `release_mode` values:
- `publish`: upload IPA, poll build processing, update localized release notes from `scripts/apple/release-notes.json`, and submit for App Review with `AFTER_APPROVAL` automatic release (main branch only).
- `appstore-upload`: upload signed IPA without submitting for App Review (main branch only).
- `internal`: upload signed IPA for TestFlight internal testing only.

## Local Tests

```bash
npm run apple:test
python3 -m unittest discover -s scripts/apple/tests -p 'test_*.py'
```
