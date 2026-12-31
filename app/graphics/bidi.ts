/**
 * The Unicode bidirectional algorithm (UAX #9): which way each character of a
 * line runs, for text that mixes Persian, Arabic or Hebrew with Latin and
 * numbers. rtl-text.ts lays lines out with it; nothing here runs for text
 * without right-to-left characters (containsRtl).
 */

/** What makes a text need the algorithm: right-to-left letters and controls, incl. the high surrogates of U+10800-10FFF and U+1E800-1EFFF. */
const RTL = /[\u0590-\u08FF\u200F\u202B\u202E\u2067\uFB1D-\uFDFF\uFE70-\uFEFC\uD802\uD803\uD83A\uD83B]/;

/** Whether the text has any right-to-left character. */
export function containsRtl(text: string): boolean {
  return RTL.test(text);
}

// Bidirectional classes, in the order of CLASSES in scripts/build_bidi_classes.py.
const L = 0, R = 1, AL = 2, EN = 3, ES = 4, ET = 5, AN = 6, CS = 7, NSM = 8, BN = 9, B = 10, S = 11, WS = 12, ON = 13,
  LRE = 14, LRO = 15, RLE = 16, RLO = 17, PDF = 18, LRI = 19, RLI = 20, FSI = 21, PDI = 22;

/** The class of every BMP character, as run lengths (base 36) and class letters. Unicode 16.0, from scripts/build_bidi_classes.py. */
const BIDI_CLASS_RUNS =
  "9J1L1K1L1M1KeJ3K1L1M2N3F5N1E1H1E2HaD1H6NqA6NqA4N6J1KqJ1H1N4F4N1A2N1J2N2F2D1N1A3N1D1A5NnA1NvA1NchA2N7AeN2AeN5A9N1AhN34I4A2N8A1N5A2N1A1N32A1N3wA7I74A5N2" +
  "F19I1B1I1B2I1B2I1B9I1cB6G2N1C2F1C1H1C2NbI1cClIaG1F2G3C1I2tC7I1G1N6I2C2I1N4I2CaDnC1IuCtI2hCbIfC17B9I2B4N3B1IoB4I1B9I1B3I1B7I15B5I2B1cC7G9I16CoI1GwI1jA1" +
  "I1A1I4A8I4A1I3A7IaA2ItA1I1mA1I4A6I6A1IkA4IcA2F7A1F2A5I1lA2I3AoInA2I3A1IbA2I1lA1I4A8I4A3IiA4IbA8F1A8I1mA1I2A1I1A6I6AaIbA4IsA1I1pA1IcA3IzA6N1F6N1I3A1I1j" +
  "A1I1A3I5AiIaA4IiA7N2A1I1mA1IfA9IdA4IqA2I1lA2I4A5I7A1IkA4IrA1I20A5I3A6I2hA1I2AbI1F7A8I2qA1I2A9IbA8I20A2IrA1I1A1I1A1I4N1fAeI1A5I1A2I5A1dI8A1I2uA4I1A6I1A" +
  "2I2A2IpA2I4A3IgA4IdA1I2A2I6A1IfA1IjjA3I1cAgN2oA1NhrA1MqA5N36A3ItA2IuAeIiAeI1gA2I1A7I8A1I2AbI7A1F1A3IgArN3I1J1I39A2IyA1I3aA3I4A2I9A1I6A7I6N48AyNnA2I2A3" +
  "I1kA1I1A9I1A1I2A8I6AdI1cA2cI1cA1I1A5I1A1I5A1I14A9IcA2IwA4I2A2I1A3I1kA1I1A2I3A1I1A3I1mA8I2A5I45A3I1AdI1A7I4A1I6A1I3A2I5iA1sIcdA1N1A3NbA3NdA3NdA5NbA3NbM" +
  "3J1A1BoN1M1K1O1Q1S1P1R1H5FfN1HqN1M6J1T1U1V1W6J1D3A6D2E3N1AaD2E4NgA1cF1cI2N1A4N1A2NaA1N1A3N5A6N1A1N1A1N1A1N4A1FbA2N4A5N5A4N2AgN15A3tN1E1F82N1xAqN1A6qNk" +
  "D26AciN1A9fN74AlcN6dA6N4A3I7A7N3jA1I2oAwIe8N1M4N3ApN9A4I2A1N5A2N5A4N2gA2I2N3A1N2iA1N5gA1cN19A3N1cAgNsA3N1eAfNcA4N4nA4N2rA2NvA1N534A1sNh3kA1sN8tA3N2nA4" +
  "I1NaI2NuA2I28A2IeAyN2uA1N3dA1I3A1I4A1IpA2I1A4N4I8A8F1gAcN1wAaIiAiIdA1I12A8IpAbI1aA3I1cA1I2A4I2A2I13A1I1vA6I2A2I2AbI3A1I8A1I1bA1I1fA1I1A3I2A2I5A2I1A1I1" +
  "6A2I8AbI2xA6N39A1I2A1I4A3Ifn1A1B1IaB1E12BdqCiN3jCxNdC3NgIgNgIwN1H1N2H1N1H9N1F2N2E5N2F5N3zC2J2N3F5N1E1H1E2HaD1H6NqA6NqAbN3eA2F3N3FoN";

