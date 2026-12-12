// Installed at document start in every Apple webview frame, before application code.
(() => {
    let host;
    try {
        host = window.top;
        if (!host.document) return;
        const { protocol, hostname } = host.location;
        const local =
            (protocol === 'tauri:' && hostname === 'localhost') ||
            ((protocol === 'http:' || protocol === 'https:') && hostname === 'tauri.localhost');
        if (!local) return;
        if (
            window !== host &&
            window.location.protocol !== 'about:' &&
            (window.location.protocol !== protocol || window.location.host !== host.location.host)
        )
            return;
    } catch {
        return;
    }
    if (window.__RMT_APPLE_EXPORT_INSTALLED__) return;
    Object.defineProperty(window, '__RMT_APPLE_EXPORT_INSTALLED__', { value: true });

    const chunkSize = 1024 * 1024;
    const maxFilenameBytes = 255;
    const encoder = new TextEncoder();
    const sameOrigin = url => url.protocol === host.location.protocol && url.host === host.location.host;
    const invoke = (...args) => {
        const core = host.__TAURI__?.core;
        if (!core?.invoke) return Promise.reject(new Error('Native file export is unavailable.'));
        return core.invoke(...args);
    };
    const extensionMap = Object.assign(Object.create(null), {
        'application/json': 'json',
        'application/zip': 'zip',
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/svg+xml': 'svg',
        'text/plain': 'txt',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
    });
    const extensionForType = type => extensionMap[(type || '').split(';')[0].trim().toLowerCase()];
    const truncateUtf8 = (value, maxBytes) => {
        if (encoder.encode(value).length <= maxBytes) return value;
        const dot = value.lastIndexOf('.');
        const rawExt = dot > 0 ? value.slice(dot) : '';
        const extBytes = encoder.encode(rawExt).length;
        const fallbackStem = 'export';
        const fallbackStemBytes = encoder.encode(fallbackStem).length;
        const keepExt = extBytes > 0 && extBytes + fallbackStemBytes <= maxBytes;
        const ext = keepExt ? rawExt : '';
        const budget = keepExt ? maxBytes - extBytes : maxBytes;
        const stem = keepExt ? value.slice(0, dot) : value;
        let out = '';
        let used = 0;
        for (const ch of stem) {
            const len = encoder.encode(ch).length;
            if (used + len > budget) break;
            out += ch;
            used += len;
        }
        return (out || fallbackStem) + ext;
    };
    const sanitizeFilename = (raw, fallbackType) => {
        const cleaned = String(raw || '')
            .replace(/[/\\:\u0000-\u001f\u007f-\u009f]+/g, '_')
            .trim();
        if (!cleaned || cleaned === '.' || cleaned === '..') {
            const ext = extensionForType(fallbackType);
            return ext ? `export.${ext}` : 'export';
        }
        return truncateUtf8(cleaned, maxFilenameBytes);
    };

    if (!host.__RMT_APPLE_EXPORT__) {
        const blobs = new Map();
        const reportFailure = async error => {
            const message = error?.message || String(error);
            try {
                await invoke('show_file_export_error', { message });
            } catch (dialogError) {
                host.console.error('File export failed:', error, dialogError);
            }
        };
        const transfer = async (source, requestedFilename, fallbackType) => {
            let exportId;
            try {
                const blob = await source;
                const filename = sanitizeFilename(requestedFilename, blob.type || fallbackType);
                exportId = await invoke('begin_file_export', { filename });
                for (let offset = 0; offset < blob.size; offset += chunkSize) {
                    const chunk = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
                    await invoke('append_file_export', chunk, { headers: { 'x-rmt-export-id': exportId } });
                }
                const finishId = exportId;
                exportId = undefined;
                await invoke('finish_file_export', { exportId: finishId });
            } catch (error) {
                if (exportId !== undefined) {
                    try {
                        await invoke('abort_file_export', { exportId });
                    } catch (abortError) {
                        host.console.error('Could not remove failed export:', abortError);
                    }
                }
                await reportFailure(error);
            }
        };
        let queue = Promise.resolve();
        const exportBlob = (source, filename, fallbackType = '') => {
            const pending = Promise.resolve(source);
            pending.catch(() => {});
            const next = queue.then(() => transfer(pending, filename, fallbackType));
            queue = next.catch(() => {});
            return next;
        };
        Object.defineProperty(host, '__RMT_APPLE_EXPORT__', { value: Object.freeze({ exportBlob, blobs }) });
    }

    const { blobs, exportBlob } = host.__RMT_APPLE_EXPORT__;
    const ownedBlobUrls = new Set();
    const createObjectURL = window.URL.createObjectURL;
    const revokeObjectURL = window.URL.revokeObjectURL;
    if (createObjectURL) {
        window.URL.createObjectURL = function (value) {
            const url = createObjectURL.call(this, value);
            if (typeof value?.slice === 'function' && typeof value.size === 'number') {
                blobs.set(url, value);
                ownedBlobUrls.add(url);
            }
            return url;
        };
    }
    if (revokeObjectURL) {
        window.URL.revokeObjectURL = function (url) {
            const key = String(url);
            blobs.delete(key);
            ownedBlobUrls.delete(key);
            return revokeObjectURL.call(this, url);
        };
    }
    window.addEventListener('pagehide', () => {
        for (const url of ownedBlobUrls) blobs.delete(url);
        ownedBlobUrls.clear();
    });

    const requestedNameFor = (anchor, url) => {
        if (anchor.download) return anchor.download;
        if (url.protocol !== 'blob:' && url.protocol !== 'data:') {
            try {
                const name = decodeURIComponent(url.pathname.split('/').pop());
                if (name) return name;
            } catch {
                // Ignore malformed percent-encoding.
            }
        }
        return '';
    };
    const anchorHref = anchor => (typeof anchor?.href === 'string' ? anchor.href : anchor?.href?.baseVal || '');

    const intercept = (event, anchor) => {
        if (event.defaultPrevented || event.button !== 0 || !anchor || !anchor.hasAttribute('download')) return;
        const href = anchorHref(anchor);
        if (!href) return;
        let url;
        try {
            url = new URL(href, document.baseURI);
        } catch {
            return;
        }
        const blob = blobs.get(url.href);
        if (!blob && url.protocol !== 'data:' && !sameOrigin(url)) {
            if (url.protocol !== 'blob:') return;
            try {
                if (!sameOrigin(new URL(url.pathname))) return;
            } catch {
                return;
            }
        }
        event.preventDefault();
        let source;
        try {
            source =
                blob ||
                window.fetch(url.href).then(response => {
                    if (!response.ok) throw new Error(`Could not read export file (${response.status}).`);
                    return response.blob();
                });
        } catch (error) {
            source = Promise.reject(error);
        }
        const fallbackType = blob?.type || (url.protocol === 'data:' ? url.href.slice(5).split(/[;,]/)[0] : '');
        void exportBlob(source, requestedNameFor(anchor, url), fallbackType);
    };

    document.addEventListener('click', event => {
        const anchor = event.composedPath().find(node => node?.localName === 'a');
        intercept(event, anchor);
    });
    const click = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function () {
        if (this.isConnected) return click.call(this);
        const listener = event => intercept(event, this);
        this.addEventListener('click', listener);
        try {
            return click.call(this);
        } finally {
            this.removeEventListener('click', listener);
        }
    };
})();
