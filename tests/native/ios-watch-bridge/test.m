// Runs the phone's FaceclawWatchBridge.m with WatchConnectivity and the radio made up: which copies of an input
// count, and when the phone can be found over Bluetooth.
#import "FaceclawWatchBridge.h"
#import "FaceclawWatchRadio.h"
#import <WatchConnectivity/WatchConnectivity.h>

static int failures = 0;
static void Check(BOOL ok, NSString *what) {
    if (!ok) { failures++; NSLog(@"FAILED: %@", what); }
}

@implementation WCSession
+ (BOOL)isSupported { return YES; }
+ (WCSession *)defaultSession {
    static WCSession *session;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ session = [WCSession new]; });
    return session;
}
- (WCSessionActivationState)activationState { return WCSessionActivationStateActivated; }
- (BOOL)isPaired { return YES; }
- (BOOL)isWatchAppInstalled { return YES; }
- (NSDictionary *)receivedApplicationContext { return @{}; }
- (void)activateSession {}
- (BOOL)updateApplicationContext:(NSDictionary *)context error:(NSError **)error { return YES; }
- (void)sendMessage:(NSDictionary *)message replyHandler:(void (^)(NSDictionary *))reply errorHandler:(void (^)(NSError *))failed {}
@end

static void (^byRadio)(NSString *, NSString *);
static BOOL isListening, isFindable;

@implementation FaceclawWatchRadio
- (instancetype)initWithHandler:(void (^)(NSString *, NSString *))handler {
    byRadio = [handler copy];
    return [super init];
}
- (NSData *)key { return [NSMutableData dataWithLength:32]; }
- (void)setActive:(BOOL)active findable:(BOOL)findable { isListening = active; isFindable = findable; }
- (void)heardElsewhere:(uint64_t)counter {}
- (NSArray<NSString *> *)openFrame:(NSData *)frame { return nil; }
@end

/** Lets the main queue run what waits on it. */
static void Settle(void) {
    __block BOOL done = NO;
    dispatch_async(dispatch_get_main_queue(), ^{ done = YES; });
    while (!done) [NSRunLoop.mainRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
}

static NSString *const kInput = @"/faceclaw/input";
static NSString *Input(int number) { return [NSString stringWithFormat:@"{\"id\":%d}", number]; }

int main(void) {
    @autoreleasepool {
        FaceclawWatchBridge *bridge = FaceclawWatchBridge.shared;
        WCSession *session = WCSession.defaultSession;
        void (^byWatchConnectivity)(NSString *) = ^(NSString *json) {
            [session.delegate session:session didReceiveMessage:@{@"path": kInput, @"json": json}];
        };
        NSMutableArray<NSString *> *acted = [NSMutableArray new];
        [bridge setMessageHandler:^(NSString *path, NSString *json) { [acted addObject:json]; } connectionHandler:^{}];

        [bridge setDirectLink:YES];
        Check(isListening && !isFindable, @"a watch app that isn't open has nothing to look for");
        void (^reach)(BOOL) = ^(BOOL reachable) {
            session.reachable = reachable;
            [session.delegate sessionReachabilityDidChange:session];
            Settle();
        };
        reach(YES);
        Check(isListening && isFindable, @"one that is finds the phone");
        reach(NO);
        Check(isListening && !isFindable, @"a link that is up outlasts WatchConnectivity");
        reach(YES);
        [bridge setDirectLink:NO];
        Check(!isListening && !isFindable, @"withdrawn, whether the watch app is open or not");
        reach(NO);
        reach(YES);
        Check(!isListening && !isFindable, @"and stays so");
        [bridge setDirectLink:YES];
        Check(isListening && isFindable, @"offered while the watch app is open");

        const int backlog = 100;
        for (int i = 1; i <= backlog; i++) byRadio(kInput, Input(i));
        for (int i = 1; i <= backlog; i++) byWatchConnectivity(Input(i));
        Settle();
        Check(acted.count == backlog, [NSString stringWithFormat:@"%d late copies are no inputs of their own: %lu", backlog, (unsigned long)acted.count]);
        [acted removeAllObjects];
        for (int i = backlog + 1; i <= 2 * backlog; i++) byWatchConnectivity(Input(i));
        for (int i = backlog + 1; i <= 2 * backlog; i++) byRadio(kInput, Input(i));
        Settle();
        Check(acted.count == backlog, [NSString stringWithFormat:@"nor the other way round: %lu", (unsigned long)acted.count]);
        [acted removeAllObjects];
        for (int i = 0; i < 2; i++) byWatchConnectivity(@"{}");
        Settle();
        Check(acted.count == 2, @"an input without an id always counts");
    }
    if (failures) return 1;
    puts("watch bridge: all checks passed");
    return 0;
}
