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
npm run tauri -- ios build --debug --open
```

> **Important:** Do **not** open `tauri/gen/apple/railmapgen.xcodeproj` directly by double-clicking it or running bare `xcodebuild`. The `Build Rust Code` phase invokes Tauri's standard `tauri ios xcode-script`, which connects to the options server started by the Tauri CLI.
>
> Always launch Xcode through the Tauri CLI and keep that terminal running while building or debugging in Xcode:
> - **Offline bundle mode** (loads `.app/assets/ui` with `custom-protocol` enabled):
>   ```bash
>   npm run tauri -- ios build --debug --open
>   ```
> - **Live Vite dev server mode** (hot reload against the local frontend):
>   ```bash
>   npm run tauri -- ios dev --open
>   ```
>
> Note that `tauri ios build` may update `tauri/gen/apple/railmapgen_iOS/Info.plist` (and `project.pbxproj` if signing/config overrides are passed) locally. Avoid committing accidental local mutations to those files.

## Offline Resources

`tauri/scripts/apps.json` is the single manifest listing the host (`railmapgen.github.io`) and all bundled child applications (`rmg`, `rmg-palette`, `rmg-templates`, `rmp`, `rmp-gallery`, `rmp-designer`, `rma`, `rsg`). It is shared by desktop builds (`.github/workflows/build-tauri.yml`), iOS builds (`.github/workflows/upload-ios.yml`), and IPA verification (`scripts/apple/connect.py`).

By default, `npm run apple:resources` (`node tauri/scripts/prepare-ui.mjs --instance AppStore`) clones the `gh-pages` branch of the host and all child applications into `tauri/ui/`, strips `.git` metadata, sets `instance: "AppStore"` in each `info.json`, validates font manifests, and writes `tauri/.build/artifacts/ui-sources.json`.

- **Testing local host changes**: manually build the host and replace only the host files in `tauri/ui/` while reusing already-downloaded child applications:
  ```bash
  npm run build
  npm run apple:resources -- --host-dir dist
  ```
- **Testing a local child application**: build the child application locally and copy its built output into `tauri/ui/<app>/` (ensuring its `info.json` has `"instance": "AppStore"`).

During iOS builds, Xcode's `Build Rust Code` phase runs `tauri ios xcode-script` to produce `libapp.a`, and the `Synchronize offline applications` phase runs `tauri/scripts/sync-ios-assets.mjs` to copy `tauri/ui/` into `.app/assets/ui` and `tauri/fonts/` + `tauri/ui/rmp/fonts/` into `.app/assets/fonts` for native `resvg` PNG exports (skipped when `TAURI_RMT_SKIP_IOS_RESOURCES=1`).

## App Store Connect Upload Workflow

`.github/workflows/upload-ios.yml` runs native tests and an unsigned `npm run tauri -- ios build --debug --ci --no-sign --archive-only -- --locked` archive check on `macos-26` for pull requests and pushes to `main`. Manual `workflow_dispatch` (or the monthly schedule on `main`) supports three `release_mode` values:
- `publish`: upload IPA, poll build processing, update App Store release notes using the same release notes format and component version list as the desktop GitHub Release, and submit for App Review with `AFTER_APPROVAL` automatic release (main branch only).
- `appstore-upload`: upload signed IPA without submitting for App Review (main branch only).
- `internal`: upload signed IPA for TestFlight internal testing only.

## Local Tests

```bash
npm run apple:test
node --test tauri/scripts/generate-tauri-latest-json.node-test.mjs
python3 -m unittest discover -s scripts/apple/tests -p 'test_*.py'
```
