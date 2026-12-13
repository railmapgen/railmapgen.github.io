import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cargoArguments, iosEnvironment, synchronizeResources } from './build.mjs';
import { appleBuildNumber, appleChannel, configuration, iosTriple, withResourceLock } from './common.mjs';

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
});

test('cargoArguments builds locked staticlib for iOS targets', () => {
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
    assert.deepEqual(cargoArguments('iphonesimulator', 'arm64', 'Debug'), [
        'rustc',
        '--locked',
        '--lib',
        '--crate-type',
        'staticlib',
        '--target',
        'aarch64-apple-ios-sim',
        '--features',
        'custom-protocol',
    ]);
});

test('iosEnvironment sets iOS 16.0 deployment target and host macOS sysroot flags', () => {
    const env = iosEnvironment(
        { PATH: '/usr/bin' },
        {
            sdk: '/SDK/iPhoneOS.sdk',
            macSdk: '/SDK/MacOSX.sdk',
            cargoPath: '/cargo/bin/cargo',
            nodePath: '/node/bin/node',
            version: '3.2.51',
        }
    );
    assert.equal(env.IPHONEOS_DEPLOYMENT_TARGET, '16.0');
    assert.equal(env.SDKROOT, '/SDK/iPhoneOS.sdk');
    assert.match(env.CFLAGS_aarch64_apple_darwin, /-isysroot '\/SDK\/MacOSX\.sdk'/);
    assert.match(env.PATH, /^\/cargo\/bin:\/node\/bin:/);
});

test('synchronizeResources copies ui and merges tauri/fonts with rmp/fonts', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-sync-'));
    try {
        const app = path.join(tmp, 'Rail Map Toolkit.app');
        const ui = path.join(tmp, 'ui');
        const tauriFonts = path.join(tmp, 'tauri-fonts');
        mkdirSync(app, { recursive: true });
        mkdirSync(path.join(ui, 'rmp/fonts'), { recursive: true });
        mkdirSync(tauriFonts, { recursive: true });
        writeFileSync(path.join(ui, 'index.html'), '<html></html>');
        writeFileSync(path.join(ui, 'rmp/fonts/rmp.ttf'), 'rmp-font');
        writeFileSync(path.join(tauriFonts, 'Vegur-Regular.ttf'), 'host-font');

        synchronizeResources(app, ui, tauriFonts);

        assert.equal(readFileSync(path.join(app, 'assets/ui/index.html'), 'utf8'), '<html></html>');
        assert.equal(readFileSync(path.join(app, 'assets/fonts/rmp.ttf'), 'utf8'), 'rmp-font');
        assert.equal(readFileSync(path.join(app, 'assets/fonts/Vegur-Regular.ttf'), 'utf8'), 'host-font');
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test('withResourceLock acquires and releases lock cleanly', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-lock-'));
    try {
        const result = await withResourceLock(tmp, async () => {
            assert.ok(existsSync(path.join(tmp, 'tauri/.build/apple-resources.lock/pid')));
            return 'ok';
        });
        assert.equal(result, 'ok');
        assert.ok(!existsSync(path.join(tmp, 'tauri/.build/apple-resources.lock')));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
