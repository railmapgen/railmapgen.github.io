import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
    appleChannel,
    appleRoot,
    buildRoot,
    capture,
    cli,
    configuration,
    iosTriple,
    readJson,
    repoRoot,
    run,
    shellQuote,
    tauriRoot,
    withResourceLock,
    writeJson,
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

export const resolveAppleChannel = (channel, environment = {}, tools = {}) =>
    appleChannel(channel ?? environment.RMT_APPLE_CHANNEL ?? tools.channel);

export function iosEnvironment(environment, { sdk, macSdk, tools, version, channel }) {
    const useNativeSwiftPm = tools.xcodeMajor >= 27;
    const env = {
        ...environment,
        PATH: [
            ...(useNativeSwiftPm ? [path.join(buildRoot, 'bin')] : []),
            path.dirname(tools.cargo),
            path.dirname(tools.node),
            environment.PATH,
        ]
            .filter(Boolean)
            .join(path.delimiter),
        SDKROOT: sdk,
        CC_SHELL_ESCAPED_FLAGS: '1',
        CARGO_TARGET_DIR: cargoTargetDir,
        IPHONEOS_DEPLOYMENT_TARGET: '16.0',
        TAURI_IOS_PROJECT_PATH: appleRoot,
        TAURI_IOS_APP_NAME: 'railmapgen',
        TAURI_CONFIG: JSON.stringify({ version, bundle: { resources: [] } }),
        RMT_APPLE_CHANNEL: resolveAppleChannel(channel, environment, tools),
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
        throw new Error('Offline resources are missing. Run npm run apple:generate.');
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

async function buildIos(tools, config, channel) {
    if (process.env.RMT_SKIP_RESOURCE_PREPARE !== '1') {
        await prepareResources({ buildHost: true, offline: true });
    }
    const platform = process.env.PLATFORM_NAME;
    const arches = [...new Set((process.env.ARCHS ?? '').trim().split(/\s+/).filter(Boolean))];
    if (!arches.length) throw new Error('Xcode did not provide ARCHS. Build using the generated iOS scheme.');
    const sdk = process.env.SDKROOT || capture('/usr/bin/xcrun', ['--sdk', platform, '--show-sdk-path']);
    const macSdk = capture('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path']);
    const version = readJson(path.join(repoRoot, 'package.json')).version;
    const baseEnv = iosEnvironment(process.env, { sdk, macSdk, tools, version, channel });
    for (const arch of arches) {
        const triple = iosTriple(platform, arch);
        const env = { ...baseEnv };
        const minimumFlag =
            platform === 'iphonesimulator' ? '-mios-simulator-version-min=16.0' : '-miphoneos-version-min=16.0';
        for (const flag of ['CFLAGS', 'CXXFLAGS']) {
            const key = `${flag}_${triple.replaceAll('-', '_')}`;
            env[key] = `${process.env[key] ?? ''} -isysroot ${shellQuote(sdk)} ${minimumFlag}`.trim();
        }
        run(tools.cargo, cargoArguments(platform, arch, config), { cwd: tauriRoot, env });
        const source = path.join(cargoTargetDir, triple, config.toLowerCase(), 'libapp_lib.a');
        const destination = path.join(appleRoot, 'Externals', platform, arch, process.env.CONFIGURATION);
        if (!existsSync(source)) throw new Error(`Cargo succeeded without creating ${source}.`);
        mkdirSync(destination, { recursive: true });
        cpSync(source, path.join(destination, 'libapp.a'));
    }
}

export function macosEnvironment(environment, tools, channel) {
    const env = {
        ...environment,
        PATH: [path.dirname(tools.cargo), path.dirname(tools.node), environment.PATH]
            .filter(Boolean)
            .join(path.delimiter),
        CARGO_TARGET_DIR: cargoTargetDir,
        RMT_APPLE_CHANNEL: resolveAppleChannel(channel, environment, tools),
    };
    delete env.TAURI_CONFIG;
    return env;
}

async function buildMacos(tools, config, channel) {
    if (process.env.RMT_SKIP_RESOURCE_PREPARE !== '1') {
        await prepareResources({ buildHost: true, offline: true });
    }
    const version = readJson(path.join(repoRoot, 'package.json')).version;
    const configPath = path.join(buildRoot, `macos-${config}.config.json`);
    const base = readJson(path.join(tauriRoot, 'tauri.conf.json'));
    const override = {
        version,
        build: { frontendDist: [] },
        bundle: { createUpdaterArtifacts: false, resources: { 'ui/': 'ui/' } },
        app: { windows: base.app.windows.map(window => ({ ...window, label: window.label ?? 'main', create: false })) },
    };
    if (config === 'Debug')
        override.bundle.macOS = { entitlements: path.join(repoRoot, 'scripts/apple/macos-debug.entitlements') };
    writeJson(configPath, override);
    const env = macosEnvironment(process.env, tools, channel);
    await withResourceLock(
        repoRoot,
        () => {
            run(
                tools.node,
                [
                    cli,
                    'build',
                    '--features',
                    'apple-bundle-assets',
                    '--target',
                    tools.hostTriple,
                    '--bundles',
                    'app',
                    '--config',
                    configPath,
                    ...(config === 'Debug' ? ['--debug'] : []),
                ],
                { cwd: tauriRoot, env }
            );
            const appBundle = path.join(
                cargoTargetDir,
                tools.hostTriple,
                config.toLowerCase(),
                'bundle/macos/Rail Map Toolkit.app/Contents/MacOS/railmapgen'
            );
            if (!existsSync(appBundle)) throw new Error(`Tauri did not create ${appBundle}.`);
        },
        { timeoutMs: consumerLockTimeoutMs }
    );
}

export async function build(operation, options = {}) {
    if (operation === 'ios-resources') {
        if (!process.env.TARGET_BUILD_DIR || !process.env.WRAPPER_NAME)
            throw new Error('Missing Xcode application resource destination.');
        await synchronizeResourcesWithLock(path.join(process.env.TARGET_BUILD_DIR, process.env.WRAPPER_NAME));
        return;
    }
    if (options.channel !== undefined || process.env.RMT_APPLE_CHANNEL !== undefined)
        resolveAppleChannel(options.channel, process.env);
    const toolsPath = path.join(buildRoot, 'toolchain.json');
    if (!existsSync(toolsPath)) throw new Error('Toolchain settings are missing. Run npm run apple:generate.');
    const tools = readJson(toolsPath);
    const channel = resolveAppleChannel(options.channel, process.env, tools);
    const config = configuration(process.env.CONFIGURATION);
    console.log(`Building Apple ${channel} (${config}).`);
    if (operation === 'ios') await buildIos(tools, config, channel);
    else if (operation === 'macos') await buildMacos(tools, config, channel);
    else throw new Error(`Unknown Apple build operation: ${operation}`);
}
