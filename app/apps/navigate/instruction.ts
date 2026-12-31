import type { Maneuver, Turn } from "./route-types";

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** Bends (degrees) that make a turn slight, plain or sharp when only the road's shape tells. */
const SLIGHT_BEND = 25;
const PLAIN_BEND = 50;
const SHARP_BEND = 125;
const UTURN_BEND = 165;

/** What Apple Maps calls a way without a name; the turn itself says more. */
const NAMELESS = /^(?:sidewalk|crosswalk|path|footpath|walkway|road|street|trail|bike path)$/i;

/** English that asks for no turn by itself. */
const CARRY_ON = /^(?:|(?:continue|proceed|cross|start|head|go|stay)\b.*)$/i;

/** The turn a bend in the road amounts to (right is positive). */
export function turnFromBend(bendDeg: number): Turn {
  const size = Math.abs(bendDeg);
  if (size < SLIGHT_BEND) return "straight";
  if (size >= UTURN_BEND) return "uturn";
  const side = bendDeg < 0 ? "left" : "right";
  if (size < PLAIN_BEND) return `slight-${side}`;
  return size < SHARP_BEND ? side : `sharp-${side}`;
}

/**
 * Read a turn out of Apple Maps' English instruction. The words win over the
 * road's shape, which at a junction is often drawn a few meters off. An
 * instruction that names no side goes by the bend. Null means there is nothing
 * to do there: the road only changes its name or crosses another. One that
 * isn't understood, such as any in another language, is shown as it is.
 */
export function readInstruction(instruction: string, bendDeg: number): Pick<Maneuver, "turn" | "street" | "exit"> | null {
  const text = instruction.trim();
  const lower = text.toLowerCase();
  const street = signName(text);
  const roundabout = /roundabout|rotary|traffic circle/.test(lower);
  if (roundabout) {
    const exit = ORDINALS.findIndex((word) => lower.includes(`${word} exit`));
    return { turn: "roundabout", street, exit: exit < 0 ? null : exit + 1 };
  }
  if (/\bstairs\b|\bescalator\b|\belevator\b/.test(lower)) return { turn: "stairs", street: capitalize(text), exit: null };
  if (/turn around|u-turn/.test(lower)) return { turn: "uturn", street, exit: null };
  const side = /\bleft\b/.test(lower) ? "left" : /\bright\b/.test(lower) ? "right" : null;
  if (side) {
    const turn: Turn = /\bsharp\b/.test(lower) ? `sharp-${side}`
      : /\bslight\b|\bkeep\b|\bbear\b|\bexit\b|\bmerge\b/.test(lower) ? `slight-${side}` : side;
    return { turn, street, exit: null };
  }
  if (/\bexit\b/.test(lower)) return { turn: bendDeg < 0 && Math.abs(bendDeg) >= SLIGHT_BEND ? "slight-left" : "slight-right", street, exit: null };
  const turn = turnFromBend(bendDeg);
  if (!CARRY_ON.test(text)) return { turn, street: text, exit: null };
  return turn === "straight" ? null : { turn, street, exit: null };
}

/** The sign to look for: "Exit 43A · I-380", "Pine St", "SF Intl Airport". */
export function signName(text: string): string {
  const exit = /\bexit ([0-9]+[A-Z]?)\b/i.exec(text)?.[1];
  const onto = /\b(?:onto|on to|over the bridge,) (.+?)(?: towards? (.+))?$/i.exec(text)?.[1];
  const toward = /\btowards? (.+)$/i.exec(text)?.[1];
  const road = capitalize((onto ?? toward ?? "").replace(/^the /, ""));
  return [exit ? `Exit ${exit}` : "", NAMELESS.test(road) ? "" : road].filter(Boolean).join(" · ");
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What to say for a turn onto something without a name. */
export const TURN_LABELS: Record<Turn, string> = {
  straight: "Go straight",
  "slight-left": "Keep left",
  left: "Turn left",
  "sharp-left": "Sharp left",
  "slight-right": "Keep right",
  right: "Turn right",
  "sharp-right": "Sharp right",
  uturn: "Turn around",
  roundabout: "Roundabout",
  stairs: "Stairs",
  arrive: "Arrive",
};
