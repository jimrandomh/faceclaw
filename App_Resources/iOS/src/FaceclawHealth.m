#import "FaceclawHealth.h"
#import <HealthKit/HealthKit.h>
#import <UIKit/UIKit.h>

// Links HealthKit, which only this file uses. NativeScript turns off linking by import.
__asm__(".linker_option \"-framework\", \"HealthKit\"");

static const double MS_PER_SECOND = 1000.0;
/** One point of today's heart rate line. */
static const NSInteger HEART_POINT_MINUTES = 10;
/** A night belongs to the day it ends in: the first day's night starts this long before it. */
static const NSInteger NIGHT_LEAD_HOURS = 12;
static const NSUInteger MAX_SLEEP_SAMPLES = 2000;
static const NSUInteger MAX_WORKOUTS = 50;
static NSString *const USAGE_KEY = @"NSHealthShareUsageDescription";

static NSString *const ERROR_LOCKED = @"locked";
static NSString *const STATE_ASK = @"ask";
static NSString *const STATE_ASKED = @"asked";
static NSString *const STATE_UNSUPPORTED = @"unsupported";

static NSNumber *ms(NSDate *date) { return @(round(date.timeIntervalSince1970 * MS_PER_SECOND)); }

/** Errors end up in the log, which people attach to bug reports: which one it was, and nothing it says. */
static NSString *ErrorLabel(NSError *error) {
    return error ? [NSString stringWithFormat:@"%@ %ld", error.domain, (long)error.code] : @"no answer";
}

@interface FaceclawHealth ()
@property(nonatomic, strong) HKHealthStore *store;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, strong) NSArray<HKQuery *> *observers;
@property(nonatomic, copy) void (^waitingRequest)(NSString *error);
@end

/** One read in progress. Its queries answer on HealthKit's queues; results are gathered on `queue`. */
@interface FaceclawHealthRead : NSObject
@property(nonatomic, strong) HKHealthStore *store;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, strong) dispatch_group_t group;
@property(nonatomic, strong) NSCalendar *calendar;
@property(nonatomic, strong) NSDate *now;
@property(nonatomic, strong) NSDate *today;
@property(nonatomic, strong) NSDate *firstDay;
@property(nonatomic, strong) NSMutableDictionary *result;
@property(nonatomic, strong) NSMutableDictionary *daily;
@property(nonatomic, strong) NSMutableDictionary *latest;
@property(nonatomic, copy) NSString *failure;
@property(nonatomic) BOOL answered;
@end

@implementation FaceclawHealthRead

/** "2026-12-27": the day as the wearer's calendar had it, whatever zone it is read in later. */
- (NSString *)dayKey:(NSDateComponents *)c {
    return [NSString stringWithFormat:@"%04ld-%02ld-%02ld", (long)c.year, (long)c.month, (long)c.day];
}
- (NSString *)dayKeyOf:(NSDate *)date {
    return [self dayKey:[self.calendar components:NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay fromDate:date]];
}

/** Take in one query's answer. A query that found nothing, or a kind never asked for, is simply empty. */
- (void)finish:(NSError *)error with:(void (^)(void))gather {
    dispatch_async(self.queue, ^{
        BOOL health = [error.domain isEqualToString:HKErrorDomain];
        if (!error) {
            self.answered = YES;
            gather();
        } else if (health && error.code == HKErrorDatabaseInaccessible) {
            self.failure = ERROR_LOCKED;
        } else if (health && (error.code == HKErrorNoData || error.code == HKErrorAuthorizationNotDetermined)) {
            self.answered = YES;
        } else if (!self.failure) {
            self.failure = ErrorLabel(error);
        }
        dispatch_group_leave(self.group);
    });
}

- (void)run:(HKQuery *)query {
    dispatch_group_enter(self.group);
    [self.store executeQuery:query];
}

- (NSPredicate *)since:(NSDate *)start {
    return [HKQuery predicateForSamplesWithStartDate:start endDate:nil options:HKQueryOptionNone];
}

