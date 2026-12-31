#import "FaceclawWatchBridge.h"
#import "FaceclawWatchRadio.h"
#import <UIKit/UIKit.h>
#import <WatchConnectivity/WatchConnectivity.h>

// Live messages are {path, json, ...}; the watch app's Protocol.swift mirrors these keys.
static NSString *const kKeyPath = @"path";
static NSString *const kKeyJson = @"json";
static NSString *const kKeyUpdatedAt = @"updatedAt";
static NSString *const kKeyEvent = @"event";
static NSString *const kKeyEventAt = @"eventAt";
static NSString *const kKeyAt = @"at";
static NSString *const kKeyBattery = @"battery";
static NSString *const kKeyRadio = @"radioKey";

static NSString *const kPathState = @"/faceclaw/state";
static NSString *const kPathStateRequest = @"/faceclaw/state/request";
static NSString *const kPathBattery = @"/faceclaw/battery";
static NSString *const kPathPress = @"/faceclaw/press";
static NSString *const kPathAck = @"/faceclaw/ack";
static NSString *const kPathEvent = @"/faceclaw/event";

// watchAppInstallState's values; app/native/watch-app-install.ts mirrors them as WatchAppInstallState.
static NSString *const kInstallStateUnknown = @"unknown";
static NSString *const kInstallStateNoWatch = @"no-watch";
static NSString *const kInstallStateNotInstalled = @"not-installed";
static NSString *const kInstallStateInstalled = @"installed";

/** Where Xcode's "Embed Watch Content" phase puts the watch app, inside the phone app. */
static NSString *const kEmbeddedWatchDirectory = @"Watch";

/** State requests kept for a JS handler that isn't registered yet. */
static const NSUInteger kPendingLimit = 16;
static const NSTimeInterval kPendingMaxAge = 30;
/** Inputs whose second copy hasn't come yet that are remembered: more than anyone makes while WatchConnectivity catches up. */
static const NSUInteger kSeenLimit = 1024;

static long long NowMs(void) {
    return (long long)(NSDate.date.timeIntervalSince1970 * 1000);
}

static double ReadNumber(NSString *json, NSString *key) {
    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    id value = [parsed isKindOfClass:NSDictionary.class] ? parsed[key] : nil;
    return [value isKindOfClass:NSNumber.class] ? [value doubleValue] : 0;
}

@interface FaceclawWatchPendingMessage : NSObject
@property(nonatomic, copy) NSString *path;
@property(nonatomic, copy) NSString *json;
@property(nonatomic, strong) NSDate *receivedAt;
@end
@implementation FaceclawWatchPendingMessage
@end

@interface FaceclawWatchBridge () <WCSessionDelegate>
@property(nonatomic, copy, nullable) void (^messageHandler)(NSString *, NSString *);
@property(nonatomic, copy, nullable) void (^connectionHandler)(void);
@property(nonatomic, copy, nullable) void (^installStateHandler)(void);
@property(nonatomic, strong) NSMutableArray<FaceclawWatchPendingMessage *> *pending;
@property(nonatomic, copy, nullable) NSString *lastState;
@property(nonatomic) long long lastStateAt;
@property(nonatomic, copy, nullable) NSString *heldEvent;
@property(nonatomic) long long heldEventAt;
/** Sends and context updates run here: they cost IPC, and the main thread also runs BLE. */
@property(nonatomic, strong) dispatch_queue_t sendQueue;
/** The direct link for input, from when it's first offered. */
@property(nonatomic, strong, nullable) FaceclawWatchRadio *radio;
@property(nonatomic) BOOL offersDirectLink;
/** The `id` of each input that has come one way so far. */
@property(nonatomic, strong) NSMutableOrderedSet<NSNumber *> *seen;
/** Latest context waiting for sendQueue; nil when none is queued. Guarded by @synchronized(self). */
@property(nonatomic, copy, nullable) NSDictionary *queuedContext;
@end

