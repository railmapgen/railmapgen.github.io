#!/usr/bin/env node
// Invoked by Xcode's "Synchronize offline applications" build phase during iOS builds
// (see tauri/gen/apple/railmapgen.xcodeproj/project.pbxproj; skipped when TAURI_RMT_SKIP_IOS_RESOURCES=1).
// Copies tauri/ui into .app/assets/ui (served from disk by ios_assets::BundleAssets instead of
// embedding into libapp.a) and merges tauri/fonts + tauri/ui/rmp/fonts into .app/assets/fonts
// for native resvg PNG exports.
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tauriRoot = fileURLToPath(new URL('../', import.meta.url));

export function syncIosAssets(
    appPath,
    { uiSource = path.join(tauriRoot, 'ui'), tauriFonts = path.join(tauriRoot, 'fonts') } = {}
) {
    if (!appPath || !appPath.endsWith('.app') || !existsSync(appPath)) {
        throw new Error(`Missing built iOS application: ${appPath}`);
    }
    if (!existsSync(path.join(uiSource, 'index.html'))) {
        throw new Error('Offline resources are missing. Run npm run apple:resources.');
    }
    const rmpFonts = path.join(uiSource, 'rmp/fonts');
    for (const directory of [tauriFonts, rmpFonts]) {
        if (!existsSync(directory)) {
            throw new Error(`Missing font directory: ${directory}`);
        }
    }

    const assets = path.join(appPath, 'assets');
    mkdirSync(assets, { recursive: true });
    for (const name of ['ui', 'fonts']) {
        rmSync(path.join(assets, name), { recursive: true, force: true });
    }
    cpSync(uiSource, path.join(assets, 'ui'), { recursive: true });

    const fonts = path.join(assets, 'fonts');
    mkdirSync(fonts, { recursive: true });
    cpSync(tauriFonts, fonts, { recursive: true });
    cpSync(rmpFonts, fonts, { recursive: true });
}

function isMainModule() {
    if (!process.argv[1]) return false;
    const entry = existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : path.resolve(process.argv[1]);
    return entry === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
    try {
        if (!process.env.TARGET_BUILD_DIR || !process.env.WRAPPER_NAME) {
            throw new Error('Missing Xcode application resource destination (TARGET_BUILD_DIR / WRAPPER_NAME).');
        }
        syncIosAssets(path.join(process.env.TARGET_BUILD_DIR, process.env.WRAPPER_NAME));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}
