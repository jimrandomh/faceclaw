/** Changing one unit into another by voice: "5 feet in cm". */
import { DIVIDE, MINUS, OPEN, CLOSE, PLUS, TIMES, type SumText } from "./sum";

/** `size` is what one of it measures in its kind's base unit, as decimal digits. */
type Unit = { kind: string; size: string; symbol: string; names: string };

const UNITS: readonly Unit[] = [
  { kind: "length", size: "0.001", symbol: "mm", names: "mm millimeter millimeters millimetre millimetres" },
  { kind: "length", size: "0.01", symbol: "cm", names: "cm centimeter centimeters centimetre centimetres" },
  { kind: "length", size: "1", symbol: "m", names: "m meter meters metre metres" },
  { kind: "length", size: "1000", symbol: "km", names: "km kilometer kilometers kilometre kilometres" },
  { kind: "length", size: "0.0254", symbol: "in", names: "inch inches" },
  { kind: "length", size: "0.3048", symbol: "ft", names: "ft foot feet" },
  { kind: "length", size: "0.9144", symbol: "yd", names: "yd yard yards" },
  { kind: "length", size: "1609.344", symbol: "mi", names: "mile miles" },
  { kind: "weight", size: "1", symbol: "g", names: "g gram grams" },
  { kind: "weight", size: "1000", symbol: "kg", names: "kg kilo kilos kilogram kilograms" },
  { kind: "weight", size: "28.349523125", symbol: "oz", names: "oz ounce ounces" },
  { kind: "weight", size: "453.59237", symbol: "lb", names: "lb lbs pound pounds" },
  { kind: "volume", size: "0.001", symbol: "ml", names: "ml milliliter milliliters millilitre millilitres" },
  { kind: "volume", size: "1", symbol: "L", names: "l liter liters litre litres" },
  { kind: "volume", size: "0.2365882365", symbol: "cups", names: "cup cups" },
  { kind: "volume", size: "3.785411784", symbol: "gal", names: "gallon gallons" },
  { kind: "time", size: "1", symbol: "s", names: "second seconds" },
  { kind: "time", size: "60", symbol: "min", names: "min mins minute minutes" },
  { kind: "time", size: "3600", symbol: "h", names: "hour hours" },
  { kind: "time", size: "86400", symbol: "days", names: "day days" },
  { kind: "time", size: "604800", symbol: "weeks", names: "week weeks" },
];

const CELSIUS = "celsius centigrade c";
const FAHRENHEIT = "fahrenheit f";

const isNamed = (names: string, word: string): boolean => names.split(" ").includes(word);
const findUnit = (word: string): Unit | undefined => UNITS.find((unit) => isNamed(unit.names, word));

export type Conversion = { sum: SumText; unit: string };

/** The sum that changes `amount` (itself a sum) from one unit to the other; null if they don't go together. */
function convert(amount: SumText, from: string, to: string): Conversion | null {
  if (isNamed(CELSIUS, from) && isNamed(FAHRENHEIT, to)) return { sum: `${amount}${TIMES}9${DIVIDE}5${PLUS}32`, unit: "°F" };
  if (isNamed(FAHRENHEIT, from) && isNamed(CELSIUS, to)) return { sum: `${OPEN}${amount}${MINUS}32${CLOSE}${TIMES}5${DIVIDE}9`, unit: "°C" };
  const source = findUnit(from), target = findUnit(to);
  if (!source || !target || source.kind !== target.kind) return null;
  return { sum: `${amount}${TIMES}${source.size}${DIVIDE}${target.size}`, unit: ` ${target.symbol}` };
}

const NUMBER = String.raw`(\d+(?:\.\d+)?)`;
/** Said ("minus 40 celsius") or written. */
const SIGNED_NUMBER = `((?:(?:minus|${MINUS}) ?)?${NUMBER.slice(1)}`;
/** "5 feet in cm", "100 degrees fahrenheit to celsius". */
const FORWARD = new RegExp(`^${SIGNED_NUMBER} (?:degrees? )?([a-z]+) (?:in|to|into|as|is how many) (?:degrees? )?([a-z]+)$`);
/** "how many cm in 5 feet". */
const BACKWARD = new RegExp(`^how many ([a-z]+) (?:are |is )?(?:in |there in )?${SIGNED_NUMBER} ([a-z]+)$`);
/** "5 foot 10 in cm", "6 feet 2 inches in cm". */
const FEET_AND_INCHES = new RegExp(`^${NUMBER} (?:foot|feet|ft) ${NUMBER}(?: inch| inches)? (?:in|to|into|as) ([a-z]+)$`);
const INCHES_PER_FOOT = 12;

/** Read a question about units, its numbers already in digits; null when it isn't one. */
export function readConversion(question: string): Conversion | null {
  const amount = (text: string): SumText => text.replace("minus", MINUS).replace(" ", "");
  const tall = FEET_AND_INCHES.exec(question);
  if (tall) return convert(`${OPEN}${tall[1]}${TIMES}${INCHES_PER_FOOT}${PLUS}${tall[2]}${CLOSE}`, "inch", tall[3]!);
  const forward = FORWARD.exec(question);
  if (forward) return convert(amount(forward[1]!), forward[2]!, forward[3]!);
  const backward = BACKWARD.exec(question);
  return backward ? convert(amount(backward[2]!), backward[3]!, backward[1]!) : null;
}
