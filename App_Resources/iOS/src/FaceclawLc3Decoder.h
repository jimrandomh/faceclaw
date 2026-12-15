#import <Foundation/Foundation.h>
/** One decoder per capture. Stock G2 packets: 5x40 LC3 bytes, DSP trailer,
 * counter. Output: 800 mono PCM16LE samples at 16 kHz (50 ms).
 */
@interface FaceclawLc3Decoder : NSObject
- (NSData *)decodePacket:(NSData *)packet;
@property(nonatomic, readonly) NSUInteger packets;
@property(nonatomic, readonly) NSUInteger duplicates;
@property(nonatomic, readonly) NSUInteger missing;
@property(nonatomic, readonly) NSUInteger errors;
/** The glasses DSP's reading from the last decoded packet's trailer: direction of arrival in
 * degrees (0 ahead, positive to the right), and signal-strength ratio. Same fields as the
 * Android decoder's lastAngleDegrees and lastSsr (Lc3PacketFramer). */
@property(nonatomic, readonly) NSInteger angleDegrees;
@property(nonatomic, readonly) NSInteger ssr;
@end
