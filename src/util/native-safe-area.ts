import rmgRuntime from '@railmapgen/rmg-runtime';

export interface SafeAreaInsets {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

interface ViewportRect {
    top: number;
    left: number;
    width: number;
    height: number;
}

const edges = ['top', 'right', 'bottom', 'left'] as const;
const nativeClass = 'rmt-native-edge-to-edge';
const sharedViewportClass = 'rmt-shared-viewport';

const intersects = (first: ViewportRect, second: ViewportRect) =>
    first.width > 0 &&
    first.height > 0 &&
    second.width > 0 &&
    second.height > 0 &&
    first.left < second.left + second.width &&
    first.left + first.width > second.left &&
    first.top < second.top + second.height &&
    first.top + first.height > second.top;

/** The floating host menu button can move beyond a child's old 40px menu slot. */
export const getHeaderMenuRight = (menu: ViewportRect | undefined, header: ViewportRect): number =>
    menu && intersects(menu, header) ? menu.left + menu.width : 0;

/** Every Apple page shares one content rectangle; Duo keeps every physical edge open. */
export const getSharedViewport = (
    userAgent: string,
    viewport: ViewportRect,
    insets: SafeAreaInsets,
    nativeNotchSide?: string,
    orientationAngle?: number,
    nativeDevice?: string,
    maxTouchPoints = 0
): SafeAreaInsets => {
    const none = { top: 0, right: 0, bottom: 0, left: 0 };
    if (nativeDevice === 'phone-duo') return none;
    const phone = nativeDevice === 'phone' || (!nativeDevice && /iPhone/.test(userAgent));
    const pad =
        nativeDevice === 'pad' ||
        (!nativeDevice && (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)));
    if (!phone && !pad) return none;
    const nativeLandscape = nativeNotchSide === 'left' || nativeNotchSide === 'right';
    if (pad || nativeNotchSide === 'top' || (!nativeLandscape && viewport.width <= viewport.height)) {
        return { ...none, top: Math.max(0, Math.min(insets.top, viewport.height)) };
    }
    let side = nativeLandscape ? nativeNotchSide : undefined;
    if (!side && insets.left !== insets.right) side = insets.left > insets.right ? 'left' : 'right';
    if (!side && orientationAngle !== undefined) {
        const angle = ((orientationAngle % 360) + 360) % 360;
        if (angle === 90) side = 'left';
        else if (angle === 270) side = 'right';
    }
    if (!side && insets.left > 0) side = 'left';
    return {
        ...none,
        left: side === 'left' ? Math.max(0, Math.min(insets.left, viewport.width)) : 0,
        right: side === 'right' ? Math.max(0, Math.min(insets.right, viewport.width)) : 0,
    };
};

/** Only the part of a frame intersecting a system obstruction needs an inset. */
export const getFrameSafeArea = (
    frame: ViewportRect,
    viewport: ViewportRect,
    insets: SafeAreaInsets
): SafeAreaInsets => {
    const clamp = (value: number, size: number) => Math.min(Math.max(value, 0), Math.max(size, 0));
    return {
        top: clamp(viewport.top + insets.top - frame.top, frame.height),
        right: clamp(frame.left + frame.width - (viewport.left + viewport.width - insets.right), frame.width),
        bottom: clamp(frame.top + frame.height - (viewport.top + viewport.height - insets.bottom), frame.height),
        left: clamp(viewport.left + insets.left - frame.left, frame.width),
    };
};

/** Intersect physical cutouts with the viewport still visible above the keyboard. */
export const getVisibleSafeArea = (
    viewport: ViewportRect,
    visibleViewport: ViewportRect,
    insets: SafeAreaInsets
): SafeAreaInsets => ({
    top: Math.min(viewport.height, Math.max(insets.top, visibleViewport.top - viewport.top, 0)),
    right: Math.min(
        viewport.width,
        Math.max(insets.right, viewport.left + viewport.width - visibleViewport.left - visibleViewport.width, 0)
    ),
    bottom: Math.min(
        viewport.height,
        Math.max(insets.bottom, viewport.top + viewport.height - visibleViewport.top - visibleViewport.height, 0)
    ),
    left: Math.min(viewport.width, Math.max(insets.left, visibleViewport.left - viewport.left, 0)),
});

const setProperty = (element: HTMLElement, property: string, value: string) => {
    if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
};

