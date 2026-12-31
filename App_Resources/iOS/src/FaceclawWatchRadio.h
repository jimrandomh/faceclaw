#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * Phone end of the watch's direct Bluetooth link for input (apple-watch/Faceclaw/PhoneRadio.swift),
 * which beats WatchConnectivity by most of its 100 ms. The phone is the peripheral because watchOS
 * can only be the central. Frames are encrypted and signed with keys made from `key`, which the watch
 * gets over WatchConnectivity, and so are the identifiers that it looks for. Anyone nearby can write
 * here, so only frames with that signature, with a counter higher than any before by either way, and
 * made just now are passed on. The watch can't tell this phone from one that repeats its identifier,
 * which can't read a frame but may have kept it.
 */
@interface FaceclawWatchRadio : NSObject
/** New with every launch of the app. */
@property(nonatomic, readonly) NSData *key;
/** `handler` gets each valid message, on a queue of the radio's own. */
- (instancetype)initWithHandler:(void (^)(NSString *path, NSString *json))handler;
/** `active`: take input from the watch. `findable`: also be there to be found, until it has. */
- (void)setActive:(BOOL)active findable:(BOOL)findable;
/** The message with this counter came over WatchConnectivity: neither it nor any before it is new any more. */
- (void)heardElsewhere:(uint64_t)counter;
/** What the watch looks for. Public for the tests, as is openFrame. */
@property(nonatomic, readonly) NSString *service;
/** The message in `frame`, or nil when it isn't the watch's or isn't new. */
- (nullable NSArray<NSString *> *)openFrame:(NSData *)frame;
@end

NS_ASSUME_NONNULL_END
