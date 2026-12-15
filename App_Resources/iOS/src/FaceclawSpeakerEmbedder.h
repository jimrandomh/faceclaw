#import <Foundation/Foundation.h>
/** Speaker voice-prints from the sherpa-onnx speaker model (the same model Android loads through its Java API).
 * One process-wide instance: the model is 28 MB and takes seconds to load, so every capture shares it. */
@interface FaceclawSpeakerEmbedder : NSObject
/** Loads the model at `path` (a no-op when it is already loaded). Returns whether it is ready. */
+ (BOOL)loadModelAtPath:(NSString *)path;
/** The L2-normalized voice-print of 16 kHz mono PCM16LE audio as float32 little-endian bytes, or nil when the
 * model is not loaded or the audio is under half a second. Blocking, a few tens of milliseconds: not for the main thread. */
+ (NSData *)embedPcm16:(NSData *)pcm;
+ (void)unload;
@end