let runStarts: Uint16Array | null = null;
let runClasses: Uint8Array | null = null;

function decodeRuns(): void {
  const runs = BIDI_CLASS_RUNS.match(/[0-9a-z]+[A-W]/g)!;
  runStarts = new Uint16Array(runs.length);
  runClasses = new Uint8Array(runs.length);
  let start = 0;
  runs.forEach((run, index) => {
    runStarts![index] = start;
    runClasses![index] = run.charCodeAt(run.length - 1) - "A".charCodeAt(0);
    start += parseInt(run.slice(0, -1), 36);
  });
}

function bidiClass(codePoint: number): number {
  if (codePoint > 0xffff) {
    if ((codePoint >= 0x10800 && codePoint <= 0x10fff) || (codePoint >= 0x1e800 && codePoint <= 0x1efff)) return R;
    return codePoint >= 0x1f000 && codePoint <= 0x1fbff ? ON : L; // Emoji and symbols; the rest are letters.
  }
  if (!runStarts) decodeRuns();
  let low = 0;
  let high = runStarts!.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (runStarts![middle]! <= codePoint) low = middle;
    else high = middle - 1;
  }
  return runClasses![low]!;
}

/** Whether the character is written on the one before it: accents, vowel signs. */
export function isMark(codePoint: number): boolean {
  return bidiClass(codePoint) === NSM;
}

const MIRROR_PAIRS = "()[]{}<>«»‹›≤≥≪≫⁅⁆⁽⁾₍₎⟦⟧⟨⟩⟪⟫⦃⦄⦅⦆〈〉《》「」『』【】〔〕〖〗（）［］｛｝＜＞";
/** Pairs of the above that are brackets to rule N0; the others only mirror. */
const NOT_BRACKETS = "<>«»‹›≤≥≪≫＜＞";
/** The older code points of 〈 and 〉, which pair up with the newer ones too. */
const OLD_ANGLE_BRACKETS = new Map([[0x2329, 0x3008], [0x232a, 0x3009]]);
const mirrors = new Map<number, number>([[0x2329, 0x232a], [0x232a, 0x2329]]);
const openers = new Set<number>();
const closers = new Map<number, number>();
{
  const marks = Array.from(MIRROR_PAIRS, (char) => char.codePointAt(0)!);
  for (let i = 0; i < marks.length; i += 2) {
    const open = marks[i]!, close = marks[i + 1]!;
    mirrors.set(open, close).set(close, open);
    if (NOT_BRACKETS.includes(String.fromCodePoint(open))) continue;
    openers.add(open);
    closers.set(close, open);
  }
}

