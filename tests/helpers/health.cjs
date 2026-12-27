/** Invented Apple Health reads, in the shape FaceclawHealth.m writes, and stand-ins for the phone. */
const { appLoader } = require('./shell-env.cjs');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const Sleep = { InBed: 0, Asleep: 1, Awake: 2, Core: 3, Deep: 4, Rem: 5 };

/** Run with the wearer's clock in a time zone. */
function inZone(zone, run) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try { return run(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
}

const pad = (value) => String(value).padStart(2, '0');
const dayKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const startOfDay = (ms, days = 0) => { const date = new Date(ms); return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime(); };

/** A full week up to `now`: every kind of data there is. */
function fullRead(now) {
  const today = startOfDay(now);
  const keys = [-6, -5, -4, -3, -2, -1, 0].map((days) => dayKey(new Date(startOfDay(now, days))));
  const each = (values) => values.map((value, index) => [keys[index], value]);
  const around = (values, by) => values.map((value, index) => [keys[index], value - by, value + by, value]);
  return {
    readAtMs: now, units: { distance: 'km', energy: 'kcal', temperature: 'degC' },
    rings: keys.map((key, index) => [key, 300 + index * 50, 600, 20 + index * 3, 30, 6 + index, 12, false]),
    daily: {
      steps: each([8123, 5410, 3890, 11240, 7605, 2980, 6420]), distance: each([6100, 4000, 2900, 8800, 5600, 2100, 4630]), flights: each([9, 4, 2, 12, 7, 1, 8]),
      heart: around([74, 72, 70, 81, 75, 69, 73], 30), resting: around([58, 59, 57, 60, 58, 57, 56], 0), hrv: around([42, 38, 45, 33, 47, 40, 51], 4),
      oxygen: around([0.97, 0.96, 0.97, 0.98, 0.97, 0.96, 0.97], 0.01), breathing: around([14.2, 14.5, 14.1, 15, 14.4, 14.2, 14.3], 0.5), wristTemperature: around([35.4, 35.5, 35.3, 35.8, 35.6, 35.4, 35.5], 0),
    },
    latest: { heart: [now - 3 * MINUTE, 72], resting: [now - 5 * HOUR, 56], hrv: [now - 50 * MINUTE, 51], oxygen: [now - 80 * MINUTE, 0.97], breathing: [now - 9 * HOUR, 14.3], wristTemperature: [now - 9 * HOUR, 35.5] },
    stepHours: [[today + 7 * HOUR, 320], [today + 12 * HOUR, 2900]],
    heartToday: [[today + 7 * HOUR, 60, 80, 70], [today + 7 * HOUR + 10 * MINUTE, 62, 90, 75], [today + 12 * HOUR, 100, 140, 120]],
    sleep: [
      [today - 20 * MINUTE, today + HOUR, Sleep.Core, 0], [today + HOUR, today + 2 * HOUR, Sleep.Deep, 0], [today + 2 * HOUR, today + 2 * HOUR + 5 * MINUTE, Sleep.Awake, 0],
      [today + 2 * HOUR + 5 * MINUTE, today + 6 * HOUR, Sleep.Core, 0], [today + 6 * HOUR, today + 7 * HOUR, Sleep.Rem, 0], [today - 40 * MINUTE, today + 8 * HOUR, Sleep.InBed, 1],
    ],
    workouts: [[today + 12 * HOUR, 31 * MINUTE, 37, 342, 5210], [startOfDay(now, -1) + 18 * HOUR, 62 * MINUTE, 13, 510, 21400], [startOfDay(now, -2) + 7 * HOUR, 28 * MINUTE, 9999, null, null]],
  };
}

const load = appLoader({});

module.exports = { MINUTE, HOUR, Sleep, dayKey, startOfDay, inZone, fullRead, load };