/** Health's own sums and averages, which count what phone and watch both recorded once. */
- (void)collect:(HKQuantityTypeIdentifier)identifier options:(HKStatisticsOptions)options from:(NSDate *)start
          every:(NSDateComponents *)interval row:(NSArray *(^)(HKStatistics *))row into:(void (^)(NSArray *))store {
    HKQuantityType *type = [HKQuantityType quantityTypeForIdentifier:identifier];
    if (!type) return;
    HKStatisticsCollectionQuery *query = [[HKStatisticsCollectionQuery alloc] initWithQuantityType:type
        quantitySamplePredicate:[self since:start] options:options anchorDate:start intervalComponents:interval];
    query.initialResultsHandler = ^(HKStatisticsCollectionQuery *q, HKStatisticsCollection *collection, NSError *error) {
        NSMutableArray *rows = [NSMutableArray new];
        [collection enumerateStatisticsFromDate:start toDate:self.now withBlock:^(HKStatistics *statistics, BOOL *stop) {
            NSArray *values = row(statistics);
            if (values) [rows addObject:values];
        }];
        [self finish:error with:^{ store(rows); }];
    };
    [self run:query];
}

- (NSDateComponents *)every:(NSCalendarUnit)unit count:(NSInteger)count {
    NSDateComponents *c = [NSDateComponents new];
    [c setValue:count forComponent:unit];
    return c;
}

- (void)sums:(NSString *)name of:(HKQuantityTypeIdentifier)identifier unit:(HKUnit *)unit {
    [self collect:identifier options:HKStatisticsOptionCumulativeSum from:self.firstDay every:[self every:NSCalendarUnitDay count:1]
        row:^NSArray *(HKStatistics *s) {
            return s.sumQuantity ? @[[self dayKeyOf:s.startDate], @([s.sumQuantity doubleValueForUnit:unit])] : nil;
        } into:^(NSArray *rows) { self.daily[name] = rows; }];
}

- (NSArray *)range:(HKStatistics *)s from:(id)start unit:(HKUnit *)unit {
    if (!s.averageQuantity || !s.minimumQuantity || !s.maximumQuantity) return nil;
    return @[start, @([s.minimumQuantity doubleValueForUnit:unit]), @([s.maximumQuantity doubleValueForUnit:unit]),
             @([s.averageQuantity doubleValueForUnit:unit])];
}

/** Each day's range and average, and the newest reading of all. */
- (void)readings:(NSString *)name of:(HKQuantityTypeIdentifier)identifier unit:(HKUnit *)unit {
    HKQuantityType *type = [HKQuantityType quantityTypeForIdentifier:identifier];
    if (!type) return;
    [self collect:identifier options:HKStatisticsOptionDiscreteAverage | HKStatisticsOptionDiscreteMin | HKStatisticsOptionDiscreteMax
        from:self.firstDay every:[self every:NSCalendarUnitDay count:1]
        row:^NSArray *(HKStatistics *s) { return [self range:s from:[self dayKeyOf:s.startDate] unit:unit]; }
        into:^(NSArray *rows) { self.daily[name] = rows; }];
    NSSortDescriptor *newest = [NSSortDescriptor sortDescriptorWithKey:HKSampleSortIdentifierEndDate ascending:NO];
    [self run:[[HKSampleQuery alloc] initWithSampleType:type predicate:[self since:self.firstDay] limit:1 sortDescriptors:@[newest]
        resultsHandler:^(HKSampleQuery *q, NSArray<HKSample *> *samples, NSError *error) {
            HKQuantitySample *sample = (HKQuantitySample *)samples.firstObject;
            [self finish:error with:^{
                if (sample) self.latest[name] = @[ms(sample.endDate), @([sample.quantity doubleValueForUnit:unit])];
            }];
        }]];
}

- (void)readRings {
    NSCalendarUnit parts = NSCalendarUnitEra | NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay;
    NSDateComponents *first = [self.calendar components:parts fromDate:self.firstDay];
    NSDateComponents *last = [self.calendar components:parts fromDate:self.today];
    first.calendar = self.calendar;
    last.calendar = self.calendar;
    NSPredicate *predicate = [HKQuery predicateForActivitySummariesBetweenStartDateComponents:first endDateComponents:last];
    [self run:[[HKActivitySummaryQuery alloc] initWithPredicate:predicate
        resultsHandler:^(HKActivitySummaryQuery *q, NSArray<HKActivitySummary *> *summaries, NSError *error) {
            NSMutableArray *rows = [NSMutableArray new];
            for (HKActivitySummary *s in summaries) {
                HKUnit *minute = HKUnit.minuteUnit, *count = HKUnit.countUnit, *kcal = HKUnit.kilocalorieUnit;
                BOOL byTime = s.activityMoveMode == HKActivityMoveModeAppleMoveTime;
                [rows addObject:@[
                    [self dayKey:[s dateComponentsForCalendar:self.calendar]],
                    @(byTime ? [s.appleMoveTime doubleValueForUnit:minute] : [s.activeEnergyBurned doubleValueForUnit:kcal]),
                    @(byTime ? [s.appleMoveTimeGoal doubleValueForUnit:minute] : [s.activeEnergyBurnedGoal doubleValueForUnit:kcal]),
                    @([s.appleExerciseTime doubleValueForUnit:minute]),
                    @([s.appleExerciseTimeGoal doubleValueForUnit:minute]),
                    @([s.appleStandHours doubleValueForUnit:count]),
                    @([s.appleStandHoursGoal doubleValueForUnit:count]),
                    @(byTime)
                ]];
            }
            [self finish:error with:^{ self.result[@"rings"] = rows; }];
        }]];
}