@implementation FaceclawWatchBridge

+ (void)load {
    // Registering here is what puts the delegate in place during launch, ahead of JS.
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                    object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(NSNotification *note) {
        [[FaceclawWatchBridge shared] activate];
    }];
}

+ (instancetype)shared {
    static FaceclawWatchBridge *instance;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ instance = [FaceclawWatchBridge new]; });
    return instance;
}

- (instancetype)init {
    if ((self = [super init])) {
        _pending = [NSMutableArray new];
        _seen = [NSMutableOrderedSet new];
        _sendQueue = dispatch_queue_create("com.faceclaw.watch.send", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (void)activate {
    if (!WCSession.isSupported) return;
    WCSession *session = WCSession.defaultSession;
    if (session.delegate == self) return;
    session.delegate = self;
    [session activateSession];
}

#pragma mark - Public API (main thread)

- (BOOL)isAvailable {
    return WCSession.isSupported;
}

- (BOOL)isWatchAppAvailable {
    if (!WCSession.isSupported) return NO;
    WCSession *session = WCSession.defaultSession;
    if (session.activationState != WCSessionActivationStateActivated) return NO;
    return session.isReachable || (session.isPaired && session.isWatchAppInstalled);
}

- (NSString *)watchAppInstallState {
    if (!WCSession.isSupported) return kInstallStateUnknown;
    WCSession *session = WCSession.defaultSession;
    if (session.activationState != WCSessionActivationStateActivated) return kInstallStateUnknown;
    if (!session.isPaired) return kInstallStateNoWatch;
    return session.isWatchAppInstalled ? kInstallStateInstalled : kInstallStateNotInstalled;
}

- (BOOL)bundlesWatchApp {
    NSURL *directory = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:kEmbeddedWatchDirectory];
    NSArray<NSURL *> *contents = [NSFileManager.defaultManager contentsOfDirectoryAtURL:directory
                                                             includingPropertiesForKeys:nil
                                                                                options:0
                                                                                  error:nil];
    for (NSURL *item in contents) {
        if ([item.pathExtension isEqualToString:@"app"]) return YES;
    }
    return NO;
}

// This is the installStateHandler property's own setter, so it stores to the ivar.
- (void)setInstallStateHandler:(void (^)(void))handler {
    _installStateHandler = [handler copy];
    [self activate];
}

- (void)setMessageHandler:(void (^)(NSString *, NSString *))messageHandler
        connectionHandler:(void (^)(void))connectionHandler {
    self.messageHandler = messageHandler;
    self.connectionHandler = connectionHandler;
    [self activate];
    NSArray<FaceclawWatchPendingMessage *> *replay = [self.pending copy];
    [self.pending removeAllObjects];
    for (FaceclawWatchPendingMessage *message in replay) {
        if (-message.receivedAt.timeIntervalSinceNow <= kPendingMaxAge) messageHandler(message.path, message.json);
    }
    // The watch's last battery report may have arrived while no one was listening.
    if (WCSession.isSupported && WCSession.defaultSession.activationState == WCSessionActivationStateActivated) {
        [self deliverBatteryFrom:WCSession.defaultSession.receivedApplicationContext];
    }
}

- (void)publishState:(NSString *)json force:(BOOL)force {
    if (!force && [json isEqualToString:self.lastState]) return;
    self.lastState = json;
    self.lastStateAt = NowMs();
    [self pushContext];
    NSMutableDictionary *message = [@{kKeyPath: kPathState, kKeyJson: json, kKeyUpdatedAt: @(self.lastStateAt)} mutableCopy];
    message[kKeyRadio] = self.radioKey;
    [self sendLive:message];
}

/** What the watch makes its frames' keys from, or nil while the direct link isn't offered. */
- (NSString *)radioKey {
    return self.offersDirectLink ? [self.radio.key base64EncodedStringWithOptions:0] : nil;
}

- (void)setDirectLink:(BOOL)offered {
    if (offered == self.offersDirectLink) return;
    if (!self.radio) {
        __weak FaceclawWatchBridge *weakSelf = self;
        self.radio = [[FaceclawWatchRadio alloc] initWithHandler:^(NSString *path, NSString *json) {
            dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf receive:path json:json]; });
        }];
    }
    self.offersDirectLink = offered;
    [self updateRadio];
    // The watch learns of it by the key beside the state.
    if (self.lastState) [self publishState:self.lastState force:YES];
}

