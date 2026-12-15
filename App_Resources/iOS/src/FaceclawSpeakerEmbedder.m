#import "FaceclawSpeakerEmbedder.h"
#import <SherpaOnnxC/sherpa-onnx/c-api/c-api.h>
#import <math.h>

static const int32_t kSampleRate = 16000;
/** Under this a voice-print is unreliable (the Android side's VoicePrint.isLongEnoughToEmbed asks the same). */
static const NSUInteger kMinSamples = kSampleRate / 2;

static const SherpaOnnxSpeakerEmbeddingExtractor *gExtractor = NULL;
static NSString *gPath = nil;

@implementation FaceclawSpeakerEmbedder
+ (BOOL)loadModelAtPath:(NSString *)path {
    @synchronized(self) {
        if (gExtractor && [gPath isEqualToString:path]) return YES;
        [self unloadLocked];
        SherpaOnnxSpeakerEmbeddingExtractorConfig config;
        memset(&config, 0, sizeof config);
        config.model = path.fileSystemRepresentation;
        config.num_threads = 1;
        config.debug = 0;
        config.provider = "cpu";
        gExtractor = SherpaOnnxCreateSpeakerEmbeddingExtractor(&config);
        gPath = gExtractor ? [path copy] : nil;
        return gExtractor != NULL;
    }
}
+ (NSData *)embedPcm16:(NSData *)pcm {
    @synchronized(self) {
        if (!gExtractor || pcm.length / sizeof(int16_t) < kMinSamples) return nil;
        NSUInteger count = pcm.length / sizeof(int16_t);
        const int16_t *source = pcm.bytes;
        float *samples = malloc(count * sizeof(float));
        if (!samples) return nil;
        for (NSUInteger i = 0; i < count; i++) samples[i] = source[i] / 32768.0f;
        const SherpaOnnxOnlineStream *stream = SherpaOnnxSpeakerEmbeddingExtractorCreateStream(gExtractor);
        NSData *result = nil;
        if (stream) {
            SherpaOnnxOnlineStreamAcceptWaveform(stream, kSampleRate, samples, (int32_t)count);
            SherpaOnnxOnlineStreamInputFinished(stream);
            if (SherpaOnnxSpeakerEmbeddingExtractorIsReady(gExtractor, stream)) {
                const float *embedding = SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(gExtractor, stream);
                int32_t dim = SherpaOnnxSpeakerEmbeddingExtractorDim(gExtractor);
                if (embedding && dim > 0) {
                    NSMutableData *out = [NSMutableData dataWithLength:(NSUInteger)dim * sizeof(float)];
                    float *normalized = out.mutableBytes;
                    double sum = 0;
                    for (int32_t i = 0; i < dim; i++) sum += (double)embedding[i] * embedding[i];
                    double norm = sqrt(sum);
                    for (int32_t i = 0; i < dim; i++) normalized[i] = norm > 0 ? (float)(embedding[i] / norm) : embedding[i];
                    result = out;
                }
                if (embedding) SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(embedding);
            }
            SherpaOnnxDestroyOnlineStream(stream);
        }
        free(samples);
        return result;
    }
}
+ (void)unload {
    @synchronized(self) { [self unloadLocked]; }
}
+ (void)unloadLocked {
    if (gExtractor) SherpaOnnxDestroySpeakerEmbeddingExtractor(gExtractor);
    gExtractor = NULL; gPath = nil;
}
@end
