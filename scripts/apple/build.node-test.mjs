import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cargoArguments, iosEnvironment, synchronizeResources } from './build.mjs';
import { appleBuildNumber, appleChannel, configuration, hostTriple, iosTriple, tauriRoot, withResourceLock } from './common.mjs';
import { iosSpec, macScheme, nodeLauncher, scaffoldIos, swiftShim } from './project.mjs';

test('common validators accept valid inputs and reject invalid ones', () => {
    assert.equal(configuration('debug'), 'Debug');
    assert.equal(configuration('RELEASE'), 'Release');
    assert.throws(() => configuration('profile'));

    assert.equal(appleChannel(), 'stable');
    assert.equal(appleChannel('TestFlight'), 'testflight');
    assert.throws(() => appleChannel('beta'));

    assert.equal(appleBuildNumber(), '1');
    assert.equal(appleBuildNumber('84.1.0'), '84.1.0');
    assert.throws(() => appleBuildNumber('0'));
    assert.throws(() => appleBuildNumber('01'));
    assert.throws(() => appleBuildNumber('1.2.3.4'));

    assert.equal(iosTriple('iphoneos', 'arm64'), 'aarch64-apple-ios');
    assert.equal(iosTriple('iphonesimulator', 'arm64'), 'aarch64-apple-ios-sim');
    assert.equal(iosTriple('iphonesimulator', 'x86_64'), 'x86_64-apple-ios');
    assert.throws(() => iosTriple('iphoneos', 'x86_64'));

    assert.equal(hostTriple('arm64'), 'aarch64-apple-darwin');
    assert.equal(hostTriple('x64'), 'x86_64-apple-darwin');
});

test('iosSpec targets iOS 16.0 with RMTSceneDelegate and CoreText', () => {
    const spec = iosSpec({ version: '3.2.51', team: 'TEAM123456', buildNumber: '42.1' });
    assert.equal(spec.options.deploymentTarget.iOS, '16.0');
    const target = spec.targets.railmapgen_iOS;
    assert.equal(target.settings.base.CURRENT_PROJECT_VERSION, '42.1');
    assert.equal(target.settings.base.DEVELOPMENT_TEAM, 'TEAM123456');
    assert.equal(
        target.info.properties.UIApplicationSceneManifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0]
            .UISceneDelegateClassName,
        'RMTSceneDelegate'
    );
    assert.ok(target.dependencies.some(dep => dep.sdk === 'CoreText.framework'));
    assert.ok(target.dependencies.some(dep => dep.sdk === 'SafariServices.framework'));
});

test('iosEnvironment sets iOS 16.0 deployment target and isolates macOS host SDK', () => {
    const env = iosEnvironment(
        { PATH: '/usr/bin' },
        {
            sdk: '/SDK/iPhoneOS.sdk',
            macSdk: '/SDK/MacOSX.sdk',
            tools: { cargo: '/cargo/bin/cargo', node: '/node/bin/node', xcodeMajor: 26 },
            version: '3.2.51',
            channel: 'stable',
        }
    );
    assert.equal(env.IPHONEOS_DEPLOYMENT_TARGET, '16.0');
    assert.equal(env.SDKROOT, '/SDK/iPhoneOS.sdk');
    assert.match(env.CFLAGS_aarch64_apple_darwin, /-isysroot '\/SDK\/MacOSX\.sdk'/);
    assert.ok(!env.PATH.includes('.build/xcode/bin'));
    assert.deepEqual(cargoArguments('iphoneos', 'arm64', 'Release'), [
        'rustc',
        '--locked',
        '--lib',
        '--crate-type',
        'staticlib',
        '--target',
        'aarch64-apple-ios',
        '--features',
        'custom-protocol',
        '--release',
    ]);
});

test('swiftShim injects --build-system native for iOS swift build', () => {
    const script = swiftShim('/usr/bin/swift');
    assert.match(script, /--build-system native/);
    assert.match(nodeLauncher('/opt/node/bin/node'), /exec '\/opt\/node\/bin\/node'/);
    assert.match(macScheme('Debug', '/path/Rail Map Toolkit.app/Contents/MacOS/railmapgen'), /FilePath="\/path\/Rail Map Toolkit\.app\/Contents\/MacOS\/railmapgen"/);
});

test('scaffoldIos copies native sources, privacy manifest, and AppIcon set', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-scaffold-'));
    try {
        scaffoldIos(tmp);
        assert.ok(existsSync(path.join(tmp, 'Sources/railmapgen/SceneDelegate.mm')));
        assert.ok(existsSync(path.join(tmp, 'Sources/railmapgen/WebViewRecovery.h')));
        assert.ok(existsSync(path.join(tmp, 'Sources/railmapgen/WebViewRecovery.mm')));
        assert.ok(existsSync(path.join(tmp, 'Sources/railmapgen/main.mm')));
        assert.ok(existsSync(path.join(tmp, 'railmapgen_iOS/PrivacyInfo.xcprivacy')));
        assert.ok(existsSync(path.join(tmp, 'Assets.xcassets/AppIcon.appiconset/Contents.json')));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test('synchronizeResources copies tauri/fonts and ui/rmp/fonts into assets/fonts', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-sync-'));
    try {
        const appPath = path.join(tmp, 'Rail Map Toolkit.app');
        const uiDir = path.join(tmp, 'ui');
        const tauriFonts = path.join(tmp, 'tauri-fonts');
        mkdirSync(appPath, { recursive: true });
        mkdirSync(path.join(uiDir, 'rmp/fonts'), { recursive: true });
        mkdirSync(tauriFonts, { recursive: true });
        writeFileSync(path.join(uiDir, 'index.html'), '<html></html>');
        writeFileSync(path.join(uiDir, 'rmp/fonts/rmp.ttf'), 'rmp-font');
        writeFileSync(path.join(tauriFonts, 'Vegur-Regular.ttf'), 'vegur-font');

        synchronizeResources(appPath, uiDir, tauriFonts);
        assert.equal(readFileSync(path.join(appPath, 'assets/ui/index.html'), 'utf8'), '<html></html>');
        assert.equal(readFileSync(path.join(appPath, 'assets/fonts/Vegur-Regular.ttf'), 'utf8'), 'vegur-font');
        assert.equal(readFileSync(path.join(appPath, 'assets/fonts/rmp.ttf'), 'utf8'), 'rmp-font');
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test('AppIcon PNG assets have expected opaque dimensions', () => {
    const iconDir = path.join(tauriRoot, 'icons/Assets.xcassets/AppIcon.appiconset');
    const contents = JSON.parse(readFileSync(path.join(iconDir, 'Contents.json'), 'utf8'));
    for (const image of contents.images) {
        const bytes = readFileSync(path.join(iconDir, image.filename));
        assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        const width = bytes.readUInt32BE(16);
        const height = bytes.readUInt32BE(20);
        const colorType = bytes[25];
        const expected = Number(image.size.split('x')[0]) * Number(image.scale.replace('x', ''));
        assert.equal(width, expected, `${image.filename} width`);
        assert.equal(height, expected, `${image.filename} height`);
        assert.equal(colorType, 2, `${image.filename} must be opaque RGB (no alpha)`);
    }
});

test('withResourceLock serializes access and reclaims dead-PID lock', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-lock-'));
    try {
        const lockDir = path.join(tmp, 'tauri/.build/apple-resources.lock');
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(path.join(lockDir, 'pid'), '999999999\n');
        const result = await withResourceLock(tmp, () => 'acquired', { timeoutMs: 2000, pollMs: 10 });
        assert.equal(result, 'acquired');
        assert.equal(existsSync(lockDir), false);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
