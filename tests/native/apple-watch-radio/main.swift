// Prints the frame that the watch would send, in base64. Arguments: key (base64), code, counter, json.
import CryptoKit
import Foundation

let arguments = CommandLine.arguments
let key = SymmetricKey(data: Data(base64Encoded: arguments[1])!)
print(PhoneRadio.frame(code: UInt8(arguments[2])!, counter: Int64(arguments[3])!, json: arguments[4], key: key).base64EncodedString())
