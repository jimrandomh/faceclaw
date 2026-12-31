// Opens frames made by the watch's PhoneRadio.swift (native/apple-watch-radio/main.swift) with the phone's end of the link.
#import "FaceclawWatchRadio.h"

static int failures = 0;
static void Check(BOOL ok, NSString *what) {
    if (!ok) { failures++; NSLog(@"FAILED: %@", what); }
}

static NSData *Run(NSString *tool, NSArray<NSString *> *arguments) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:tool];
    task.arguments = arguments;
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    [task launchAndReturnError:nil];
    NSData *out = [pipe.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    return out;
}

static NSData *MakeFrame(NSString *tool, NSData *key, NSString *code, NSString *counter, NSString *json) {
    NSData *out = Run(tool, @[[key base64EncodedStringWithOptions:0], code, counter, json]);
    return [[NSData alloc] initWithBase64EncodedData:out options:NSDataBase64DecodingIgnoreUnknownCharacters];
}

/** What opens, without the spaces that fill it up. */
static NSArray<NSString *> *Open(FaceclawWatchRadio *radio, NSData *frame) {
    NSArray<NSString *> *message = [radio openFrame:frame];
    return message ? @[message[0], [message[1] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet]] : nil;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *tool = @(argv[1]);
        FaceclawWatchRadio *radio = [[FaceclawWatchRadio alloc] initWithHandler:^(NSString *path, NSString *json) {}];
        FaceclawWatchRadio *other = [[FaceclawWatchRadio alloc] initWithHandler:^(NSString *path, NSString *json) {}];
        Check(radio.key.length == 32 && ![radio.key isEqual:other.key], @"each has a key of its own");

        NSString *found = [[NSString alloc] initWithData:Run(tool, @[[radio.key base64EncodedStringWithOptions:0]]) encoding:NSUTF8StringEncoding];
        Check([found hasPrefix:radio.service] && ![radio.service isEqual:other.service], @"the watch looks for this phone, by a name of this launch only");

        long long now = (long long)(NSDate.date.timeIntervalSince1970 * 1000);
        NSString *(^at)(long long) = ^(long long offset) { return [NSString stringWithFormat:@"%lld", now + offset]; };
        NSString *json = @"{\"gesture\":\"swipe-up\",\"→\":1}";
        NSData *frame = MakeFrame(tool, radio.key, @"1", at(0), json);
        NSData *again = MakeFrame(tool, radio.key, @"1", at(0), json), *longer = MakeFrame(tool, radio.key, @"1", at(0), @"{\"gesture\":\"short-then-long-press\"}");
        Check(![frame isEqual:again], @"the same message never looks the same twice");
        Check(frame.length == longer.length, @"nor does its length tell which it is");
        Check([frame rangeOfData:[@"swipe" dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, frame.length)].location == NSNotFound,
              @"what it says can't be read");
        Check([other openFrame:frame] == nil, @"another key opens nothing");
        for (NSUInteger i = 0; i < frame.length; i++) {
            NSMutableData *bad = [frame mutableCopy];
            ((uint8_t *)bad.mutableBytes)[i] ^= 1;
            Check([radio openFrame:bad] == nil, [NSString stringWithFormat:@"byte %lu changed", (unsigned long)i]);
        }
        for (NSUInteger length = 0; length < frame.length; length++) {
            Check([radio openFrame:[frame subdataWithRange:NSMakeRange(0, length)]] == nil, @"cut short");
        }
        Check([Open(radio, frame) isEqual:(@[@"/faceclaw/input", json])], @"the watch's frame opens");
        Check([radio openFrame:frame] == nil, @"but once");
        Check([radio openFrame:MakeFrame(tool, radio.key, @"1", at(-1), json)] == nil, @"an older one doesn't");
        Check([Open(radio, MakeFrame(tool, radio.key, @"2", at(1), @"{}")) isEqual:(@[@"/faceclaw/press", @"{}"])], @"press");
        Check([Open(radio, MakeFrame(tool, radio.key, @"3", at(2), @"{}")) isEqual:(@[@"/faceclaw/command", @"{}"])], @"command");
        Check([Open(radio, MakeFrame(tool, radio.key, @"0", at(3), @"{}")) isEqual:(@[@"", @"{}"])], @"hello");
        Check([radio openFrame:MakeFrame(tool, radio.key, @"9", at(4), @"{}")] == nil, @"an unknown code");

        // A phone that isn't ours caught these; the real one got them, or later ones, over WatchConnectivity.
        NSData *caught = MakeFrame(tool, radio.key, @"1", at(10), json), *caughtLater = MakeFrame(tool, radio.key, @"1", at(11), json);
        [radio heardElsewhere:now + 11];
        Check([radio openFrame:caught] == nil && [radio openFrame:caughtLater] == nil, @"nothing heard elsewhere opens again");
        [radio heardElsewhere:now + 5];
        Check([radio openFrame:caught] == nil, @"an older one heard late doesn't lower the bar");
        Check([radio openFrame:MakeFrame(tool, radio.key, @"1", at(12), json)] != nil, @"the next one opens");
        Check([other openFrame:MakeFrame(tool, other.key, @"1", at(-6000), json)] == nil, @"one held back doesn't, though the phone never had it");
        Check([other openFrame:MakeFrame(tool, other.key, @"1", at(-2000), json)] != nil, @"a slow one does");
    }
    if (failures) return 1;
    puts("watch radio: all checks passed");
    return 0;
}
