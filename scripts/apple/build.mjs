import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    appleRoot,
    capture,
    configuration,
    iosTriple,
    readJson,
    repoRoot,
    run,
    shellQuote,
    tauriRoot,
    withResourceLock,
} from './common.mjs';
import { prepareResources } from './resources.mjs';

const consumerLockTimeoutMs = 15 * 60 * 1000;
const cargoTargetDir = path.join(tauriRoot, 'target');

export function cargoArguments(platform, arch, config) {
    return [
        'rustc',
        '--locked',
        '--lib',
        '--crate-type',
        'staticlib',
        '--target',
        iosTriple(platform, arch),
        '--features',
        'custom-protocol',
        ...(configuration(config) === 'Release' ? ['--release'] : []),
    ];
}

function findCargo(environment = process.env) {
    const cargoBin = path.join(environment.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'bin');
    const searchPath = [cargoBin, environment.PATH].filter(Boolean).join(path.delimiter);
    try {
        return capture('/usr/bin/which', ['cargo'], { env: { ...environment, PATH: searchPath } });
    } catch {
        throw new Error('Missing cargo. Install Rust using rustup: https://rustup.rs');
    }
}

export function iosEnvironment(environment, { sdk, macSdk, cargoPath, nodePath = process.execPath, version }) {
    const env = {
        ...environment,
        PATH: [path.dirname(cargoPath), path.dirname(nodePath), environment.PATH].filter(Boolean).join(path.delimiter),
        SDKROOT: sdk,
        CC_SHELL_ESCAPED_FLAGS: '1',
        CARGO_TARGET_DIR: cargoTargetDir,
        IPHONEOS_DEPLOYMENT_TARGET: '16.0',
        TAURI_IOS_PROJECT_PATH: appleRoot,
        TAURI_IOS_APP_NAME: 'railmapgen',
        TAURI_CONFIG: JSON.stringify({ version, bundle: { resources: [] } }),
    };
    // Xcode supplies an iOS SDKROOT even to host build scripts. Host C/C++
    // dependencies need the macOS SDK, while target dependencies need iOS.
    for (const arch of ['aarch64', 'x86_64']) {
        for (const flag of ['CFLAGS', 'CXXFLAGS']) {
            const key = `${flag}_${arch}_apple_darwin`;
            env[key] = `${environment[key] ?? ''} -isysroot ${shellQuote(macSdk)}`.trim();
        }
    }
    return env;
}

export function synchronizeResources(
    appPath,
    source = path.join(tauriRoot, 'ui'),
    tauriFonts = path.join(tauriRoot, 'fonts')
) {
    if (!appPath.endsWith('.app') || !existsSync(appPath)) throw new Error(`Missing built iOS application: ${appPath}`);
    if (!existsSync(path.join(source, 'index.html')))
        throw new Error('Offline resources are missing. Run npm run apple:resources.');
    const assets = path.join(appPath, 'assets');
    mkdirSync(assets, { recursive: true });
    for (const name of ['ui', 'fonts']) rmSync(path.join(assets, name), { recursive: true, force: true });
    cpSync(source, path.join(assets, 'ui'), { recursive: true });
    const fonts = path.join(assets, 'fonts');
    mkdirSync(fonts, { recursive: true });
    for (const directory of [tauriFonts, path.join(source, 'rmp/fonts')]) {
        if (!existsSync(directory)) throw new Error(`Missing font directory: ${directory}`);
        cpSync(directory, fonts, { recursive: true });
    }
}

export async function synchronizeResourcesWithLock(
    appPath,
    source = path.join(tauriRoot, 'ui'),
    root = repoRoot,
    tauriFonts = path.join(root, 'tauri/fonts')
) {
    return withResourceLock(root, () => synchronizeResources(appPath, source, tauriFonts), {
        timeoutMs: consumerLockTimeoutMs,
    });
}

async function buildIos(config) {
    if (process.env.RMT_SKIP_RESOURCE_PREPARE !== '1') {
        await prepareResources({ buildHost: true, offline: true });
    }
    const platform = process.env.PLATFORM_NAME;
    const arches = [...new Set((process.env.ARCHS ?? '').trim().split(/\s+/).filter(Boolean))];
    if (!arches.length) throw new Error('Xcode did not provide ARCHS. Build using the railmapgen_iOS scheme.');
    const cargoPath = findCargo(process.env);
    const sdk = process.env.SDKROOT || capture('/usr/bin/xcrun', ['--sdk', platform, '--show-sdk-path']);
    const macSdk = capture('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path']);
    const version = readJson(path.join(repoRoot, 'package.json')).version;
    const baseEnv = iosEnvironment(process.env, { sdk, macSdk, cargoPath, nodePath: process.execPath, version });
    for (const arch of arches) {
        const triple = iosTriple(platform, arch);
        const env = { ...baseEnv };
        const minimumFlag =
            platform === 'iphonesimulator' ? '-mios-simulator-version-min=16.0' : '-miphoneos-version-min=16.0';
        for (const flag of ['CFLAGS', 'CXXFLAGS']) {
            const key = `${flag}_${triple.replaceAll('-', '_')}`;
            env[key] = `${process.env[key] ?? ''} -isysroot ${shellQuote(sdk)} ${minimumFlag}`.trim();
        }
        run(cargoPath, cargoArguments(platform, arch, config), { cwd: tauriRoot, env });
        const source = path.join(cargoTargetDir, triple, config.toLowerCase(), 'libapp_lib.a');
        const destination = path.join(appleRoot, 'Externals', platform, arch, process.env.CONFIGURATION);
        if (!existsSync(source)) throw new Error(`Cargo succeeded without creating ${source}.`);
        mkdirSync(destination, { recursive: true });
        cpSync(source, path.join(destination, 'libapp.a'));
    }
}

export async function build(operation) {
    if (operation === 'ios-resources') {
        if (!process.env.TARGET_BUILD_DIR || !process.env.WRAPPER_NAME)
            throw new Error('Missing Xcode application resource destination.');
        await synchronizeResourcesWithLock(path.join(process.env.TARGET_BUILD_DIR, process.env.WRAPPER_NAME));
        return;
    }
    const config = configuration(process.env.CONFIGURATION);
    console.log(`Building iOS Rust library (${config}).`);
    if (operation === 'ios') await buildIos(config);
    else throw new Error(`Unknown Apple build operation: ${operation}`);
}
