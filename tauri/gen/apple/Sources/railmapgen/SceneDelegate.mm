#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import "WebViewRecovery.h"

@class RMTSceneDelegate;

@interface RMTWindowObserver : UIView
@end

// Tao 0.34 creates the application's UIWindow and owns its view controller.
// Connect that exact window to UIKit's scene lifecycle; never create a second
// window or WebView. Required for applications linked with modern iOS SDKs.
@interface RMTSceneDelegate : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@property(nonatomic, weak) UIWindowScene *scene;
@property(nonatomic, strong) NSHashTable<WKWebView *> *observedWebViews;
+ (void)registerWindow:(UIWindow *)window;
+ (void)registerWebView:(WKWebView *)webView;
- (void)attachWindow;
@end

static UIWindow *rmtMainWindow;
static __weak RMTSceneDelegate *rmtConnectedDelegate;
static NSMapTable<WKWebView *, RMTWindowObserver *> *rmtWindowObservers;

@implementation RMTWindowObserver
- (void)didMoveToWindow {
    [super didMoveToWindow];
    UIWindow *window = self.window;
    if (!window) return;
    // Tauri can configure a WKWebView before UIKit attaches it. Observe the
    // actual attachment, then leave UIKit's move callback before associating
    // the Tao controller with its scene.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.window == window) [RMTSceneDelegate registerWindow:window];
    });
}
@end

@implementation RMTSceneDelegate
- (void)layoutWebViewsIn:(UIView *)view {
    if ([view isKindOfClass:[WKWebView class]]) {
        view.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        if (!CGRectEqualToRect(view.frame, view.superview.bounds)) view.frame = view.superview.bounds;
        WKWebView *webView = (WKWebView *)view;
        [RMTSceneDelegate registerWebView:webView];
        RMTWebViewRecovery *recovery = [RMTWebViewRecovery registerWebView:webView];
        __weak RMTSceneDelegate *owner = self;
        recovery.didRecover = ^{
            [owner attachWindow];
        };
        if (!self.observedWebViews) self.observedWebViews = [NSHashTable weakObjectsHashTable];
        if (![self.observedWebViews containsObject:webView]) [self.observedWebViews addObject:webView];
        [recovery setActive:self.scene.activationState == UISceneActivationStateForegroundActive];
        return;
    }
    for (UIView *child in [view.subviews copy]) [self layoutWebViewsIn:child];
}

+ (void)registerWebView:(WKWebView *)webView {
    NSAssert([NSThread isMainThread], @"The Tauri WebView must be registered on the main thread");
    [RMTWebViewRecovery registerWebView:webView];
    if (!rmtWindowObservers) rmtWindowObservers = [NSMapTable weakToWeakObjectsMapTable];
    RMTWindowObserver *observer = [rmtWindowObservers objectForKey:webView];
    if (!observer) {
        observer = [[RMTWindowObserver alloc] initWithFrame:CGRectZero];
        observer.userInteractionEnabled = NO;
        observer.accessibilityElementsHidden = YES;
        observer.hidden = YES;
        [rmtWindowObservers setObject:observer forKey:webView];
        [webView addSubview:observer];
    }
    UIWindow *window = webView.window;
    if (window) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (webView.window == window) [self registerWindow:window];
        });
    }
}

+ (void)registerWindow:(UIWindow *)window {
    NSAssert([NSThread isMainThread], @"The Tauri window must be registered on the main thread");
    if (!window) return;
    id delegate = window.windowScene.delegate;
    if ([delegate isKindOfClass:self]) {
        rmtConnectedDelegate = delegate;
        rmtConnectedDelegate.scene = window.windowScene;
    }
    BOOL needsAttachment = rmtMainWindow != window || rmtConnectedDelegate.window != window ||
        (rmtConnectedDelegate.scene && window.windowScene != rmtConnectedDelegate.scene);
    rmtMainWindow = window;
    if (needsAttachment) [rmtConnectedDelegate attachWindow];
}

