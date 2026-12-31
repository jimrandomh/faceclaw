// Prints the frame that the watch would send, in base64, or without a code what it looks for. Arguments: key (base64), code, counter, json.
import Foundation

let arguments = CommandLine.arguments
let keys = PhoneRadio.Keys(Data(base64Encoded: arguments[1])!)
if arguments.count == 2 {
    print(keys.service.uuidString)
} else {
    print(PhoneRadio.frame(code: UInt8(arguments[2])!, counter: Int64(arguments[3])!, json: arguments[4], keys: keys)!.base64EncodedString())
}
