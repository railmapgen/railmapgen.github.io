import { RmgEnv } from '@railmapgen/rmg-runtime';
import { describe, expect, it } from 'vitest';
import { getAvailableAsset } from './asset-enablements';

describe('asset-enablements', () => {
    it('exposes bundled apps and hides external distribution links in AppStore builds', () => {
        const apps = getAvailableAsset('app', RmgEnv.PRD, 'AppStore');
        expect(apps).toContain('rmp');
        expect(apps).toContain('rmg-templates');
        expect(apps).toContain('rmg-templates-upload');
        expect(apps).toContain('rmp-gallery');

        const links = getAvailableAsset('link', RmgEnv.PRD, 'AppStore');
        expect(links).toContain('privacy');
        expect(links).not.toContain('tauri');
        expect(links).not.toContain('blog');
        expect(links).not.toContain('community-review');

        expect(getAvailableAsset('devtool', RmgEnv.PRD, 'AppStore')).toEqual([]);
    });
});
