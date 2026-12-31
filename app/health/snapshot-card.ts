import type { HealthCardData } from "./health-card";
import type { MetricSummary } from "./health-derive";
import type { HealthPhase, HealthSource } from "./health-source";
import { isEmptySnapshot, lastOf, readingTime, type VitalKind } from "./health-snapshot";

const SECOND_MS = 1_000;
const NOT_SET_UP: readonly HealthPhase[] = ["ask", "asking", "open-phone", "unsupported"];

/** A health source's day as the Glanceboard card shows it. */
export function snapshotCard(source: HealthSource, nowMs: number): HealthCardData {
  const phase = source.phase();
  if (NOT_SET_UP.includes(phase)) return { kind: "setup" };
  if (phase === "error") return { kind: "error" };
  const snapshot = source.snapshot(nowMs);
  if (!snapshot || isEmptySnapshot(snapshot)) return { kind: "empty" };

  const average = (avg: number | null | undefined): MetricSummary => ({ min: avg ?? 0, max: avg ?? 0, avg: avg ?? 0, hasData: avg != null });
  const vital = (kind: VitalKind) => average(lastOf(snapshot.vitals.find((entry) => entry.kind === kind)?.days ?? []));
  const steps = lastOf(snapshot.steps.days);
  const rings = lastOf(snapshot.rings);
  const night = lastOf(snapshot.sleep);
  const from = readingTime(snapshot, nowMs);
  return {
    kind: "live",
    from: from && `From ${from}`,
    summary: {
      steps: Math.round(steps ?? 0),
      calories: Math.round(rings?.move.value ?? 0),
      heartRate: average(lastOf(snapshot.heart.days)?.avg),
      hrv: vital("hrv"),
      spo2: vital("oxygen"),
      sleep: night && { totalSec: night.asleepMs / SECOND_MS },
    },
    hasSteps: steps !== null,
    hasCalories: !!rings && !rings.moveInMinutes,
  };
}
