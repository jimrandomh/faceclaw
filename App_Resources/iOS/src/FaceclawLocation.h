#import <Foundation/Foundation.h>

/** Short, foreground Core Location lookups for the glasses' true-north correction. */
@interface FaceclawLocation : NSObject
+ (instancetype)shared;
- (BOOL)hasPermission;
- (void)requestPermission:(void (^)(BOOL granted))completion;
- (void)requestPrecisePermission:(void (^)(BOOL granted))completion;
- (void)requestDeclination:(void (^)(double degrees, double latitude, double longitude, NSString *error))completion;
@end

/** Each lookup/stream owns a separate manager, so stopping one never stops another. Main thread only. */
@interface FaceclawLocationUpdates : NSObject
@property(nonatomic, copy) void (^eventHandler)(NSString *json);
- (void)startOnce;
/**
 * activity: "drive", "bike" or "walk" (navigation's travel mode), or "ride" for a passenger.
 * A stream asked for behind a locked phone with only While Using permission can't start:
 * it reports {"waiting":"open-phone"} and starts by itself once the app is opened.
 */
- (void)startTracking:(NSInteger)intervalMs activity:(NSString *)activity;
/** Change the activity of a running stream in place: stopping and starting one behind a locked phone may not be allowed. */
- (void)changeActivity:(NSString *)activity;
- (void)stop;
@end
