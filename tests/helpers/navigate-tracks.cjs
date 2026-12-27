/** Made-up streets and GPS tracks for the Navigate tests, in meters east and north of a corner. */
const ORIGIN = [-122.4, 37.77];
const METERS_PER_DEGREE = (Math.PI / 180) * 6_371_000;
const point = ([east, north]) => [ORIGIN[0] + east / (METERS_PER_DEGREE * Math.cos(ORIGIN[1] * Math.PI / 180)), ORIGIN[1] + north / METERS_PER_DEGREE];

/** An answer as FaceclawMaps.m gives it: each step is the way up to where its instruction applies. */
const mapsRoute = (steps, { name = 'Main St', seconds = 600, tolls = false } = {}) => {
  let meters = 0;
  const out = steps.map(([instruction, ...corners]) => {
    corners.slice(1).forEach((to, i) => { meters += Math.hypot(to[0] - corners[i][0], to[1] - corners[i][1]); });
    return { instruction, points: corners.flatMap(point) };
  });
  return { name, seconds, tolls, meters, steps: out };
};
/** North 500 m, right onto Oak St for 400 m, left onto Pine St for 300 m. */
const CITY = [
  ['', [0, 0], [0, 0]],
  ['Turn right onto Oak St', [0, 0], [0, 500]],
  ['Turn left onto Pine St', [0, 500], [400, 500]],
  ['The destination is on your right', [400, 500], [400, 800]],
];

/** One fix a second along the corners at a speed; `noise(i)` pushes each sideways and along. */
function track(corners, speed, { startMs = 0, noise = () => [0, 0], accuracy = 6, bearing = true } = {}) {
  const fixes = [];
  let carry = 0;
  corners.slice(1).forEach((to, i) => {
    const from = corners[i];
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
    let at = carry;
    for (; at < length; at += speed) {
      const [side, along] = noise(fixes.length);
      const [longitude, latitude] = point([from[0] + dx * (at + along) + dy * side, from[1] + dy * (at + along) - dx * side]);
      fixes.push({ longitude, latitude, accuracyMeters: accuracy, speedMps: speed,
        bearingDeg: bearing ? (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 : null, timestampMs: startMs + fixes.length * 1000 });
    }
    carry = at - length;
  });
  return fixes;
}

/** The same wobble on every run. */
function wobble(meters, seed = 7) {
  let state = seed;
  const next = () => { state = (state * 48271) % 2147483647; return (state / 2147483647) * 2 - 1; };
  return () => [next() * meters, next() * meters];
}

module.exports = { point, mapsRoute, CITY, track, wobble };
