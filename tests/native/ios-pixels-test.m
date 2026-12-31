#import <Foundation/Foundation.h>
#import "FaceclawPixels.h"
#include <assert.h>

// Replays the cases tests/ios-pixels-native.cjs wrote, in the order it wrote their fields.
static const uint8_t *at;
static int32_t number(void) { int32_t value; memcpy(&value, at, sizeof value); at += sizeof value; return value; }
/** A copy of its own, so that the sanitizer sees any access outside it. */
static NSMutableData *bytes(void) {
    int32_t length = number();
    NSMutableData *data = [NSMutableData dataWithBytes:at length:length];
    at += length;
    return data;
}

int main(int argc, const char **argv) { @autoreleasepool {
    NSData *cases = [NSData dataWithContentsOfFile:[NSString stringWithUTF8String:argv[1]]];
    const uint8_t *end = (const uint8_t *)cases.bytes + cases.length;
    int counts[4] = { 0 };
    for (at = cases.bytes; at < end;) @autoreleasepool {
        int32_t method = number();
        counts[method]++;
        NSMutableData *first = bytes();
        if (method == 0) {
            int32_t length = number();
            uint32_t hash = [FaceclawPixels hash:first.bytes length:length];
            assert(hash == (uint32_t)number());
        } else if (method == 1) {
            int32_t width = number(), height = number(), rect[4];
            [FaceclawPixels bounds:first.bytes width:width height:height into:rect];
            assert([bytes() isEqualToData:[NSData dataWithBytes:rect length:sizeof rect]]);
        } else if (method == 2) {
            int32_t from = number(), sourceStride = number();
            NSMutableData *target = bytes();
            int32_t to = number(), targetStride = number(), width = number(), height = number();
            [FaceclawPixels blend:first.bytes from:from stride:sourceStride into:target.mutableBytes at:to stride:targetStride width:width height:height];
            assert([bytes() isEqualToData:target]);
        } else {
            int32_t count = number();
            NSMutableData *store = bytes(), *shades = bytes(), *pixels = bytes();
            int32_t width = number(), height = number();
            [FaceclawPixels draw:first.bytes count:count store:store.bytes shades:shades.bytes into:pixels.mutableBytes width:width height:height];
            assert([bytes() isEqualToData:pixels]);
        }
    }
    for (int method = 0; method < 4; method++) assert(counts[method] > 0);
    printf("FaceclawPixels: %d hashes, %d bounds, %d blends and %d draws match\n", counts[0], counts[1], counts[2], counts[3]);
} return 0; }
