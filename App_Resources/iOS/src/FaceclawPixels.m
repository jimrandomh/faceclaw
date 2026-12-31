#import "FaceclawPixels.h"

static const uint32_t kFnvOffset = 2166136261u, kFnvPrime = 16777619u;
/** pixel-ops.ts's IMAGE_INK, and the glyph coverage levels in a row of its shades. */
enum { kImageInk = -1, kCoverageLevels = 16 };

/** One DrawBatch record, field for field. */
typedef struct { int32_t offset, width, height, left, top, ink; } FaceclawDrawRecord;

@implementation FaceclawPixels
+ (uint32_t)hash:(const void *)bytes length:(NSInteger)length {
    const uint8_t *src = bytes;
    uint32_t hash = kFnvOffset;
    NSInteger i = 0;
    for (; i + 4 <= length; i += 4) {
        uint32_t word;
        memcpy(&word, src + i, sizeof word);
        hash = (hash ^ word) * kFnvPrime;
    }
    for (; i < length; i++) hash = (hash ^ src[i]) * kFnvPrime;
    return hash;
}
+ (void)bounds:(const void *)pixels width:(NSInteger)width height:(NSInteger)height into:(void *)rect {
    const uint8_t *src = pixels;
    NSInteger left = width, right = -1, top = height, bottom = -1;
    for (NSInteger y = 0; y < height; y++) {
        const uint8_t *row = src + y * width;
        uint8_t ink = 0;
        for (NSInteger x = 0; x < width; x++) ink |= row[x];
        if (!ink) continue;
        if (top == height) top = y;
        bottom = y;
        for (NSInteger x = 0; x < left; x++) if (row[x]) left = x;
        for (NSInteger x = width - 1; x > right; x--) if (row[x]) right = x;
    }
    int32_t found[4] = { 0 };
    if (bottom >= 0) {
        found[0] = (int32_t)left; found[1] = (int32_t)top;
        found[2] = (int32_t)(right - left + 1); found[3] = (int32_t)(bottom - top + 1);
    }
    memcpy(rect, found, sizeof found);
}
+ (void)blend:(const void *)source from:(NSInteger)from stride:(NSInteger)sourceStride
         into:(void *)target at:(NSInteger)at stride:(NSInteger)targetStride width:(NSInteger)width height:(NSInteger)height {
    for (NSInteger y = 0; y < height; y++) {
        const uint8_t *src = (const uint8_t *)source + from + y * sourceStride;
        uint8_t *dst = (uint8_t *)target + at + y * targetStride;
        for (NSInteger x = 0; x < width; x++) dst[x] = src[x] ? src[x] : dst[x];
    }
}
+ (void)draw:(const void *)records count:(NSInteger)count store:(const void *)store shades:(const void *)shades
        into:(void *)pixels width:(NSInteger)width height:(NSInteger)height {
    const FaceclawDrawRecord *record = records;
    for (NSInteger i = 0; i < count; i++, record++) {
        const uint8_t *src = (const uint8_t *)store + record->offset;
        const uint8_t *shade = record->ink == kImageInk ? NULL : (const uint8_t *)shades + record->ink * kCoverageLevels;
        NSInteger left = record->left, top = record->top;
        NSInteger firstCol = MAX(0, -left), endCol = MIN(record->width, width - left);
        NSInteger firstRow = MAX(0, -top), endRow = MIN(record->height, height - top);
        for (NSInteger row = firstRow; row < endRow; row++) {
            const uint8_t *from = src + row * record->width;
            uint8_t *to = (uint8_t *)pixels + (top + row) * width + left;
            for (NSInteger col = firstCol; col < endCol; col++) {
                if (from[col]) to[col] = shade ? shade[from[col] % kCoverageLevels] : from[col];
            }
        }
    }
}
@end
