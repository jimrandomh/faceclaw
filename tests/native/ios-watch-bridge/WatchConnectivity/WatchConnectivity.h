// What FaceclawWatchBridge.m uses of WatchConnectivity, for the Mac; test.m says what it answers.
#import <Foundation/Foundation.h>

typedef NS_ENUM(NSInteger, WCSessionActivationState) {
    WCSessionActivationStateNotActivated,
    WCSessionActivationStateInactive,
    WCSessionActivationStateActivated,
};

@class WCSession;
@protocol WCSessionDelegate <NSObject>
- (void)sessionReachabilityDidChange:(WCSession *)session;
- (void)session:(WCSession *)session didReceiveMessage:(NSDictionary<NSString *, id> *)message;
@end

@interface WCSession : NSObject
@property(class, nonatomic, readonly) BOOL isSupported;
@property(class, nonatomic, readonly) WCSession *defaultSession;
@property(nonatomic, weak) id<WCSessionDelegate> delegate;
@property(nonatomic, readonly) WCSessionActivationState activationState;
@property(nonatomic, getter=isReachable) BOOL reachable;
@property(nonatomic, readonly, getter=isPaired) BOOL paired;
@property(nonatomic, readonly, getter=isWatchAppInstalled) BOOL watchAppInstalled;
@property(nonatomic, readonly) NSDictionary<NSString *, id> *receivedApplicationContext;
- (void)activateSession;
- (BOOL)updateApplicationContext:(NSDictionary<NSString *, id> *)context error:(NSError **)error;
- (void)sendMessage:(NSDictionary<NSString *, id> *)message replyHandler:(void (^)(NSDictionary *))replyHandler errorHandler:(void (^)(NSError *))errorHandler;
@end