/** Only the watch app looks for the phone, and only while it's open, so nobody else hears of it. */
- (void)updateRadio {
    [self.radio setActive:self.offersDirectLink findable:self.offersDirectLink && WCSession.isSupported && WCSession.defaultSession.isReachable];
}

- (void)sendEvent:(NSString *)json sticky:(BOOL)sticky {
    long long at = NowMs();
    if (sticky) {
        self.heldEvent = json;
        self.heldEventAt = at;
        [self pushContext];
    }
    [self sendLive:@{kKeyPath: kPathEvent, kKeyJson: json, kKeyAt: @(at)}];
}

- (void)sendToWatch:(NSString *)path json:(NSString *)json {
    [self sendLive:@{kKeyPath: path, kKeyJson: json}];
}

- (void)sendAck:(double)seq ok:(BOOL)ok jsReady:(BOOL)jsReady message:(NSString *)message {
    NSDictionary *ack = @{@"seq": @(seq), @"ok": @(ok), @"jsReady": @(jsReady), @"message": message ?: @""};
    NSData *data = [NSJSONSerialization dataWithJSONObject:ack options:0 error:nil];
    if (!data) return;
    [self sendToWatch:kPathAck json:[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]];
}

#pragma mark - Sending

- (void)sendLive:(NSDictionary *)message {
    if (!WCSession.isSupported) return;
    dispatch_async(self.sendQueue, ^{
        WCSession *session = WCSession.defaultSession;
        if (session.activationState != WCSessionActivationStateActivated || !session.isReachable) return;
        [session sendMessage:message replyHandler:nil errorHandler:^(NSError *error) {
            NSLog(@"[FaceclawWatch] send %@ failed: %@", message[kKeyPath], error);
        }];
    });
}

/** Queue the current state and held event as the application context; only the latest matters. */
- (void)pushContext {
    if (!WCSession.isSupported) return;
    NSMutableDictionary *context = [NSMutableDictionary new];
    if (self.lastState) {
        context[kKeyJson] = self.lastState;
        context[kKeyUpdatedAt] = @(self.lastStateAt);
        context[kKeyRadio] = self.radioKey;
    }
    if (self.heldEvent) {
        context[kKeyEvent] = self.heldEvent;
        context[kKeyEventAt] = @(self.heldEventAt);
    }
    BOOL alreadyQueued;
    @synchronized (self) {
        alreadyQueued = self.queuedContext != nil;
        self.queuedContext = context;
    }
    if (alreadyQueued) return;
    dispatch_async(self.sendQueue, ^{
        NSDictionary *next;
        @synchronized (self) {
            next = self.queuedContext;
            self.queuedContext = nil;
        }
        WCSession *session = WCSession.defaultSession;
        if (!next || session.activationState != WCSessionActivationStateActivated) return;
        if (!session.isPaired || !session.isWatchAppInstalled) return;
        NSError *error = nil;
        if (![session updateApplicationContext:next error:&error]) {
            NSLog(@"[FaceclawWatch] application context update failed: %@", error);
        }
    });
}

#pragma mark - Receiving

/** Input can come twice, by WatchConnectivity and by the radio; only the first copy counts. */
- (void)receive:(NSString *)path json:(NSString *)json {
    NSNumber *copyId = @(ReadNumber(json, @"id"));
    if (copyId.doubleValue > 0) {
        [self.radio heardElsewhere:copyId.unsignedLongLongValue];
        if ([self.seen containsObject:copyId]) {
            [self.seen removeObject:copyId];
            return;
        }
        [self.seen addObject:copyId];
        if (self.seen.count > kSeenLimit) [self.seen removeObjectAtIndex:0];
    }
    [self handleMessage:path json:json];
}

