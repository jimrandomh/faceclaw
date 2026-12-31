#import "FaceclawMaps.h"
#import <MapKit/MapKit.h>
#import <math.h>

// Links MapKit, which only this file uses. NativeScript turns off linking by import.
__asm__(".linker_option \"-framework\", \"MapKit\"");

/** Six decimals is about 10 cm; more only makes the JSON longer. */
static const double kCoordinateScale = 1e6;

static NSNumber *RoundedCoordinate(double degrees) {
    return @(round(degrees * kCoordinateScale) / kCoordinateScale);
}

static void Answer(void (^completion)(NSString *), NSDictionary *result) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
    completion(data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{\"error\":\"failed\"}");
}

/** Undocumented: what MapKit adds when the directions server answered that there is no way. */
static NSString *const kDirectionsProblemKey = @"MKErrorDirectionsErrorInfoKey";

/** Error codes shared with NavigateErrorCode in app/apps/navigate/navigate-error.ts. */
static NSString *ErrorCode(NSError *error) {
    if ([error.domain isEqualToString:NSURLErrorDomain]) return @"offline";
    if ([error.domain isEqualToString:MKErrorDomain]) {
        switch ((MKErrorCode)error.code) {
            case MKErrorPlacemarkNotFound: return @"not-found";
            case MKErrorDirectionsNotFound: return @"no-route";
            case MKErrorLoadingThrottled: return @"busy";
            // Also what a place without a way there comes as; only then the server says why.
            case MKErrorServerFailure: return error.userInfo[kDirectionsProblemKey] ? @"no-route" : @"offline";
            default: break;
        }
    }
    return @"failed";
}

static MKMapItem *MapItem(double latitude, double longitude) {
    MKPlacemark *placemark = [[MKPlacemark alloc] initWithCoordinate:CLLocationCoordinate2DMake(latitude, longitude)];
    return [[MKMapItem alloc] initWithPlacemark:placemark];
}

static MKDirections *Directions(NSString *mode, MKMapItem *source, MKMapItem *destination, BOOL alternatives) {
    MKDirectionsRequest *request = [MKDirectionsRequest new];
    request.source = source;
    request.destination = destination;
    request.requestsAlternateRoutes = alternatives;
    if ([mode isEqualToString:@"drive"]) request.transportType = MKDirectionsTransportTypeAutomobile;
    else if ([mode isEqualToString:@"transit"]) request.transportType = MKDirectionsTransportTypeTransit;
    else if ([mode isEqualToString:@"bike"]) request.transportType = MKDirectionsTransportTypeCycling;
    else request.transportType = MKDirectionsTransportTypeWalking;
    return [[MKDirections alloc] initWithRequest:request];
}

/** [longitude, latitude, longitude, latitude, ...] */
static NSArray<NSNumber *> *FlatPoints(MKPolyline *line) {
    NSUInteger count = line.pointCount;
    if (!count) return @[];
    NSMutableData *buffer = [NSMutableData dataWithLength:count * sizeof(CLLocationCoordinate2D)];
    CLLocationCoordinate2D *coordinates = buffer.mutableBytes;
    [line getCoordinates:coordinates range:NSMakeRange(0, count)];
    NSMutableArray<NSNumber *> *points = [NSMutableArray arrayWithCapacity:count * 2];
    for (NSUInteger i = 0; i < count; i++) {
        [points addObject:RoundedCoordinate(coordinates[i].longitude)];
        [points addObject:RoundedCoordinate(coordinates[i].latitude)];
    }
    return points;
}

@implementation FaceclawMaps

+ (void)search:(NSString *)query latitude:(double)latitude longitude:(double)longitude
        radius:(double)radiusMeters completion:(void (^)(NSString *))completion {
    MKLocalSearchRequest *request = [MKLocalSearchRequest new];
    request.naturalLanguageQuery = query;
    // The region is a hint: places outside it still turn up.
    request.region = MKCoordinateRegionMakeWithDistance(
        CLLocationCoordinate2DMake(latitude, longitude), 2 * radiusMeters, 2 * radiusMeters);
    [[[MKLocalSearch alloc] initWithRequest:request] startWithCompletionHandler:^(MKLocalSearchResponse *response, NSError *error) {
        if (!response) { Answer(completion, @{@"error": ErrorCode(error)}); return; }
        NSMutableArray *places = [NSMutableArray new];
        for (MKMapItem *item in response.mapItems) {
            MKPlacemark *placemark = item.placemark;
            CLLocationCoordinate2D at = placemark.coordinate;
            if (!CLLocationCoordinate2DIsValid(at)) continue;
            NSString *street = [[@[placemark.subThoroughfare ?: @"", placemark.thoroughfare ?: @""]
                componentsJoinedByString:@" "] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
            [places addObject:@{@"name": item.name ?: @"", @"street": street, @"city": placemark.locality ?: @"",
                @"region": placemark.administrativeArea ?: @"",
                @"category": item.pointOfInterestCategory ?: @"",
                @"latitude": RoundedCoordinate(at.latitude), @"longitude": RoundedCoordinate(at.longitude)}];
        }
        Answer(completion, @{@"places": places});
    }];
}

+ (void)routes:(NSString *)mode fromLatitude:(double)fromLatitude fromLongitude:(double)fromLongitude
    toLatitude:(double)toLatitude toLongitude:(double)toLongitude completion:(void (^)(NSString *))completion {
    MKDirections *directions = Directions(mode, MapItem(fromLatitude, fromLongitude), MapItem(toLatitude, toLongitude), YES);
    [directions calculateDirectionsWithCompletionHandler:^(MKDirectionsResponse *response, NSError *error) {
        if (!response) { Answer(completion, @{@"error": ErrorCode(error)}); return; }
        NSMutableArray *routes = [NSMutableArray new];
        for (MKRoute *route in response.routes) {
            NSMutableArray *steps = [NSMutableArray new];
            for (MKRouteStep *step in route.steps)
                [steps addObject:@{@"instruction": step.instructions ?: @"", @"points": FlatPoints(step.polyline)}];
            BOOL tolls = NO;
            if (@available(iOS 16.0, macOS 13.0, *)) tolls = route.hasTolls;
            [routes addObject:@{@"name": route.name ?: @"", @"meters": @(route.distance),
                @"seconds": @(route.expectedTravelTime), @"tolls": @(tolls), @"steps": steps}];
        }
        Answer(completion, @{@"routes": routes});
    }];
}

+ (void)travelTime:(NSString *)mode fromLatitude:(double)fromLatitude fromLongitude:(double)fromLongitude
        toLatitude:(double)toLatitude toLongitude:(double)toLongitude completion:(void (^)(NSString *))completion {
    MKDirections *directions = Directions(mode, MapItem(fromLatitude, fromLongitude), MapItem(toLatitude, toLongitude), NO);
    [directions calculateETAWithCompletionHandler:^(MKETAResponse *response, NSError *error) {
        if (!response) { Answer(completion, @{@"error": ErrorCode(error)}); return; }
        // Until arrival, so that waiting for the first train counts.
        NSTimeInterval seconds = response.expectedArrivalDate ? response.expectedArrivalDate.timeIntervalSinceNow : 0;
        Answer(completion, @{@"seconds": @(MAX(seconds, response.expectedTravelTime))});
    }];
}

@end
