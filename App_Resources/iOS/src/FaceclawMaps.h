#import <Foundation/Foundation.h>

/**
 * Apple Maps for the Navigate app: place search, routes on foot, by car or by
 * bike, and how long a trip by public transport takes (MapKit gives no steps
 * for that one). Needs no key. Main thread only.
 *
 * Each call answers once with JSON: {"places":[...]}, {"routes":[...]},
 * {"seconds":n} or {"error":code}. The codes and shapes are read by
 * app/apps/navigate/mapkit-parse.ts; keep both in step.
 */
@interface FaceclawMaps : NSObject
+ (void)search:(NSString *)query latitude:(double)latitude longitude:(double)longitude
        radius:(double)radiusMeters completion:(void (^)(NSString *json))completion;
/** mode: "walk", "drive" or "bike". */
+ (void)routes:(NSString *)mode fromLatitude:(double)fromLatitude fromLongitude:(double)fromLongitude
    toLatitude:(double)toLatitude toLongitude:(double)toLongitude completion:(void (^)(NSString *json))completion;
/** mode: as above, or "transit". */
+ (void)travelTime:(NSString *)mode fromLatitude:(double)fromLatitude fromLongitude:(double)fromLongitude
        toLatitude:(double)toLatitude toLongitude:(double)toLongitude completion:(void (^)(NSString *json))completion;
@end