const markAttribute = (element: HTMLElement, name: string, enabled: boolean) => {
    if (enabled && !element.hasAttribute(name)) element.setAttribute(name, '');
    else if (!enabled && element.hasAttribute(name)) element.removeAttribute(name);
};

/**
 * The host owns safe-area propagation and child iframe header offsets.
 */
export const installNativeSafeAreaBridge = (rootDocument: Document = document): (() => void) => {
    const rootWindow = rootDocument.defaultView;
    if (!rootWindow || rmgRuntime.getInstance() !== 'AppStore') return () => {};

    const hadNativeClass = rootDocument.documentElement.classList.contains(nativeClass);
    const hadSharedViewportClass = rootDocument.documentElement.classList.contains(sharedViewportClass);
    rootDocument.documentElement.classList.add(nativeClass);

    const trackedProperties = [
        ...edges.map(edge => `--rmt-safe-area-${edge}`),
        ...edges.map(edge => `--rmt-host-viewport-${edge}`),
        '--rmt-host-menu-right',
    ];
    const originalProperties = trackedProperties.map(property => ({
        property,
        value: rootDocument.documentElement.style.getPropertyValue(property),
        priority: rootDocument.documentElement.style.getPropertyPriority(property),
    }));

    const probe = rootDocument.createElement('span');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
        'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;' +
        edges
            .map(edge => `padding-${edge}:var(--rmt-physical-safe-area-${edge}, env(safe-area-inset-${edge}, 0px))`)
            .join(';');
    rootDocument.body.append(probe);

    let disposed = false;
    let animationFrame: number | undefined;
    const documents = new Map<Document, () => void>();
    const frames = new Map<HTMLIFrameElement, () => void>();
    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => schedule());

    const schedule = () => {
        if (disposed || animationFrame !== undefined) return;
        animationFrame = rootWindow.requestAnimationFrame(() => {
            animationFrame = undefined;
            update();
        });
    };

    const layoutSelector = 'iframe, [data-rmt-menu-button], .rm-window__header, .rmg-window__header';
    const isRelevantNode = (node: Node) =>
        node instanceof Element && (node.matches(layoutSelector) || Boolean(node.querySelector(layoutSelector)));

    const observeDocument = (owner: Document) => {
        if (documents.has(owner)) return;
        const observer = new MutationObserver(records => {
            for (const record of records) {
                if (record.type === 'attributes') {
                    if (record.target === owner.documentElement) {
                        schedule();
                        return;
                    }
                } else if (record.type === 'childList') {
                    for (const node of [...record.addedNodes, ...record.removedNodes]) {
                        if (isRelevantNode(node)) {
                            schedule();
                            return;
                        }
                    }
                }
            }
        });
        observer.observe(owner.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-rmt-notch-side', 'data-rmt-device'],
        });
        owner.defaultView?.addEventListener('resize', schedule);
        documents.set(owner, () => {
            observer.disconnect();
            owner.defaultView?.removeEventListener('resize', schedule);
        });
    };

    const update = () => {
        if (disposed) return;
        const styles = rootWindow.getComputedStyle(probe);
        const physicalInsets = Object.fromEntries(
            edges.map(edge => [edge, Number.parseFloat(styles.getPropertyValue(`padding-${edge}`)) || 0])
        ) as unknown as SafeAreaInsets;
        const visualViewport = rootWindow.visualViewport;
        const viewport = {
            top: 0,
            left: 0,
            width: rootWindow.innerWidth,
            height: rootWindow.innerHeight,
        };
        const visibleViewport = visualViewport
            ? {
                  top: visualViewport.offsetTop,
                  left: visualViewport.offsetLeft,
                  width: visualViewport.width,
                  height: visualViewport.height,
              }
            : viewport;
        const viewportInsets = getSharedViewport(
            rootWindow.navigator.userAgent,
            viewport,
            physicalInsets,
            rootDocument.documentElement.dataset.rmtNotchSide,
            rootWindow.screen.orientation?.angle,
            rootDocument.documentElement.dataset.rmtDevice,
            rootWindow.navigator.maxTouchPoints
        );
        const insets = getVisibleSafeArea(viewport, visibleViewport, viewportInsets);
        rootDocument.documentElement.classList.add(sharedViewportClass);
        for (const edge of edges) {
            setProperty(rootDocument.documentElement, `--rmt-host-viewport-${edge}`, `${insets[edge]}px`);
            setProperty(rootDocument.documentElement, `--rmt-safe-area-${edge}`, '0px');
        }

        const activeDocuments = new Set<Document>();
        const activeFrames = new Set<HTMLIFrameElement>();
        const menuButton = rootDocument.querySelector<HTMLElement>('[data-rmt-menu-button]');
        const menuBounds = menuButton?.getBoundingClientRect();

        const visit = (owner: Document, origin: { top: number; left: number }, isChild: boolean) => {
            activeDocuments.add(owner);
            observeDocument(owner);
            let menuRight = 0;
            for (const header of owner.querySelectorAll<HTMLElement>('.rm-window__header, .rmg-window__header')) {
                const windowRoot = header.closest('.rm-window, .rmg-window');
                const nested = Boolean(windowRoot?.parentElement?.closest('.rm-window, .rmg-window'));
                const clip = Boolean(
                    header.matches('.rm-window__app-clip-header, .rmg-window__app-clip-header') ||
                    header.closest('.rm-window--is-app-clip, .rmg-window--is-app-clip')
                );
                const screenHeader = !nested && !clip;
                const bounds = header.getBoundingClientRect();
                const rect = {
                    top: origin.top + bounds.top,
                    left: origin.left + bounds.left,
                    width: bounds.width,
                    height: bounds.height,
                };
                if (screenHeader) {
                    const right = getHeaderMenuRight(menuBounds, rect);
                    if (right) menuRight = Math.max(menuRight, right - origin.left);
                }
                if (isChild) {
                    const localLeft = screenHeader ? Math.max(0, Math.min(bounds.width, menuRight - bounds.left)) : 0;
                    setProperty(header, '--rmt-control-safe-left', `${localLeft}px`);
                    markAttribute(header, 'data-rmt-screen-header', screenHeader);
                }
            }
            setProperty(owner.documentElement, '--rmt-host-menu-right', `${menuRight}px`);

            for (const frame of owner.querySelectorAll('iframe')) {
                activeFrames.add(frame);
                if (!frames.has(frame)) {
                    frame.addEventListener('load', schedule);
                    resizeObserver?.observe(frame);
                    frames.set(frame, () => {
                        frame.removeEventListener('load', schedule);
                        resizeObserver?.unobserve(frame);
                    });
                }
                try {
                    const child = frame.contentDocument;
                    if (!child?.documentElement.classList.contains(nativeClass)) continue;
                    const bounds = frame.getBoundingClientRect();
                    const rect = {
                        top: origin.top + bounds.top + frame.clientTop,
                        left: origin.left + bounds.left + frame.clientLeft,
                        width: frame.clientWidth,
                        height: frame.clientHeight,
                    };
                    const childInsets = getFrameSafeArea(rect, viewport, insets);
                    for (const edge of edges) {
                        setProperty(child.documentElement, `--rmt-safe-area-${edge}`, `${childInsets[edge]}px`);
                    }
                    visit(child, rect, true);
                } catch {
                    // Cross-origin frames are never modified.
                }
            }
        };

        visit(rootDocument, { top: 0, left: 0 }, false);
        for (const [frame, release] of frames) {
            if (!activeFrames.has(frame)) {
                release();
                frames.delete(frame);
            }
        }
        for (const [owner, release] of documents) {
            if (!activeDocuments.has(owner)) {
                release();
                documents.delete(owner);
            }
        }
    };

    rootWindow.addEventListener('orientationchange', schedule);
    rootWindow.visualViewport?.addEventListener('resize', schedule);
    rootWindow.visualViewport?.addEventListener('scroll', schedule);
    update();

    return () => {
        disposed = true;
        if (animationFrame !== undefined) rootWindow.cancelAnimationFrame(animationFrame);
        for (const release of frames.values()) release();
        for (const release of documents.values()) release();
        resizeObserver?.disconnect();
        rootWindow.removeEventListener('orientationchange', schedule);
        rootWindow.visualViewport?.removeEventListener('resize', schedule);
        rootWindow.visualViewport?.removeEventListener('scroll', schedule);
        for (const { property, value, priority } of originalProperties) {
            if (value) rootDocument.documentElement.style.setProperty(property, value, priority);
            else rootDocument.documentElement.style.removeProperty(property);
        }
        rootDocument.documentElement.classList.toggle(sharedViewportClass, hadSharedViewportClass);
        rootDocument.documentElement.classList.toggle(nativeClass, hadNativeClass);
        probe.remove();
    };
};
