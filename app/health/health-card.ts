import { type GrayImage, type UiFont } from "../graphics/image";
import { truncateText } from "../graphics/textwrap";
import { formatDuration, type DailySummary, type MetricSummary } from "./health-derive";

/** The parts of a day's summary the card shows, wherever they were measured. */
export type HealthCardSummary = Pick<DailySummary, "steps" | "calories" | "heartRate" | "hrv" | "spo2"> & { sleep: { totalSec: number } | null };

export type HealthCardData =
  | { kind: "live"; summary: HealthCardSummary; hasSteps: boolean; hasCalories: boolean; /** "From 11:20" once the reading is old. */ from?: string }
  | { kind: "fixture" | "empty" | "error" | "setup" };

/**
 * Three columns keep all six metrics legible in a board slot (288 x 144, or
 * a RayNeo iO's 269 x 109); a value takes the medium font where its cell has
 * the width and height for it. `pad` is the card's padding.
 */
export function drawHealthCard(image: GrayImage, data: HealthCardData, small: UiFont, medium: UiFont, pad: number): void {
  image.drawText(small, pad, pad, "Health", 180);
  const today = (data.kind === "live" && data.from) || "Today";
  image.drawText(small, image.width - pad - small.measureText(today), pad, today, 130);

  const top = pad + small.lineHeight + 6;
  if (data.kind !== "live") {
    const title = data.kind === "fixture" ? "Sample data"
      : data.kind === "error" ? "Health unavailable"
      : data.kind === "setup" ? "Not set up yet" : "No health data today";
    const subtitle = data.kind === "fixture" ? "Open Health for details"
      : data.kind === "error" ? "Open Health to retry"
      : data.kind === "setup" ? "Open Health to begin" : "Open Health to sync";
    const font = medium.measureText(title) <= image.width - pad * 2 ? medium : small;
    const y = Math.round(top + (image.height - pad - top - font.lineHeight - small.lineHeight - 6) / 2);
    const text = truncateText(font, title, image.width - pad * 2);
    image.drawText(font, Math.round((image.width - font.measureText(text)) / 2), y, text, 240);
    const hint = truncateText(small, subtitle, image.width - pad * 2);
    image.drawText(small, Math.round((image.width - small.measureText(hint)) / 2), y + font.lineHeight + 6, hint, 150);
    return;
  }

  const average = (metric: MetricSummary, units: string): string =>
    metric.hasData ? `${Math.round(metric.avg)}${units}` : "--";
  const { summary } = data;
  const cells: [string, string][] = [
    ["HR avg", average(summary.heartRate, " bpm")],
    ["HRV avg", average(summary.hrv, " ms")],
    ["SpO2 avg", average(summary.spo2, "%")],
    ["Steps", data.hasSteps ? String(summary.steps) : "--"],
    ["Cal (kcal)", data.hasCalories ? String(summary.calories) : "--"],
    ["Sleep", summary.sleep ? formatDuration(summary.sleep.totalSec) : "--"],
  ];
  const columnWidth = (image.width - pad * 2) / 3;
  const rowHeight = (image.height - pad - top) / 2;
  cells.forEach(([label, value], index) => {
    const left = pad + Math.floor((index % 3) * columnWidth);
    const y = top + Math.floor(Math.floor(index / 3) * rowHeight);
    const width = Math.floor(columnWidth) - 6;
    const font = medium.measureText(value) <= width
      && small.lineHeight + 2 + medium.lineHeight <= rowHeight - 2 ? medium : small;
    const fittedLabel = label === "Cal (kcal)" && small.measureText(label) > width ? "kcal" : label;
    image.drawText(small, left, y, truncateText(small, fittedLabel, width), 140);
    image.drawText(font, left, y + small.lineHeight + 2, truncateText(font, value, width), 235);
  });
}
