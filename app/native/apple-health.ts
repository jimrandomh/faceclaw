import type { HealthSource } from "../health/health-source";

/** Apple Health, on an iPhone (apple-health.ios.ts); elsewhere Health shows the ring's own readings. */
export function appleHealth(): HealthSource | null {
  return null;
}