/** The character that shows as this one does in right-to-left text: "(" for ")". */
export function mirrored(codePoint: number): number {
  return mirrors.get(codePoint) ?? codePoint;
}

const MAX_DEPTH = 125;
/** Rule BD16's stack of unmatched opening brackets. */
const MAX_OPEN_BRACKETS = 63;

const isIsolateStart = (type: number) => type === LRI || type === RLI || type === FSI;
/** Characters rule X9 leaves out: they are in the text but take part in nothing. */
const isRemoved = (type: number) => type === BN || (type >= LRE && type <= PDF);
const isNeutral = (type: number) => type === B || type === S || type === WS || type === ON || (type >= LRI && type <= PDI);

/** Rules P2 and P3 over types[from, to): 1 when the first strong character is right-to-left, 0 when left-to-right, null without one. */
function firstStrong(types: ArrayLike<number>, from: number, to: number): 0 | 1 | null {
  let isolates = 0;
  for (let i = from; i < to; i++) {
    const type = types[i]!;
    if (isIsolateStart(type)) isolates++;
    else if (type === PDI) isolates = Math.max(0, isolates - 1);
    else if (isolates === 0) {
      if (type === L) return 0;
      if (type === R || type === AL) return 1;
    }
  }
  return null;
}

/** The base direction of one paragraph (no "\n") by its first strong character: 1 for right-to-left. */
export function baseLevel(codePoints: readonly number[]): 0 | 1 {
  return firstStrong(codePoints.map(bidiClass), 0, codePoints.length) ?? 0;
}

/**
 * The embedding level of each character of a line that is one paragraph: odd
 * runs right to left.
 */
