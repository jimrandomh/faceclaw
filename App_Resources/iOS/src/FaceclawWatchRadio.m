#import "FaceclawWatchRadio.h"
#import <CommonCrypto/CommonCrypto.h>
#import <CoreBluetooth/CoreBluetooth.h>
#import <Security/Security.h>

// Keep in sync with apple-watch/Faceclaw/PhoneRadio.swift; wear/PROTOCOL.md describes the frame.
static const NSUInteger kKeyLength = 32;
static const NSUInteger kUuidLength = 16;
static const NSUInteger kIvLength = kCCBlockSizeAES128;
static const NSUInteger kMacLength = 16;
static const NSUInteger kCounterLength = 8;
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

static NSData *Hmac(NSData *key, NSData *message) {
    NSMutableData *mac = [NSMutableData dataWithLength:CC_SHA256_DIGEST_LENGTH];
    CCHmac(kCCHmacAlgSHA256, key.bytes, key.length, message.bytes, message.length, mac.mutableBytes);
    return mac;
}

/** The link's key never does two jobs itself: each has one made from it. */
static NSData *Derive(NSData *key, NSString *purpose) {
    return Hmac(key, [purpose dataUsingEncoding:NSUTF8StringEncoding]);
}

static CBUUID *DeriveUuid(NSData *key, NSString *purpose) {
    return [CBUUID UUIDWithData:[Derive(key, purpose) subdataWithRange:NSMakeRange(0, kUuidLength)]];
}

static NSData *Decrypt(NSData *sealed, NSData *key, NSData *iv) {
    CCCryptorRef cryptor = NULL;
    if (CCCryptorCreateWithMode(kCCDecrypt, kCCModeCTR, kCCAlgorithmAES, ccNoPadding, iv.bytes, key.bytes, key.length, NULL, 0, 0, 0, &cryptor)
        != kCCSuccess) return nil;
    NSMutableData *plain = [NSMutableData dataWithLength:sealed.length];
    size_t moved = 0;
    CCCryptorStatus status = CCCryptorUpdate(cryptor, sealed.bytes, sealed.length, plain.mutableBytes, plain.length, &moved);
    CCCryptorRelease(cryptor);
    return status == kCCSuccess && moved == sealed.length ? plain : nil;
}

@interface FaceclawWatchRadio () <CBPeripheralManagerDelegate>
@property(nonatomic, copy) void (^handler)(NSString *, NSString *);
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, strong) NSData *encryptingKey;
@property(nonatomic, strong) NSData *signingKey;
@property(nonatomic, strong) CBUUID *serviceUuid;
@property(nonatomic, strong) CBUUID *inputUuid;
@property(nonatomic, strong, nullable) CBPeripheralManager *manager;
@property(nonatomic) BOOL active;
@property(nonatomic) BOOL findable;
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
        _encryptingKey = Derive(key, @"encrypt");
        _signingKey = Derive(key, @"sign");
        _serviceUuid = DeriveUuid(key, @"service");
        _inputUuid = DeriveUuid(key, @"input");
    }
    return self;
}

- (NSString *)service {
    return self.serviceUuid.UUIDString;
}

- (void)setActive:(BOOL)active findable:(BOOL)findable {
    dispatch_async(self.queue, ^{
        self.active = active;
        self.findable = findable;
        if (findable && !self.manager) {
            self.manager = [[CBPeripheralManager alloc] initWithDelegate:self queue:self.queue
                options:@{CBPeripheralManagerOptionShowPowerAlertKey: @NO}];
        }
        [self advertise];
    });
}

- (void)advertise {
    if (self.manager.state != CBManagerStatePoweredOn) return;
    if (!self.findable || self.watch) {
        [self.manager stopAdvertising];
        return;
    }
    if (!self.published) {
        self.published = YES;
        CBMutableCharacteristic *input = [[CBMutableCharacteristic alloc] initWithType:self.inputUuid
            // Notify only so that the watch's leaving is noticed; nothing is ever sent.
            properties:CBCharacteristicPropertyWriteWithoutResponse | CBCharacteristicPropertyNotify
            value:nil permissions:CBAttributePermissionsWriteable];
        CBMutableService *service = [[CBMutableService alloc] initWithType:self.serviceUuid primary:YES];
        service.characteristics = @[input];
        [self.manager addService:service];
        return; // Goes on in didAddService.
    }
    if (!self.manager.isAdvertising) {
        [self.manager startAdvertising:@{CBAdvertisementDataServiceUUIDsKey: @[self.serviceUuid]}];
    }
}

- (NSArray<NSString *> *)openFrame:(NSData *)frame {
    NSUInteger sealedAt = kIvLength + kMacLength;
    if (frame.length < sealedAt + kHeadLength) return nil;
    NSData *iv = [frame subdataWithRange:NSMakeRange(0, kIvLength)];
    NSData *sealed = [frame subdataWithRange:NSMakeRange(sealedAt, frame.length - sealedAt)];
    NSMutableData *signedPart = [iv mutableCopy];
    [signedPart appendData:sealed];
    NSData *signature = Hmac(self.signingKey, signedPart);
    const uint8_t *mac = signature.bytes, *sent = (const uint8_t *)frame.bytes + kIvLength;
    uint8_t difference = 0;
    for (NSUInteger i = 0; i < kMacLength; i++) difference |= mac[i] ^ sent[i];
    if (difference != 0) return nil;
    NSData *plain = Decrypt(sealed, self.encryptingKey, iv);
    if (!plain) return nil;
    const uint8_t *bytes = plain.bytes;
    uint64_t counter = 0;
    for (NSUInteger i = 0; i < kCounterLength; i++) counter = counter << 8 | bytes[1 + i];
    NSString *path = PathForCode(bytes[0]);
    NSString *json = [[NSString alloc] initWithBytes:bytes + kHeadLength length:plain.length - kHeadLength encoding:NSUTF8StringEncoding];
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
