#import <Foundation/Foundation.h>
#import "FaceclawSpeakerEmbedder.h"
#include <assert.h>
#include <math.h>
// Run by tests/ios-speaker-native.cjs in an iOS simulator with the real speaker model (argv[1]).
static NSData *tone(double hz, double seconds, double amplitude) {
    NSUInteger n = (NSUInteger)(seconds * 16000);
    NSMutableData *data = [NSMutableData dataWithLength:n * sizeof(int16_t)];
    int16_t *s = data.mutableBytes;
    for (NSUInteger i = 0; i < n; i++) s[i] = (int16_t)(amplitude * sin(2 * M_PI * hz * i / 16000.0) * (0.6 + 0.4 * sin(2 * M_PI * 3 * i / 16000.0)));
    return data;
}
static double dot(NSData *a, NSData *b) {
    const float *x = a.bytes, *y = b.bytes; double sum = 0;
    for (NSUInteger i = 0; i < a.length / 4; i++) sum += (double)x[i] * y[i];
    return sum;
}
int main(int argc, char **argv) { @autoreleasepool {
    assert(argc > 1);
    assert([FaceclawSpeakerEmbedder embedPcm16:tone(200, 1.5, 8000)] == nil); // no model yet
    assert(![FaceclawSpeakerEmbedder loadModelAtPath:@"/nonexistent.onnx"]);
    assert([FaceclawSpeakerEmbedder loadModelAtPath:[NSString stringWithUTF8String:argv[1]]]);
    assert([FaceclawSpeakerEmbedder loadModelAtPath:[NSString stringWithUTF8String:argv[1]]]); // already loaded
    assert([FaceclawSpeakerEmbedder embedPcm16:tone(200, 0.2, 8000)] == nil);                    // under half a second
    NSData *a = [FaceclawSpeakerEmbedder embedPcm16:tone(200, 1.5, 8000)];
    NSData *again = [FaceclawSpeakerEmbedder embedPcm16:tone(200, 1.5, 8000)];
    NSData *other = [FaceclawSpeakerEmbedder embedPcm16:tone(1100, 1.5, 8000)];
    assert(a.length == 512 * sizeof(float));                  // WeSpeaker CAM++ gives 512 numbers
    assert(fabs(dot(a, a) - 1.0) < 1e-3);                     // L2-normalized
    assert(dot(a, again) > 0.999);                            // the same audio gives the same print
    assert(dot(a, other) < 0.999);                            // different audio does not
    // Alone in the dark for 3 s of 1.5 s windows, one print takes well under half a second.
    NSDate *start = [NSDate date];
    for (int i = 0; i < 4; i++) assert([FaceclawSpeakerEmbedder embedPcm16:tone(200 + i, 1.5, 8000)]);
    NSTimeInterval each = -[start timeIntervalSinceNow] / 4;
    printf("voice-print: %.0f ms per 1.5 s window\n", each * 1000);
    assert(each < 0.5);
    puts("PASS: the speaker model loads, voice-prints are 512 normalized numbers, short audio is refused.");
} return 0; }
