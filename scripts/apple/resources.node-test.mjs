import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childApplications, injectNativeLayout, normalizeChildSafeArea, prepareResources } from './resources.mjs';

test('normalizeChildSafeArea rewrites plain and nested env() safe-area literals', () => {
    assert.equal(
        normalizeChildSafeArea('padding: env(safe-area-inset-top) env(safe-area-inset-bottom, 12px);'),
        'padding: var(--rmt-safe-area-top,0px) var(--rmt-safe-area-bottom,0px);'
    );
    assert.equal(
        normalizeChildSafeArea('padding-bottom: env(safe-area-inset-bottom, var(--pad, 8px));'),
        'padding-bottom: var(--rmt-safe-area-bottom,0px);'
    );
});

test('injectNativeLayout injects edge-to-edge CSS and viewport-fit=cover without edge-to-edge.js', () => {
    const html = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body></body></html>';
    const adapted = injectNativeLayout(html, 'rmp');
    assert.match(adapted, /class="rmt-native-edge-to-edge"/);
    assert.match(adapted, /data-rmt-component="rmp"/);
    assert.match(adapted, /viewport-fit=cover/);
    assert.match(adapted, /\/_rmt-native\/edge-to-edge\.css/);
    assert.ok(!adapted.includes('edge-to-edge.js'));
    assert.equal(injectNativeLayout(adapted, 'rmp'), adapted);
});

test('prepareResources stages host, nested host sub-apps, child apps, and validates fonts', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-res-'));
    try {
        const git = (args, cwd = tmp) =>
            execFileSync('git', args, {
                cwd,
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: 'Test',
                    GIT_AUTHOR_EMAIL: 'test@example.com',
                    GIT_COMMITTER_NAME: 'Test',
                    GIT_COMMITTER_EMAIL: 'test@example.com',
                },
                stdio: 'pipe',
            });
        git(['init']);
        writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '3.2.51' }));
        writeFileSync(path.join(tmp, 'info.json'), JSON.stringify({ component: 'railmapgen', version: '3.2.51' }));
        mkdirSync(path.join(tmp, 'tauri/fonts'), { recursive: true });
        writeFileSync(path.join(tmp, 'tauri/fonts/Vegur-Regular.ttf'), 'ttf');
        mkdirSync(path.join(tmp, 'dist/fonts'), { recursive: true });
        mkdirSync(path.join(tmp, 'dist/privacy'), { recursive: true });
        writeFileSync(path.join(tmp, 'dist/index.html'), '<html><head></head><body>host</body></html>');
        writeFileSync(path.join(tmp, 'dist/privacy/index.html'), '<html><head></head><body>privacy</body></html>');
        writeFileSync(path.join(tmp, 'dist/fonts/Vegur-Regular.woff2'), 'woff2');
        writeFileSync(
            path.join(tmp, 'dist/fonts/config.json'),
            JSON.stringify({ Vegur: { css: "url('/fonts/Vegur-Regular.woff2')" } })
        );
        git(['add', '.']);
        git(['commit', '-m', 'init']);

        for (const component of childApplications) {
            const cache = path.join(tmp, 'tauri/.build/apple-cache/repos', component);
            mkdirSync(cache, { recursive: true });
            git(['init'], cache);
            writeFileSync(path.join(cache, 'info.json'), JSON.stringify({ component, version: '1.0.0', instance: 'GitHub' }));
            writeFileSync(path.join(cache, 'index.html'), '<html><head></head><body>child</body></html>');
            writeFileSync(path.join(cache, 'style.css'), 'body{padding:env(safe-area-inset-top, 4px);}');
            if (component === 'rmp') {
                mkdirSync(path.join(cache, 'fonts'), { recursive: true });
                writeFileSync(path.join(cache, 'fonts/sample.ttf'), 'ttf');
            }
            git(['add', '.'], cache);
            git(['commit', '-m', 'seed'], cache);
        }

        const manifest = await prepareResources({ buildHost: false, offline: true, root: tmp });
        assert.equal(manifest.appVersion, '3.2.51');
        assert.equal(manifest.sources.length, childApplications.length);

        const hostHtml = readFileSync(path.join(tmp, 'tauri/ui/index.html'), 'utf8');
        assert.match(hostHtml, /data-rmt-component="host"/);
        const privacyHtml = readFileSync(path.join(tmp, 'tauri/ui/privacy/index.html'), 'utf8');
        assert.match(privacyHtml, /data-rmt-component="privacy"/);

        const rmpCss = readFileSync(path.join(tmp, 'tauri/ui/rmp/style.css'), 'utf8');
        assert.equal(rmpCss, 'body{padding:var(--rmt-safe-area-top,0px);}');
        const rmpInfo = JSON.parse(readFileSync(path.join(tmp, 'tauri/ui/rmp/info.json'), 'utf8'));
        assert.equal(rmpInfo.instance, 'AppStore');

        assert.ok(existsSync(path.join(tmp, 'tauri/ui/_rmt-native/edge-to-edge.css')));
        assert.ok(!existsSync(path.join(tmp, 'tauri/ui/_rmt-native/edge-to-edge.js')));
        assert.ok(!existsSync(path.join(tmp, 'tauri/ui/_rmt-native/ui-sources.json')));
        assert.ok(existsSync(path.join(tmp, 'tauri/.build/artifacts/ui-sources.json')));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