- (void)readSleep {
    HKCategoryType *type = [HKCategoryType categoryTypeForIdentifier:HKCategoryTypeIdentifierSleepAnalysis];
    NSDate *start = [self.calendar dateByAddingUnit:NSCalendarUnitHour value:-NIGHT_LEAD_HOURS toDate:self.firstDay options:0];
    NSSortDescriptor *newest = [NSSortDescriptor sortDescriptorWithKey:HKSampleSortIdentifierStartDate ascending:NO];
    [self run:[[HKSampleQuery alloc] initWithSampleType:type predicate:[self since:start] limit:MAX_SLEEP_SAMPLES sortDescriptors:@[newest]
        resultsHandler:^(HKSampleQuery *q, NSArray<HKSample *> *samples, NSError *error) {
            // Several devices and apps may record the same night; they are told apart by a number.
            NSMutableArray<NSString *> *sources = [NSMutableArray new];
            NSMutableArray *rows = [NSMutableArray new];
            for (HKCategorySample *sample in samples) {
                NSString *source = sample.sourceRevision.source.bundleIdentifier ?: @"";
                if (![sources containsObject:source]) [sources addObject:source];
                [rows addObject:@[ms(sample.startDate), ms(sample.endDate), @(sample.value), @([sources indexOfObject:source])]];
            }
            [self finish:error with:^{ self.result[@"sleep"] = rows; }];
        }]];
}

- (void)readWorkouts {
    NSSortDescriptor *newest = [NSSortDescriptor sortDescriptorWithKey:HKSampleSortIdentifierStartDate ascending:NO];
    [self run:[[HKSampleQuery alloc] initWithSampleType:HKObjectType.workoutType predicate:[self since:self.firstDay] limit:MAX_WORKOUTS
        sortDescriptors:@[newest] resultsHandler:^(HKSampleQuery *q, NSArray<HKSample *> *samples, NSError *error) {
            NSMutableArray *rows = [NSMutableArray new];
            for (HKWorkout *workout in samples) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                // The totals whatever the sport; the replacement needs each sport's own kind of distance named.
                HKQuantity *energy = workout.totalEnergyBurned, *distance = workout.totalDistance;
#pragma clang diagnostic pop
                [rows addObject:@[
                    ms(workout.startDate), @(round(workout.duration * MS_PER_SECOND)), @(workout.workoutActivityType),
                    energy ? @([energy doubleValueForUnit:HKUnit.kilocalorieUnit]) : NSNull.null,
                    distance ? @([distance doubleValueForUnit:HKUnit.meterUnit]) : NSNull.null
                ]];
            }
            [self finish:error with:^{ self.result[@"workouts"] = rows; }];
        }]];
}