export function bidiLevels(codePoints: readonly number[], base: 0 | 1 = baseLevel(codePoints)): Uint8Array {
  const length = codePoints.length;
  const original = Uint8Array.from(codePoints, bidiClass);
  const types = original.slice();
  const levels = new Uint8Array(length).fill(base);

  // BD9: the isolate each PDI closes.
  const partner = new Int32Array(length).fill(-1);
  const openIsolates: number[] = [];
  for (let i = 0; i < length; i++) {
    if (isIsolateStart(types[i]!)) openIsolates.push(i);
    else if (types[i] === PDI && openIsolates.length) {
      const start = openIsolates.pop()!;
      partner[start] = i;
      partner[i] = start;
    }
  }

  // X1-X8: explicit embeddings, overrides and isolates.
  type Status = { level: number; override: number; isolate: boolean };
  const stack: Status[] = [{ level: base, override: -1, isolate: false }];
  let overflowIsolates = 0, overflowEmbeddings = 0, validIsolates = 0;
  const nextLevel = (level: number, rtl: boolean) => (rtl ? (level + 1) | 1 : (level + 2) & ~1);
  for (let i = 0; i < length; i++) {
    const type = original[i]!;
    const top = stack[stack.length - 1]!;
    if (type === LRE || type === LRO || type === RLE || type === RLO) {
      levels[i] = top.level;
      const level = nextLevel(top.level, type === RLE || type === RLO);
      if (level <= MAX_DEPTH && !overflowIsolates && !overflowEmbeddings) {
        stack.push({ level, override: type === LRO ? L : type === RLO ? R : -1, isolate: false });
      } else if (!overflowIsolates) overflowEmbeddings++;
    } else if (isIsolateStart(type)) {
      levels[i] = top.level;
      if (top.override >= 0) types[i] = top.override;
      const rtl = type === RLI || (type === FSI && firstStrong(original, i + 1, partner[i]! < 0 ? length : partner[i]!) === 1);
      const level = nextLevel(top.level, rtl);
      if (level <= MAX_DEPTH && !overflowIsolates && !overflowEmbeddings) {
        validIsolates++;
        stack.push({ level, override: -1, isolate: true });
      } else overflowIsolates++;
    } else if (type === PDI) {
      if (overflowIsolates) overflowIsolates--;
      else if (validIsolates) {
        overflowEmbeddings = 0;
        while (!stack[stack.length - 1]!.isolate) stack.pop();
        stack.pop();
        validIsolates--;
      }
      const status = stack[stack.length - 1]!;
      levels[i] = status.level;
      if (status.override >= 0) types[i] = status.override;
    } else if (type === PDF) {
      if (!overflowIsolates) {
        if (overflowEmbeddings) overflowEmbeddings--;
        else if (!top.isolate && stack.length > 1) stack.pop();
      }
      levels[i] = top.level;
    } else if (type !== B) {
      levels[i] = top.level;
      if (type !== BN && top.override >= 0) types[i] = top.override;
    }
  }

  // X10: isolating run sequences, each resolved on its own.
  const kept: number[] = [];
  for (let i = 0; i < length; i++) if (!isRemoved(original[i]!)) kept.push(i);
  const runs: number[][] = [];
  const runStartingAt = new Map<number, number[]>();
  for (const index of kept) {
    const run = runs[runs.length - 1];
    if (run && levels[run[0]!] === levels[index]) run.push(index);
    else {
      runs.push([index]);
      runStartingAt.set(index, runs[runs.length - 1]!);
    }
  }
  const place = new Map(kept.map((index, position) => [index, position]));
  const explicit = levels.slice(); // resolveSequence writes over levels.
  for (const run of runs) {
    if (original[run[0]!] === PDI && partner[run[0]!]! >= 0) continue; // Goes on from its isolate's run.
    const sequence: number[] = [];
    for (let part: number[] | undefined = run; part;) {
      sequence.push(...part);
      const last: number = part[part.length - 1]!;
      part = isIsolateStart(original[last]!) && partner[last]! >= 0 ? runStartingAt.get(partner[last]!) : undefined;
    }
    const level = explicit[run[0]!]!;
    const before = kept[place.get(sequence[0]!)! - 1];
    const lastIndex = sequence[sequence.length - 1]!;
    const after = isIsolateStart(original[lastIndex]!) ? undefined : kept[place.get(lastIndex)! + 1];
    const edge = (neighbour: number | undefined) => (Math.max(level, neighbour === undefined ? base : explicit[neighbour]!) & 1 ? R : L);
    resolveSequence(codePoints, types, levels, sequence, level, edge(before), edge(after));
  }

  // L1 (one line per call): separators and the space before them and at the line's end lie in the base direction.
  let trailing = true;
  for (let i = length - 1; i >= 0; i--) {
    const type = original[i]!;
    if (type === B || type === S) trailing = true;
    else if (type !== WS && !(type >= LRI && type <= PDI) && !isRemoved(type)) trailing = false;
    if (trailing) levels[i] = base;
    // Left out above, these go where the character before them does.
  }
  for (let i = 0; i < length; i++) if (isRemoved(original[i]!)) levels[i] = i ? levels[i - 1]! : base;
  return levels;
}