- (void)attachWindow {
    if (!self.scene || !rmtMainWindow) return;
    BOOL firstAttachment = self.window != rmtMainWindow || rmtMainWindow.windowScene != self.scene;
    self.window = rmtMainWindow;
    if (self.window.windowScene != self.scene) {
        UIViewController *controller = self.window.rootViewController;
        self.window.rootViewController = nil;
        self.window.windowScene = self.scene;
        CGRect sceneBounds;
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
        if (@available(iOS 26.0, *)) {
            sceneBounds = self.scene.effectiveGeometry.coordinateSpace.bounds;
        } else
#endif
        {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            sceneBounds = self.scene.coordinateSpace.bounds;
#pragma clang diagnostic pop
        }
        self.window.frame = sceneBounds;
        self.window.rootViewController = controller;
    }
    UIView *root = self.window.rootViewController.view;
    root.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    if (!CGRectEqualToRect(root.frame, self.window.bounds)) root.frame = self.window.bounds;
    [self layoutWebViewsIn:root];
    if (firstAttachment) [self.window makeKeyAndVisible];
    [root setNeedsLayout];
    [root layoutIfNeeded];
}

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    if (![scene isKindOfClass:[UIWindowScene class]]) return;
    self.scene = (UIWindowScene *)scene;
    rmtConnectedDelegate = self;
    [self attachWindow];
}

- (void)sceneDidBecomeActive:(UIScene *)scene {
    [self attachWindow];
    UIApplication *app = UIApplication.sharedApplication;
    if ([app.delegate respondsToSelector:@selector(applicationDidBecomeActive:)])
        [app.delegate applicationDidBecomeActive:app];
}

- (void)sceneWillResignActive:(UIScene *)scene {
    for (WKWebView *webView in self.observedWebViews)
        [[RMTWebViewRecovery registerWebView:webView] setActive:NO];
    UIApplication *app = UIApplication.sharedApplication;
    if ([app.delegate respondsToSelector:@selector(applicationWillResignActive:)])
        [app.delegate applicationWillResignActive:app];
}

- (void)sceneWillEnterForeground:(UIScene *)scene {
    UIApplication *app = UIApplication.sharedApplication;
    if ([app.delegate respondsToSelector:@selector(applicationWillEnterForeground:)])
        [app.delegate applicationWillEnterForeground:app];
}

- (void)sceneDidEnterBackground:(UIScene *)scene {
    UIApplication *app = UIApplication.sharedApplication;
    if ([app.delegate respondsToSelector:@selector(applicationDidEnterBackground:)])
        [app.delegate applicationDidEnterBackground:app];
}

- (void)windowScene:(UIWindowScene *)scene didUpdateCoordinateSpace:(id<UICoordinateSpace>)previousCoordinateSpace interfaceOrientation:(UIInterfaceOrientation)previousInterfaceOrientation traitCollection:(UITraitCollection *)previousTraitCollection {
    [self attachWindow];
}

#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
- (void)windowScene:(UIWindowScene *)scene didUpdateEffectiveGeometry:(UIWindowSceneGeometry *)previousEffectiveGeometry API_AVAILABLE(ios(26.0)) {
    [self attachWindow];
}
#endif

- (void)sceneDidDisconnect:(UIScene *)scene {
    BOOL ownsSharedWindow = self.window && self.window.windowScene == self.scene;
    if (ownsSharedWindow) {
        for (WKWebView *webView in self.observedWebViews) {
            [[RMTWebViewRecovery registerWebView:webView] detach];
            RMTWindowObserver *observer = [rmtWindowObservers objectForKey:webView];
            [observer removeFromSuperview];
            [rmtWindowObservers removeObjectForKey:webView];
        }
        self.window.hidden = YES;
        self.window.windowScene = nil;
    }
    self.observedWebViews = nil;
    self.window = nil;
    if (rmtConnectedDelegate == self) rmtConnectedDelegate = nil;
    self.scene = nil;
}
@end
