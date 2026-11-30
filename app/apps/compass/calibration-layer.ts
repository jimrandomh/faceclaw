/**
 * The compass calibration screen: a crosshair the wearer aims at a landmark
 * of known heading, plus raw/offset/declination/calibrated readouts. Swipe
 * adjusts the offset by 1°, double-tap returns to the compass.
 *
 * The landmark's heading must be in the frame the compass is showing: aiming
 * at a true heading in true mode leaves the wearer-fit offset free of
 * declination, which is what lets the calibration survive travel.
 */
import { GrayImage } from "../../graphics/image";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { wrapText } from "../../graphics/textwrap";
import { type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { lineStep } from "../../ui/metrics";
import { isRayNeoIoConfigured } from "../../graphics/screen-size";
import { screenCenterInViewportX } from "../../ui/shell/geometry";
import { formatOffset, getCompassOffset, markCompassCalibrated, setCompassOffset } from "./calibration";
import { resolveHeading, type NorthReference } from "./heading";

/** Where the magnetometer is: a G2's is in its right arm; a RayNeo iO's place in the frame isn't known. */
function instructionsPreamble(): string {
  const place = isRayNeoIoConfigured() ? "the glasses" : "the right arm of the glasses";
  return `This compass uses the magnetometer in ${place}; depending how it rests on your head, `
    + "it may be slightly off. To calibrate, look at a distant object or down a street where you know the ";
}
const INSTRUCTIONS_BY_FRAME: Record<NorthReference, string> = {
  true: "true compass heading (as shown on a map), then adjust the calibration offset below",
  magnetic: "magnetic compass heading (as read by another compass), then adjust the calibration offset below",
};

export class CompassCalibrationLayer implements Layer {
  constructor(
    /** Current uncorrected magnetometer heading, or null before the first reading. */
    private readonly getRawHeading: () => number | null,
  ) {}

  paint(ctx: LayerContext): GrayImage {
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const smallStep = lineStep(small);

    const raw = this.getRawHeading();
    const resolved = raw === null ? null : resolveHeading(raw);
    // Before the first reading there is no frame to name yet; the true-mode
    // wording is the default and the readout will correct it once data arrives.
    const frame = resolved?.frame ?? "true";
    // The instructions fill the width inside the padding suggested for the
    // window's edges, from the top's down.
    const lines = wrapText(small, instructionsPreamble() + INSTRUCTIONS_BY_FRAME[frame], Math.max(0, width - padding.left - padding.right));
    for (let i = 0; i < lines.length; i++) {
      image.drawText(small, padding.left, padding.top + i * smallStep, lines[i]!, 190);
    }
    const textBottom = padding.top + lines.length * smallStep;

    // Readouts along the bottom, above its padding: dim label over a bright
    // value, in equal columns.
    const valueTop = height - padding.bottom - medium.lineHeight;
    const labelTop = valueTop - small.lineHeight;
    const columns: Array<[string, string]> = [
      ["Raw", raw === null ? "--°" : `${Math.round(raw)}°`],
      ["Offset", formatOffset(getCompassOffset())],
    ];
    // Declination is only part of the sum in true mode, so only show it then;
    // in magnetic mode it would be a number that changes nothing on screen.
    if (frame === "true") {
      const declination = resolved?.declinationDegrees ?? null;
      columns.push(["Declination", declination === null ? "--°" : formatOffset(Math.round(declination))]);
    }
    columns.push([
      frame === "true" ? "True" : "Magnetic",
      resolved === null ? "--°" : `${Math.round(resolved.displayDegrees)}°`,
    ]);
    const columnWidth = width / columns.length;
    for (let i = 0; i < columns.length; i++) {
      const [label, value] = columns[i]!;
      const center = columnWidth * (i + 0.5);
      image.drawText(small, Math.round(center - small.measureText(label) / 2), labelTop, label, 130);
      image.drawText(medium, Math.round(center - medium.measureText(value) / 2), valueTop, value, 255);
    }

    // The crosshair marks where the wearer is looking, so its horizontal
    // position must be the true centre of the display, not of the app
    // viewport a side strip has pushed off centre. Vertically it just sits in
    // the free space between the instructions and the readouts; the window
    // band's own placement on screen is the wearer's Display setting and
    // doesn't affect the heading being aimed.
    const crosshairX = screenCenterInViewportX();
    const crosshairY = Math.round((textBottom + labelTop) / 2);
    drawCrosshair(image, crosshairX, crosshairY);
    return image;
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    if (event.type === "scroll-up") {
      this.adjust(1);
    } else if (event.type === "scroll-down") {
      this.adjust(-1);
    } else if (event.type === "double-click") {
      // Leaving the screen counts as accepting the calibration, so an offset
      // the wearer decides is already correct still clears the prompt.
      markCompassCalibrated();
      ctx.stack.pop();
    }
  }

  private adjust(delta: number): void {
    setCompassOffset(getCompassOffset() + delta);
    markCompassCalibrated();
  }
}

/** A gapped crosshair: four arms around an open centre with a ring. */
function drawCrosshair(image: GrayImage, cx: number, cy: number): void {
  const gap = 5;
  const arm = 16;
  const radius = 9;
  image.drawLine(cx - gap - arm, cy, cx - gap, cy, 255);
  image.drawLine(cx + gap, cy, cx + gap + arm, cy, 255);
  image.drawLine(cx, cy - gap - arm, cx, cy - gap, 255);
  image.drawLine(cx, cy + gap, cx, cy + gap + arm, 255);
  for (let angle = 0; angle < 360; angle += 6) {
    const radians = (angle * Math.PI) / 180;
    image.setPixel(Math.round(cx + Math.cos(radians) * radius), Math.round(cy + Math.sin(radians) * radius), 180);
  }
  image.setPixel(cx, cy, 255);
}