/** Rules W1-W7, N0-N2, I1 and I2 over one isolating run sequence. */
function resolveSequence(codePoints: readonly number[], types: Uint8Array, levels: Uint8Array,
    sequence: readonly number[], level: number, startEdge: number, endEdge: number): void {
  const count = sequence.length;
  const type = Array.from(sequence, (index) => types[index]!);
  const wasMark = type.map((value) => value === NSM);

  let strong = startEdge;
  for (let i = 0; i < count; i++) {
    if (type[i] === NSM) { // W1
      const previous = i ? type[i - 1]! : startEdge;
      type[i] = previous >= LRI && previous <= PDI ? ON : previous;
    }
    const value = type[i]!;
    if (value === L || value === R || value === AL) strong = value;
    else if (value === EN && strong === AL) type[i] = AN; // W2
  }
  for (let i = 0; i < count; i++) if (type[i] === AL) type[i] = R; // W3
  for (let i = 1; i < count - 1; i++) { // W4
    const previous = type[i - 1]!;
    if (previous !== type[i + 1]) continue;
    if ((type[i] === ES && previous === EN) || (type[i] === CS && (previous === EN || previous === AN))) type[i] = previous;
  }
  for (let i = 0; i < count;) { // W5
    let end = i;
    while (end < count && type[end] === ET) end++;
    if (end === i) { i++; continue; }
    if ((i > 0 && type[i - 1] === EN) || type[end] === EN) type.fill(EN, i, end);
    i = end;
  }
  strong = startEdge;
  for (let i = 0; i < count; i++) {
    const value = type[i]!;
    if (value === ES || value === ET || value === CS) type[i] = ON; // W6
    else if (value === L || value === R) strong = value;
    else if (value === EN && strong === L) type[i] = L; // W7
  }

  const embedding = level & 1 ? R : L;
  const direction = (value: number) => (value === L ? L : value === R || value === EN || value === AN ? R : -1);

  // N0: a pair of brackets goes with what it holds.
  const pairs: [number, number][] = [];
  const open: { closes: number; at: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (type[i] !== ON) continue;
    const bracket = codePoints[sequence[i]!]!;
    const codePoint = OLD_ANGLE_BRACKETS.get(bracket) ?? bracket;
    if (openers.has(codePoint)) {
      if (open.length === MAX_OPEN_BRACKETS) break;
      open.push({ closes: codePoint, at: i });
    } else {
      const opener = closers.get(codePoint);
      if (opener === undefined) continue;
      for (let j = open.length - 1; j >= 0; j--) {
        if (open[j]!.closes !== opener) continue;
        pairs.push([open[j]!.at, i]);
        open.length = j;
        break;
      }
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [from, to] of pairs) {
    let inside = -1;
    for (let i = from + 1; i < to; i++) {
      const value = direction(type[i]!);
      if (value < 0) continue;
      inside = value;
      if (value === embedding) break;
    }
    if (inside < 0) continue;
    if (inside !== embedding) {
      let context = startEdge;
      for (let i = from - 1; i >= 0; i--) {
        const value = direction(type[i]!);
        if (value >= 0) { context = value; break; }
      }
      if (context !== inside) inside = embedding;
    }
    for (const at of [from, to]) {
      type[at] = inside;
      for (let i = at + 1; i < count && wasMark[i]; i++) type[i] = inside;
    }
  }

  for (let i = 0; i < count;) { // N1, N2
    let end = i;
    while (end < count && isNeutral(type[end]!)) end++;
    if (end === i) { i++; continue; }
    const left = i ? direction(type[i - 1]!) : startEdge;
    const right = end < count ? direction(type[end]!) : endEdge;
    type.fill(left === right ? left : embedding, i, end);
    i = end;
  }
  for (let i = 0; i < count; i++) { // I1, I2
    const value = type[i]!;
    const raise = level & 1 ? (value === R ? 0 : 1) : value === L ? 0 : value === R ? 1 : 2;
    levels[sequence[i]!] = level + raise;
  }
}

/** Rule L2: the characters' indices from the left of the line to its right. */
export function visualOrder(levels: Uint8Array): number[] {
  const order = Array.from(levels, (_, index) => index);
  let highest = 0;
  let lowestOdd = MAX_DEPTH + 2;
  for (const level of levels) {
    highest = Math.max(highest, level);
    if (level & 1) lowestOdd = Math.min(lowestOdd, level);
  }
  for (let level = highest; level >= lowestOdd; level--) {
    for (let i = 0; i < order.length;) {
      let end = i;
      while (end < order.length && levels[order[end]!]! >= level) end++;
      if (end === i) { i++; continue; }
      for (let low = i, high = end - 1; low < high; low++, high--) {
        const swap = order[low]!;
        order[low] = order[high]!;
        order[high] = swap;
      }
      i = end;
    }
  }
  return order;
}