- (void)start:(NSInteger)days completion:(void (^)(NSString *, NSString *))completion {
    self.group = dispatch_group_create();
    self.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    self.now = [NSDate date];
    self.today = [self.calendar startOfDayForDate:self.now];
    self.firstDay = [self.calendar dateByAddingUnit:NSCalendarUnitDay value:1 - days toDate:self.today options:0];
    self.result = [NSMutableDictionary new];
    self.daily = [NSMutableDictionary new];
    self.latest = [NSMutableDictionary new];

    HKUnit *perMinute = [HKUnit.countUnit unitDividedByUnit:HKUnit.minuteUnit];
    [self readRings];
    [self sums:@"steps" of:HKQuantityTypeIdentifierStepCount unit:HKUnit.countUnit];
    [self sums:@"distance" of:HKQuantityTypeIdentifierDistanceWalkingRunning unit:HKUnit.meterUnit];
    [self sums:@"flights" of:HKQuantityTypeIdentifierFlightsClimbed unit:HKUnit.countUnit];
    [self readings:@"heart" of:HKQuantityTypeIdentifierHeartRate unit:perMinute];
    [self readings:@"resting" of:HKQuantityTypeIdentifierRestingHeartRate unit:perMinute];
    [self readings:@"hrv" of:HKQuantityTypeIdentifierHeartRateVariabilitySDNN unit:[HKUnit secondUnitWithMetricPrefix:HKMetricPrefixMilli]];
    [self readings:@"oxygen" of:HKQuantityTypeIdentifierOxygenSaturation unit:HKUnit.percentUnit];
    [self readings:@"breathing" of:HKQuantityTypeIdentifierRespiratoryRate unit:perMinute];
    if (@available(iOS 16.0, *)) [self readings:@"wristTemperature" of:HKQuantityTypeIdentifierAppleSleepingWristTemperature unit:HKUnit.degreeCelsiusUnit];
    [self collect:HKQuantityTypeIdentifierStepCount options:HKStatisticsOptionCumulativeSum from:self.today
        every:[self every:NSCalendarUnitHour count:1]
        row:^NSArray *(HKStatistics *s) { return s.sumQuantity ? @[ms(s.startDate), @([s.sumQuantity doubleValueForUnit:HKUnit.countUnit])] : nil; }
        into:^(NSArray *rows) { self.result[@"stepHours"] = rows; }];
    [self collect:HKQuantityTypeIdentifierHeartRate
        options:HKStatisticsOptionDiscreteAverage | HKStatisticsOptionDiscreteMin | HKStatisticsOptionDiscreteMax from:self.today
        every:[self every:NSCalendarUnitMinute count:HEART_POINT_MINUTES]
        row:^NSArray *(HKStatistics *s) { return [self range:s from:ms(s.startDate) unit:perMinute]; }
        into:^(NSArray *rows) { self.result[@"heartToday"] = rows; }];
    [self readSleep];
    [self readWorkouts];
    [self readUnits];

    dispatch_group_notify(self.group, self.queue, ^{
        self.result[@"readAtMs"] = ms(self.now);
        self.result[@"daily"] = self.daily;
        self.result[@"latest"] = self.latest;
        // Locked half way through is locked; one kind failing leaves the rest worth showing.
        BOOL failed = [self.failure isEqualToString:ERROR_LOCKED] || (self.failure && !self.answered);
        NSData *data = failed ? nil : [NSJSONSerialization dataWithJSONObject:self.result options:0 error:nil];
        NSString *json = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"";
        NSString *error = failed ? self.failure : data ? @"" : @"Health could not be read";
        dispatch_async(dispatch_get_main_queue(), ^{ completion(json, error); });
    });
}

/** The units the wearer's Health app shows. */
- (void)readUnits {
    NSMutableDictionary<NSString *, HKQuantityType *> *kinds = [@{
        @"distance": [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierDistanceWalkingRunning],
        @"energy": [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierActiveEnergyBurned]
    } mutableCopy];
    if (@available(iOS 16.0, *)) kinds[@"temperature"] = [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierAppleSleepingWristTemperature];
    dispatch_group_enter(self.group);
    [self.store preferredUnitsForQuantityTypes:[NSSet setWithArray:kinds.allValues]
        completion:^(NSDictionary<HKQuantityType *, HKUnit *> *units, NSError *error) {
            NSMutableDictionary *names = [NSMutableDictionary new];
            [kinds enumerateKeysAndObjectsUsingBlock:^(NSString *name, HKQuantityType *type, BOOL *stop) {
                if (units[type]) names[name] = units[type].unitString;
            }];
            // Without an answer the defaults do, so this is never a failure.
            dispatch_async(self.queue, ^{
                self.result[@"units"] = names;
                dispatch_group_leave(self.group);
            });
        }];
}
@end

@implementation FaceclawHealth
+ (instancetype)shared {
    static FaceclawHealth *instance;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ instance = [FaceclawHealth new]; });
    return instance;
}

- (instancetype)init {
    if ((self = [super init])) {
        _queue = dispatch_queue_create("com.faceclaw.health", DISPATCH_QUEUE_SERIAL);
        if (HKHealthStore.isHealthDataAvailable) _store = [HKHealthStore new];
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:self selector:@selector(changed) name:UIApplicationProtectedDataDidBecomeAvailable object:nil];
        [center addObserver:self selector:@selector(opened) name:UIApplicationDidBecomeActiveNotification object:nil];
    }
    return self;
}

- (void)changed {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.changeHandler) self.changeHandler();
    });
}

