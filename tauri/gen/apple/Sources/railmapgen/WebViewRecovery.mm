#import "WebViewRecovery.h"
#import <objc/runtime.h>
#import <time.h>

static char rmtRecoveryKey;
static const NSTimeInterval RMTRecoveryCooldown = 10;

static NSTimeInterval RMTMonotonicTime(void) {
    return (NSTimeInterval)clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / (NSTimeInterval)NSEC_PER_SEC;
}

static BOOL RMTIsBundledURL(NSURL *url) {
    if (!url || url.port || url.user || url.password) return NO;
    return [url.scheme.lowercaseString isEqualToString:@"tauri"] &&
        [url.host.lowercaseString isEqualToString:@"localhost"];
}

@interface RMTWebViewRecovery ()
@property(nonatomic, weak) WKWebView *webView;
@property(nonatomic, weak) id<WKNavigationDelegate> originalDelegate;
@property(nonatomic) BOOL active;
@property(nonatomic) BOOL needsRecovery;
@property(nonatomic) BOOL recovering;
@property(nonatomic) BOOL hasRecoveredOnce;
@property(nonatomic) NSTimeInterval lastRecoveryTime;
@property(nonatomic, strong) NSURL *entryURL;
@property(nonatomic, strong) NSURL *lastGoodURL;
@end

@implementation RMTWebViewRecovery
+ (instancetype)registerWebView:(WKWebView *)webView {
    NSAssert(NSThread.isMainThread, @"WebView recovery must run on the main thread");
    RMTWebViewRecovery *recovery = objc_getAssociatedObject(webView, &rmtRecoveryKey);
    if (!recovery) {
        recovery = [[self alloc] init];
        recovery.webView = webView;
        recovery.entryURL = RMTIsBundledURL(webView.URL)
            ? webView.URL
            : [NSURL URLWithString:@"tauri://localhost/index.html"];
        objc_setAssociatedObject(webView, &rmtRecoveryKey, recovery, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    if (webView.navigationDelegate != recovery) {
        recovery.originalDelegate = webView.navigationDelegate;
        webView.navigationDelegate = recovery;
    }
    return recovery;
}

- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.originalDelegate respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
    id delegate = self.originalDelegate;
    if ([delegate respondsToSelector:selector]) return delegate;
    return [super forwardingTargetForSelector:selector];
}

- (void)setActive:(BOOL)active {
    NSAssert(NSThread.isMainThread, @"WebView recovery must run on the main thread");
    if (_active == active) return;
    _active = active;
    if (active && self.needsRecovery) [self reloadIfNeeded];
}

- (void)detach {
    _active = NO;
    self.didRecover = nil;
}

- (void)reloadIfNeeded {
    WKWebView *webView = self.webView;
    if (!self.active || !self.needsRecovery || self.recovering || !webView) return;
    NSTimeInterval now = RMTMonotonicTime();
    if (self.hasRecoveredOnce && now - self.lastRecoveryTime < RMTRecoveryCooldown) {
        NSLog(@"[RMTWebViewRecovery] Automatic reload throttled");
        return;
    }
    self.hasRecoveredOnce = YES;
    self.lastRecoveryTime = now;
    self.recovering = YES;
    [webView stopLoading];
    WKNavigation *navigation = nil;
    if (RMTIsBundledURL(webView.URL)) navigation = [webView reload];
    if (!navigation) {
        NSURL *url = self.lastGoodURL ?: self.entryURL;
        navigation = [webView loadRequest:[NSURLRequest requestWithURL:url]];
    }
    if (!navigation) self.recovering = NO;
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    if ([self.originalDelegate respondsToSelector:_cmd])
        [self.originalDelegate webViewWebContentProcessDidTerminate:webView];
    NSLog(@"[RMTWebViewRecovery] Web content process terminated (active=%d)", self.active);
    self.needsRecovery = YES;
    self.recovering = NO;
    if (self.active) [self reloadIfNeeded];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if ([self.originalDelegate respondsToSelector:_cmd])
        [self.originalDelegate webView:webView didFinishNavigation:navigation];
    if (RMTIsBundledURL(webView.URL)) self.lastGoodURL = webView.URL;
    BOOL recovered = self.recovering;
    self.needsRecovery = NO;
    self.recovering = NO;
    if (recovered && self.didRecover) self.didRecover();
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if ([self.originalDelegate respondsToSelector:_cmd])
        [self.originalDelegate webView:webView didFailProvisionalNavigation:navigation withError:error];
    self.recovering = NO;
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if ([self.originalDelegate respondsToSelector:_cmd])
        [self.originalDelegate webView:webView didFailNavigation:navigation withError:error];
    self.recovering = NO;
}
@end
