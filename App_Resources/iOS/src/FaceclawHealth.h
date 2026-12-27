#import <Foundation/Foundation.h>

/**
 * Read-only Apple Health bridge: what the watch and the phone have recorded.
 * It never writes and never starts a workout. Callbacks are delivered on the
 * main queue.
 */
@interface FaceclawHealth : NSObject
+ (instancetype)shared;
/** Health has something new, or the phone was unlocked and can be read again. */
@property(nonatomic, copy) void (^changeHandler)(void);
/** Tells whether the wearer was asked yet: "ask", "asked", "locked" or "unsupported". Health never says what they answered. */
- (void)accessState:(void (^)(NSString *state))completion;
/**
 * Show Apple's permission sheet, now or as soon as the app is opened on the
 * phone. Returns whether it shows now. The completion gets "" or an error.
 */
- (BOOL)requestAccess:(void (^)(NSString *error))completion;
/** Forget a sheet still waiting for the app to be opened. */
- (void)cancelRequest;
/** Follow new readings while someone is looking. */
- (void)setWatching:(BOOL)watching;
/**
 * Read the last `days` days, today included, as the JSON that
 * app/health/apple-health.ts describes (AppleHealthRead; keep the two in
 * sync). The error is "" or "locked" or what went wrong.
 */
- (void)readDays:(NSInteger)days completion:(void (^)(NSString *json, NSString *error))completion;
@end