- (NSSet<HKObjectType *> *)readTypes {
    NSMutableSet<HKObjectType *> *types = [NSMutableSet setWithArray:@[
        HKObjectType.activitySummaryType, HKObjectType.workoutType,
        [HKObjectType categoryTypeForIdentifier:HKCategoryTypeIdentifierSleepAnalysis]
    ]];
    NSMutableArray<HKQuantityTypeIdentifier> *identifiers = [@[
        HKQuantityTypeIdentifierHeartRate, HKQuantityTypeIdentifierRestingHeartRate, HKQuantityTypeIdentifierHeartRateVariabilitySDNN,
        HKQuantityTypeIdentifierStepCount, HKQuantityTypeIdentifierDistanceWalkingRunning, HKQuantityTypeIdentifierFlightsClimbed,
        HKQuantityTypeIdentifierActiveEnergyBurned, HKQuantityTypeIdentifierOxygenSaturation, HKQuantityTypeIdentifierRespiratoryRate
    ] mutableCopy];
    if (@available(iOS 16.0, *)) [identifiers addObject:HKQuantityTypeIdentifierAppleSleepingWristTemperature];
    for (HKQuantityTypeIdentifier identifier in identifiers) {
        HKQuantityType *type = [HKObjectType quantityTypeForIdentifier:identifier];
        if (type) [types addObject:type];
    }
    return types;
}

/** HealthKit throws, rather than fails, when the app may not say why it asks. */
- (BOOL)supported {
    return self.store && [NSBundle.mainBundle objectForInfoDictionaryKey:USAGE_KEY];
}

- (void)accessState:(void (^)(NSString *))completion {
    void (^answer)(NSString *) = ^(NSString *state) { dispatch_async(dispatch_get_main_queue(), ^{ completion(state); }); };
    if (!self.supported) { answer(STATE_UNSUPPORTED); return; }
    @try {
        [self.store getRequestStatusForAuthorizationToShareTypes:[NSSet set] readTypes:self.readTypes
            completion:^(HKAuthorizationRequestStatus status, NSError *error) {
                if (error.code == HKErrorDatabaseInaccessible && [error.domain isEqualToString:HKErrorDomain]) answer(ERROR_LOCKED);
                // An app signed without the Health entitlement gets an error here.
                else if (error) { NSLog(@"FaceclawHealth: %@", ErrorLabel(error)); answer(STATE_UNSUPPORTED); }
                else answer(status == HKAuthorizationRequestStatusShouldRequest ? STATE_ASK : STATE_ASKED);
            }];
    } @catch (NSException *exception) {
        NSLog(@"FaceclawHealth: %@", exception.name);
        answer(STATE_UNSUPPORTED);
    }
}

- (BOOL)requestAccess:(void (^)(NSString *))completion {
    self.waitingRequest = completion;
    if (UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return NO;
    [self opened];
    return YES;
}

- (void)cancelRequest { self.waitingRequest = nil; }

/** The app is on the phone's screen, where the sheet can show. */
- (void)opened {
    void (^completion)(NSString *) = self.waitingRequest;
    self.waitingRequest = nil;
    if (!completion) return;
    if (!self.supported) { completion(STATE_UNSUPPORTED); return; }
    @try {
        [self.store requestAuthorizationToShareTypes:nil readTypes:self.readTypes completion:^(BOOL success, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{ completion(success ? @"" : ErrorLabel(error)); });
        }];
    } @catch (NSException *exception) {
        completion(exception.name);
    }
}

- (void)setWatching:(BOOL)watching {
    if (!self.supported || watching == (self.observers != nil)) return;
    if (!watching) {
        for (HKQuery *query in self.observers) [self.store stopQuery:query];
        self.observers = nil;
        return;
    }
    NSMutableArray<HKQuery *> *observers = [NSMutableArray new];
    __weak FaceclawHealth *weakSelf = self;
    for (HKObjectType *type in self.readTypes) {
        if (![type isKindOfClass:HKSampleType.class]) continue;
        HKObserverQuery *query = [[HKObserverQuery alloc] initWithSampleType:(HKSampleType *)type predicate:nil
            updateHandler:^(HKObserverQuery *q, HKObserverQueryCompletionHandler done, NSError *error) {
                if (!error) [weakSelf changed];
                if (done) done();
            }];
        [observers addObject:query];
        [self.store executeQuery:query];
    }
    self.observers = observers;
}

- (void)readDays:(NSInteger)days completion:(void (^)(NSString *, NSString *))completion {
    if (!self.supported || days < 1) {
        dispatch_async(dispatch_get_main_queue(), ^{ completion(@"", STATE_UNSUPPORTED); });
        return;
    }
    FaceclawHealthRead *read = [FaceclawHealthRead new];
    read.store = self.store;
    read.queue = self.queue;
    [read start:days completion:completion];
}
@end
