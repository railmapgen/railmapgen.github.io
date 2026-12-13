import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childApplications, prepareResources } from './resources.mjs';

test('prepareResources stages host and child apps without rewriting child HTML or CSS', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-resources-'));
    try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp, stdio: 'ignore' });
        writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '3.2.51' }));
        writeFileSync(path.join(tmp, 'info.json'), JSON.stringify({ component: 'rmt', version: '0.0.0' }));
        mkdirSync(path.join(tmp, 'dist/fonts'), { recursive: true });
        writeFileSync(path.join(tmp, 'dist/index.html'), '<!doctype html><html><head></head><body>host</body></html>');
        writeFileSync(
            path.join(tmp, 'dist/fonts/config.json'),
            JSON.stringify({ Vegur: { url: "url('/fonts/Vegur-Regular.woff2')" } })
        );
        writeFileSync(path.join(tmp, 'dist/fonts/Vegur-Regular.woff2'), 'woff2');
        mkdirSync(path.join(tmp, 'tauri/fonts'), { recursive: true });
        writeFileSync(path.join(tmp, 'tauri/fonts/Vegur-Regular.ttf'), 'ttf');

        const childHtml = '<!doctype html><html><head></head><body>rmp</body></html>';
        const childCss = 'body { padding-bottom: env(safe-area-inset-bottom, 20px); }';

        for (const component of childApplications) {
            const cache = path.join(tmp, 'tauri/.build/apple-cache/repos', component);
            mkdirSync(cache, { recursive: true });
            execFileSync('git', ['init'], { cwd: cache, stdio: 'ignore' });
            execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cache, stdio: 'ignore' });
            execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cache, stdio: 'ignore' });
            writeFileSync(path.join(cache, 'info.json'), JSON.stringify({ component, version: '1.2.3' }));
            writeFileSync(path.join(cache, 'index.html'), childHtml);
            writeFileSync(path.join(cache, 'styles.css'), childCss);
            if (component === 'rmp') {
                mkdirSync(path.join(cache, 'fonts'), { recursive: true });
                writeFileSync(path.join(cache, 'fonts/sample.ttf'), 'ttf');
            }
            execFileSync('git', ['add', '.'], { cwd: cache, stdio: 'ignore' });
            execFileSync('git', ['commit', '-m', 'init'], { cwd: cache, stdio: 'ignore' });
        }

        execFileSync('git', ['add', 'package.json', 'info.json'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: tmp, stdio: 'ignore' });

        const manifest = await prepareResources({ buildHost: false, offline: true, root: tmp });
        assert.equal(manifest.appVersion, '3.2.51');
        assert.equal(manifest.sources.length, childApplications.length);

        const hostInfo = JSON.parse(readFileSync(path.join(tmp, 'tauri/ui/info.json'), 'utf8'));
        assert.equal(hostInfo.instance, 'AppStore');
        assert.equal(hostInfo.version, '3.2.51');

        const rmpInfo = JSON.parse(readFileSync(path.join(tmp, 'tauri/ui/rmp/info.json'), 'utf8'));
        assert.equal(rmpInfo.instance, 'AppStore');

        assert.equal(readFileSync(path.join(tmp, 'tauri/ui/rmp/index.html'), 'utf8'), childHtml);
        assert.equal(readFileSync(path.join(tmp, 'tauri/ui/rmp/styles.css'), 'utf8'), childCss);
        assert.ok(!existsSync(path.join(tmp, 'tauri/ui/_rmt-native')));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
