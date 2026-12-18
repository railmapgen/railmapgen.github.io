import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const tauriRoot = fileURLToPath(new URL('../../tauri', import.meta.url));
const browserScript = readFileSync(path.join(tauriRoot, 'src/apple-browser.js'), 'utf8');

function createHarness(url = 'https://tauri.localhost/') {
    const calls = [];
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url,
        runScripts: 'outside-only',
    });
    const { window } = dom;
    window.__TAURI__ = {
        core: {
            invoke: async (cmd, payload, options) => {
                calls.push({ cmd, payload, options });
                return undefined;
            },
        },
    };
    window.eval(browserScript);
    return { dom, window, calls };
}

test('apple-browser routes external links and window.open to open_url without interfering with downloads', async () => {
    const { window, calls } = createHarness();
    const ext = window.document.createElement('a');
    ext.href = 'https://example.com/docs';
    window.document.body.append(ext);
    ext.click();
    assert.equal(window.open('https://example.org/help', '_blank'), null);

    const download = window.document.createElement('a');
    download.href = 'https://example.com/map.png';
    download.download = 'map.png';
    window.document.body.append(download);
    download.click();

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(
        calls.map(c => ({ cmd: c.cmd, url: c.payload?.url })),
        [
            { cmd: 'open_url', url: 'https://example.com/docs' },
            { cmd: 'open_url', url: 'https://example.org/help' },
        ]
    );
});
