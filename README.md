# Rail Map Toolkit

[Official Website](https://railmapgen.org) ![Website](https://img.shields.io/website?url=https%3A%2F%2Frailmapgen.org)
| [GitHub Pages](https://railmapgen.github.io) ![Website](https://img.shields.io/website?url=https%3A%2F%2Frailmapgen.github.io)

![GitHub License](https://img.shields.io/github/license/railmapgen/railmapgen.github.io)
![GitHub package.json version](https://img.shields.io/github/package-json/v/railmapgen/railmapgen.github.io)
![GitHub top language](https://img.shields.io/github/languages/top/railmapgen/railmapgen.github.io)

## Apple Development

The native iOS Xcode project is checked into `tauri/gen/apple/railmapgen.xcodeproj`:

```bash
npm ci
npm run apple:resources
npm run tauri -- ios build --debug --open
```

See [docs/apple-development.md](docs/apple-development.md) for prerequisites, offline resources, and App Store Connect uploads.
