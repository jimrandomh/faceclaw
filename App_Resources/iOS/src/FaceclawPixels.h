#import <Foundation/Foundation.h>

/**
 * The pixel loops of app/graphics/pixel-ops.ts, which explains them. iOS interprets JavaScript, where
 * one pass over a screen costs milliseconds. Each method must match its TypeScript twin byte for byte.
 */
@interface FaceclawPixels : NSObject
+ (uint32_t)hash:(const void *)bytes length:(NSInteger)length;
/** Writes left, top, width, height as int32; the width is 0 when every pixel is. */
+ (void)bounds:(const void *)pixels width:(NSInteger)width height:(NSInteger)height into:(void *)rect;
/** Copies the non-zero pixels of a rect that lies within both images. */
+ (void)blend:(const void *)source from:(NSInteger)from stride:(NSInteger)sourceStride
         into:(void *)target at:(NSInteger)at stride:(NSInteger)targetStride width:(NSInteger)width height:(NSInteger)height;
/** Draws `count` records of pixel-ops.ts's DrawBatch, in order, clipped to the image. */
+ (void)draw:(const void *)records count:(NSInteger)count store:(const void *)store shades:(const void *)shades
        into:(void *)pixels width:(NSInteger)width height:(NSInteger)height;
@end
