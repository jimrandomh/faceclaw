#import "FaceclawWatchRadio.h"
#import <CommonCrypto/CommonCrypto.h>
#import <CoreBluetooth/CoreBluetooth.h>
#import <Security/Security.h>

// Keep in sync with apple-watch/Faceclaw/PhoneRadio.swift; wear/PROTOCOL.md describes the frame.
static NSString *const kService = @"8B1D2C5E-6F0A-4E57-9C39-2F6A7D10FC01";
static NSString *const kInput = @"8B1D2C5E-6F0A-4E57-9C39-2F6A7D10FC02";
static const NSUInteger kKeyLength = 32;
static const NSUInteger kCounterLength = 8;
static const NSUInteger kMacLength = 16;
static const NSUInteger kHeadLength = 1 + kCounterLength;
/** The frame that only says the link works; its message has an empty path. */
static const uint8_t kHello = 0;
/** The counter is the watch's clock (ms), which follows the phone's; a frame older than this was held back by someone. */
static const int64_t kMaxAgeMs = 5000;

static NSString *PathForCode(uint8_t code) {
    switch (code) {
        case kHello: return @"";
        case 1: return @"/faceclaw/input";
        case 2: return @"/faceclaw/press";
        case 3: return @"/faceclaw/command";
        default: return nil;
    }
}

@interface FaceclawWatchRadio () <CBPeripheralManagerDelegate>
@property(nonatomic, copy) void (^handler)(NSString *, NSString *);
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, strong, nullable) CBPeripheralManager *manager;
@property(nonatomic) BOOL active;
@property(nonatomic) BOOL published;
/** Guarded by self: heardElsewhere comes from another thread. */
@property(nonatomic) uint64_t lastCounter;
/** The watch, once it has proved to be it. */
@property(nonatomic, strong, nullable) CBCentral *watch;
@end

@implementation FaceclawWatchRadio

- (instancetype)initWithHandler:(void (^)(NSString *, NSString *))handler {
    if ((self = [super init])) {
        _handler = [handler copy];
        _queue = dispatch_queue_create("com.faceclaw.watch.radio",
            dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
        NSMutableData *key = [NSMutableData dataWithLength:kKeyLength];
        if (SecRandomCopyBytes(kSecRandomDefault, kKeyLength, key.mutableBytes) != errSecSuccess) return nil;
        _key = key;
    }
    return self;
}

- (void)setActive:(BOOL)active {
    dispatch_async(self.queue, ^{
        self->_active = active;
        if (active && !self.manager) {
            self.manager = [[CBPeripheralManager alloc] initWithDelegate:self queue:self.queue
                options:@{CBPeripheralManagerOptionShowPowerAlertKey: @NO}];
        }
        [self advertise];
    });
}

- (void)advertise {
    if (self.manager.state != CBManagerStatePoweredOn) return;
    if (!self.active || self.watch) {
        [self.manager stopAdvertising];
        return;
    }
    if (!self.published) {
        self.published = YES;
        CBMutableCharacteristic *input = [[CBMutableCharacteristic alloc] initWithType:[CBUUID UUIDWithString:kInput]
            // Notify only so that the watch's leaving is noticed; nothing is ever sent.
            properties:CBCharacteristicPropertyWriteWithoutResponse | CBCharacteristicPropertyNotify
            value:nil permissions:CBAttributePermissionsWriteable];
        CBMutableService *service = [[CBMutableService alloc] initWithType:[CBUUID UUIDWithString:kService] primary:YES];
        service.characteristics = @[input];
        [self.manager addService:service];
        return; // Goes on in didAddService.
    }
    if (!self.manager.isAdvertising) {
        [self.manager startAdvertising:@{CBAdvertisementDataServiceUUIDsKey: @[[CBUUID UUIDWithString:kService]]}];
    }
}

- (NSArray<NSString *> *)openFrame:(NSData *)frame {
    if (frame.length < kHeadLength + kMacLength) return nil;
    const uint8_t *bytes = frame.bytes;
    NSUInteger bodyAt = kHeadLength + kMacLength;
    NSMutableData *signedPart = [NSMutableData dataWithBytes:bytes length:kHeadLength];
    [signedPart appendBytes:bytes + bodyAt length:frame.length - bodyAt];
    uint8_t mac[CC_SHA256_DIGEST_LENGTH];
    CCHmac(kCCHmacAlgSHA256, self.key.bytes, self.key.length, signedPart.bytes, signedPart.length, mac);
    uint8_t difference = 0;
    for (NSUInteger i = 0; i < kMacLength; i++) difference |= mac[i] ^ bytes[kHeadLength + i];
    if (difference != 0) return nil;
    uint64_t counter = 0;
    for (NSUInteger i = 0; i < kCounterLength; i++) counter = counter << 8 | bytes[1 + i];
    NSString *path = PathForCode(bytes[0]);
    NSString *json = [[NSString alloc] initWithBytes:bytes + bodyAt length:frame.length - bodyAt encoding:NSUTF8StringEncoding];
    if (!path || !json) return nil;
    int64_t age = (int64_t)(NSDate.date.timeIntervalSince1970 * 1000) - (int64_t)counter;
    if (age > kMaxAgeMs) return nil;
    @synchronized (self) {
        if (counter <= self.lastCounter) return nil;
        self.lastCounter = counter;
    }
    return @[path, json];
}

- (void)heardElsewhere:(uint64_t)counter {
    @synchronized (self) {
        self.lastCounter = MAX(self.lastCounter, counter);
    }
}

#pragma mark - CBPeripheralManagerDelegate

- (void)peripheralManagerDidUpdateState:(CBPeripheralManager *)manager {
    if (manager.state != CBManagerStatePoweredOn) {
        // The system forgets the service along with the connections.
        self.published = NO;
        self.watch = nil;
        return;
    }
    [self advertise];
}

- (void)peripheralManager:(CBPeripheralManager *)manager didAddService:(CBService *)service error:(NSError *)error {
    if (error) {
        NSLog(@"[FaceclawWatch] radio service refused: %@", error);
        return;
    }
    [self advertise];
}

- (void)peripheralManager:(CBPeripheralManager *)manager central:(CBCentral *)central didUnsubscribeFromCharacteristic:(CBCharacteristic *)characteristic {
    if (![central.identifier isEqual:self.watch.identifier]) return;
    self.watch = nil;
    [self advertise];
}

- (void)peripheralManager:(CBPeripheralManager *)manager didReceiveWriteRequests:(NSArray<CBATTRequest *> *)requests {
    if (!self.active) return; // The watch hasn't heard yet.
    for (CBATTRequest *request in requests) {
        NSArray<NSString *> *message = request.offset == 0 && request.value ? [self openFrame:request.value] : nil;
        if (!message) continue;
        if (![request.central.identifier isEqual:self.watch.identifier]) {
            self.watch = request.central;
            [manager setDesiredConnectionLatency:CBPeripheralManagerConnectionLatencyLow forCentral:request.central];
            [self advertise];
        }
        if (message[0].length > 0) self.handler(message[0], message[1]);
    }
}

@end
