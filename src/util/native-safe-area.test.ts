import rmgRuntime from '@railmapgen/rmg-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    getFrameSafeArea,
    getHeaderMenuRight,
    getSharedViewport,
    getVisibleSafeArea,
    installNativeSafeAreaBridge,
} from './native-safe-area';

describe('native-safe-area', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('keeps portrait iPhone and iPad top inset while keeping bottom edge-to-edge', () => {
        expect(
            getSharedViewport(
                'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
                { top: 0, left: 0, width: 393, height: 852 },
                { top: 59, right: 0, bottom: 34, left: 0 },
                'top',
                0,
                'phone'
            )
        ).toEqual({ top: 59, right: 0, bottom: 0, left: 0 });

        expect(
            getSharedViewport(
                'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)',
                { top: 0, left: 0, width: 1024, height: 768 },
                { top: 44, right: 0, bottom: 20, left: 0 },
                '',
                0,
                'pad'
            )
        ).toEqual({ top: 44, right: 0, bottom: 0, left: 0 });
    });

    it('reserves single notch side on landscape iPhone and falls back safely when symmetric', () => {
        expect(
            getSharedViewport(
                'iPhone',
                { top: 0, left: 0, width: 852, height: 393 },
                { top: 0, right: 59, bottom: 21, left: 59 },
                'right',
                270,
                'phone'
            )
        ).toEqual({ top: 0, right: 59, bottom: 0, left: 0 });

        expect(
            getSharedViewport(
                'iPhone',
                { top: 0, left: 0, width: 852, height: 393 },
                { top: 0, right: 59, bottom: 21, left: 59 }
            )
        ).toEqual({ top: 0, right: 0, bottom: 0, left: 59 });
    });

    it('keeps all physical edges open on iPhone Duo (phone-duo)', () => {
        expect(
            getSharedViewport(
                'iPhone',
                { top: 0, left: 0, width: 500, height: 900 },
                { top: 59, right: 20, bottom: 34, left: 20 },
                'top',
                0,
                'phone-duo'
            )
        ).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    });

    it('computes frame, keyboard-visible, and header menu intersections', () => {
        expect(
            getFrameSafeArea(
                { top: 20, left: 0, width: 393, height: 800 },
                { top: 0, left: 0, width: 393, height: 852 },
                { top: 59, right: 0, bottom: 0, left: 0 }
            )
        ).toEqual({ top: 39, right: 0, bottom: 0, left: 0 });

        expect(
            getVisibleSafeArea(
                { top: 0, left: 0, width: 393, height: 852 },
                { top: 0, left: 0, width: 393, height: 520 },
                { top: 59, right: 0, bottom: 0, left: 0 }
            )
        ).toEqual({ top: 59, right: 0, bottom: 332, left: 0 });

        expect(
            getHeaderMenuRight({ top: 0, left: 0, width: 40, height: 40 }, { top: 0, left: 0, width: 393, height: 40 })
        ).toBe(40);
    });

    it('installs bridge only in AppStore builds and updates child iframe headers directly', () => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('GitHub');
        const noop = installNativeSafeAreaBridge(document);
        expect(document.documentElement.classList.contains('rmt-native-edge-to-edge')).toBe(false);
        noop();

        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore');
        const menu = document.createElement('button');
        menu.setAttribute('data-rmt-menu-button', '');
        vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({
            top: 0,
            left: 0,
            width: 40,
            height: 40,
            right: 40,
            bottom: 40,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });
        document.body.append(menu);

        const iframe = document.createElement('iframe');
        document.body.append(iframe);
        const childDoc = iframe.contentDocument!;
        childDoc.documentElement.classList.add('rmt-native-edge-to-edge');
        const header = childDoc.createElement('div');
        header.className = 'rm-window__header';
        vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({
            top: 0,
            left: 0,
            width: 393,
            height: 40,
            right: 393,
            bottom: 40,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });
        childDoc.body.append(header);

        const cleanup = installNativeSafeAreaBridge(document);
        expect(document.documentElement.classList.contains('rmt-shared-viewport')).toBe(true);
        expect(header.hasAttribute('data-rmt-screen-header')).toBe(true);
        expect(header.style.getPropertyValue('--rmt-control-safe-left')).toBe('40px');
        cleanup();
        menu.remove();
        iframe.remove();
    });
});
