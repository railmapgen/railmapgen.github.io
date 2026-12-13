#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>

NS_ASSUME_NONNULL_BEGIN

@interface RMTWebViewRecovery : NSObject <WKNavigationDelegate>
@property(nonatomic, copy, nullable) void (^didRecover)(void);
+ (instancetype)registerWebView:(WKWebView *)webView;
- (void)setActive:(BOOL)active;
- (void)detach;
@end

NS_ASSUME_NONNULL_END
