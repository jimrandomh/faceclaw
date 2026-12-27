#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * Phone end of the watch's direct Bluetooth link for input (apple-watch/Faceclaw/PhoneRadio.swift),
 * which beats WatchConnectivity by most of its 100 ms. The phone is the peripheral because watchOS
 * can only be the central. Anyone nearby can write here, so only frames signed with `key`, which the
 * watch gets over WatchConnectivity, with a counter higher than any before by either way, and made
 * just now are passed on. The watch can't tell this phone from one that pretends to be it, so a frame
 * may have been caught and kept.
 */
@interface FaceclawWatchRadio : NSObject
/** New with every launch of the app. */
@property(nonatomic, readonly) NSData *key;
/** `handler` gets each valid message, on a queue of the radio's own. */
- (instancetype)initWithHandler:(void (^)(NSString *path, NSString *json))handler;
/** Be there for the watch, or not. */
- (void)setActive:(BOOL)active;
/** The message with this counter came over WatchConnectivity: neither it nor any before it is new any more. */
- (void)heardElsewhere:(uint64_t)counter;
/** The message in `frame`, or nil when it isn't the watch's or isn't new. Public for the tests. */
- (nullable NSArray<NSString *> *)openFrame:(NSData *)frame;
@end

NS_ASSUME_NONNULL_END