- (void)handleMessage:(NSString *)path json:(NSString *)json {
    if (self.messageHandler) {
        self.messageHandler(path, json);
        return;
    }
    // A battery report is status and a touch-down only matters live; neither expects an ack.
    if ([path isEqualToString:kPathBattery] || [path isEqualToString:kPathPress]) return;
    // Gestures and commands are refused rather than replayed: the watch reports them as failed,
    // and running them later would act on whatever the glasses happen to show by then.
    if ([path isEqualToString:kPathStateRequest]) {
        NSDate *now = NSDate.date;
        while (self.pending.count > 0 && [now timeIntervalSinceDate:self.pending.firstObject.receivedAt] > kPendingMaxAge) {
            [self.pending removeObjectAtIndex:0];
        }
        if (self.pending.count >= kPendingLimit) [self.pending removeObjectAtIndex:0];
        FaceclawWatchPendingMessage *message = [FaceclawWatchPendingMessage new];
        message.path = path;
        message.json = json;
        message.receivedAt = now;
        [self.pending addObject:message];
    }
    [self sendAck:ReadNumber(json, @"seq") ok:NO jsReady:NO message:@"Faceclaw is not running on the phone. Open it to connect the glasses."];
}

/** The watch leaves its battery in the application context while it can't message us live. */
- (void)deliverBatteryFrom:(NSDictionary<NSString *, id> *)context {
    id json = context[kKeyBattery];
    if ([json isKindOfClass:NSString.class] && self.messageHandler) self.messageHandler(kPathBattery, json);
}

- (void)notifyConnection {
    [self updateRadio];
    if (self.connectionHandler) self.connectionHandler();
}

- (void)notifyInstallState {
    if (self.installStateHandler) self.installStateHandler();
}

#pragma mark - WCSessionDelegate (any thread)

- (void)session:(WCSession *)session activationDidCompleteWithState:(WCSessionActivationState)state error:(NSError *)error {
    if (error) NSLog(@"[FaceclawWatch] activation failed: %@", error);
    dispatch_async(dispatch_get_main_queue(), ^{
        // Anything published before activation couldn't be delivered.
        if (self.lastState || self.heldEvent) [self pushContext];
        [self deliverBatteryFrom:session.receivedApplicationContext];
        [self notifyConnection];
        [self notifyInstallState];
    });
}

- (void)sessionDidBecomeInactive:(WCSession *)session {}

- (void)sessionDidDeactivate:(WCSession *)session {
    // The user switched watches: the session must be reactivated for the new one.
    [session activateSession];
}

- (void)sessionWatchStateDidChange:(WCSession *)session {
    // Pairing, and the watch app being installed or removed.
    dispatch_async(dispatch_get_main_queue(), ^{
        [self notifyConnection];
        [self notifyInstallState];
    });
}

- (void)sessionReachabilityDidChange:(WCSession *)session {
    dispatch_async(dispatch_get_main_queue(), ^{ [self notifyConnection]; });
}

- (void)session:(WCSession *)session didReceiveMessage:(NSDictionary<NSString *, id> *)message {
    id path = message[kKeyPath], json = message[kKeyJson];
    if (![path isKindOfClass:NSString.class]) return;
    NSString *body = [json isKindOfClass:NSString.class] ? json : @"{}";
    dispatch_async(dispatch_get_main_queue(), ^{ [self receive:path json:body]; });
}

- (void)session:(WCSession *)session didReceiveApplicationContext:(NSDictionary<NSString *, id> *)context {
    dispatch_async(dispatch_get_main_queue(), ^{ [self deliverBatteryFrom:context]; });
}

@end
