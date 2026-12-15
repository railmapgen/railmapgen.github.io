import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const tauriRoot = fileURLToPath(new URL('../../tauri', import.meta.url));

const exportScript = readFileSync(path.join(tauriRoot, 'src/apple-export.js'), 'utf8');
const browserScript = readFileSync(path.join(tauriRoot, 'src/apple-browser.js'), 'utf8');

function createHarness(url = 'https://tauri.localhost/') {
    const calls = [];
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url,
        runScripts: 'outside-only',
    });
    const { window } = dom;
    let nextId = 0;
    window.__TAURI__ = {
        core: {
            invoke: async (cmd, payload, options) => {
                calls.push({ cmd, payload, options });
                if (cmd === 'begin_file_export') return `exp-${++nextId}`;
                return undefined;
            },
        },
    };
    window.URL.createObjectURL = () => `blob:https://tauri.localhost/id-${++nextId}`;
    window.URL.revokeObjectURL = () => {};
    window.eval(exportScript);
    window.eval(browserScript);
    return { dom, window, calls };
}

test('apple-export intercepts download anchors and streams binary chunks', async () => {
    const { window, calls } = createHarness();
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
    const url = window.URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = 'my:map\u0085.png';
    link.click();
    window.URL.revokeObjectURL(url);

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(
        calls.map(c => c.cmd),
        ['begin_file_export', 'append_file_export', 'finish_file_export']
    );
    assert.equal(calls[0].payload.filename, 'my_map_.png');
    assert.equal(calls[1].options.headers['x-rmt-export-id'], 'exp-2');
    assert.deepEqual(Array.from(calls[1].payload), [1, 2, 3, 4]);
});

test('apple-export respects preventDefault from application click handlers', async () => {
    const { window, calls } = createHarness();
    const link = window.document.createElement('a');
    link.href = 'data:text/plain,hello';
    link.download = 'hello.txt';
    link.addEventListener('click', event => event.preventDefault());
    window.document.body.append(link);
    link.click();

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.length, 0);
});

test('apple-browser routes external links and window.open to open_url without interfering with downloads', async () => {
    const { window, calls } = createHarness();
    const ext = window.document.createElement('a');
    ext.href = 'https://example.com/docs';
    window.document.body.append(ext);
    ext.click();
    assert.equal(window.open('https://example.org/help', '_blank'), null);

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(
        calls.map(c => ({ cmd: c.cmd, url: c.payload?.url })),
        [
            { cmd: 'open_url', url: 'https://example.com/docs' },
            { cmd: 'open_url', url: 'https://example.org/help' },
        ]
    );
});
