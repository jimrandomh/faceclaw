const test = require("node:test");
const assert = require("node:assert/strict");
const { drawHealthCard } = require("../.test-build/app/health/health-card.js");
const { dailySummary } = require("../.test-build/app/health/health-derive.js");

// A G2 card unless told otherwise: 288x144 with 8px of padding.
function render(data, { width = 288, height = 144, pad = 8, small = 21, medium = small } = {}) {
  const draws = [];
  const font = (lineHeight) => ({ lineHeight, measureText: (text) => Math.round(text.length * lineHeight * 0.48) });
  const fonts = { small: font(small), medium: font(medium) };
  const image = { width, height, drawText(font, x, y, text) {
    assert.ok(x >= 0 && x + font.measureText(text) <= width, `horizontal overflow: ${text}`);
    assert.ok(y >= 0 && y + font.lineHeight <= height, `vertical overflow: ${text}`);
    draws.push({ text, x, y, font });
  } };
  drawHealthCard(image, data, fonts.small, fonts.medium, pad);
  return Object.assign(draws.map((draw) => draw.text), { draws, fonts });
}

test("health card distinguishes an observed zero from missing metrics", () => {
  const summary = dailySummary([], [], 0);
  const text = render({ kind: "live", summary, hasSteps: true, hasCalories: false });
  assert.equal(text.filter((value) => value === "0").length, 1);
  assert.equal(text.filter((value) => value === "--").length, 5);
});

test("health card prominently labels fixtures without displaying sample measurements", () => {
  const text = render({ kind: "fixture" });
  assert.ok(text.includes("Sample data"));
  assert.ok(!text.includes("HR avg"));
  for (const kind of ["empty", "error", "setup"]) render({ kind });
});

test("on a RayNeo iO's 269x109 card every metric still fits, its values in the medium font", () => {
  const summary = dailySummary([], [], 0);
  const io = { width: 269, height: 109, pad: 4, small: 14, medium: 20 };
  const text = render({ kind: "live", summary, hasSteps: true, hasCalories: true }, io);
  for (const label of ["HR avg", "HRV avg", "SpO2 avg", "Steps", "Sleep"]) assert.ok(text.includes(label), label);
  const values = text.draws.filter((draw) => draw.text === "0" || draw.text === "--");
  assert.equal(values.length, 6);
  assert.ok(values.every((draw) => draw.font === text.fonts.medium));
  // Two rows of cells: each value sits under its label, clear of the row below.
  const rows = [...new Set(values.map((draw) => draw.y))].sort((a, b) => a - b);
  assert.equal(rows.length, 2);
  assert.ok(rows[0] + 20 <= rows[1] - 14 - 2, "the second row's labels start under the first row's values");
  for (const kind of ["fixture", "empty", "error", "setup"]) render({ kind }, io);
});
