const test = require('node:test');
const assert = require('node:assert/strict');
const { GrayImage } = require('../.test-build/app/graphics/image.js');
const { flattenPlanes, flattenPlanesWithDraws } = require('../.test-build/app/graphics/plane.js');
const { randomly } = require('./helpers/pixel-ops.cjs');

const WIDTH = 60, HEIGHT = 40;
function scene(seed) {
  const random = randomly(seed);
  const icon = new GrayImage(6, 5);
  icon.fillRect(1, 1, 4, 3, 90);
  return Array.from({ length: 1 + random(4) }, (_, index) => {
    const image = index ? new GrayImage(10 + random(WIDTH), 10 + random(HEIGHT)) : new GrayImage(WIDTH, HEIGHT);
    for (let n = random(4); n > 0; n--) image.fillRoundedRect(random(50) - 5, random(35) - 5, random(40), random(20), random(3) * 80, random(6));
    if (random(2)) image.drawImage(icon, random(40), random(30));
    return { image, x: index ? random(30) - 10 : 0, y: index ? random(20) - 8 : 0 };
  });
}
const pixel = ({ image, x, y }, col, row) =>
  col >= x && row >= y && col < x + image.width && row < y + image.height ? image.pixels[(row - y) * image.width + col - x] : 0;

test('flattened planes show the topmost ink of each pixel', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const planes = scene(seed);
    const baked = planes.map(plane => ({ ...plane, image: plane.image.withDrawsBaked() }));
    const flat = flattenPlanes(planes, { width: WIDTH, height: HEIGHT });
    for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
      const expected = baked.reduce((below, plane) => pixel(plane, x, y) || below, 0);
      if (flat.pixels[y * WIDTH + x] !== expected) assert.fail(`seed ${seed} at ${x},${y}: ${flat.pixels[y * WIDTH + x]} not ${expected}`);
    }
  }
});

test('a plane with stereo depth is cropped to its ink, and left out when it has none', () => {
  let cropped = 0, empty = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const [base] = scene(seed), over = { ...scene(seed + 1000).at(-1), depth: 4 };
    const raster = over.image.withDrawsBaked(false);
    const { draws } = flattenPlanesWithDraws([base, over], { width: WIDTH, height: HEIGHT });
    const menu = draws.find(draw => draw.presentation?.mode === 'masked-image');
    if (!raster.pixels.some(value => value)) { assert.equal(menu, undefined, `seed ${seed}`); empty++; continue; }
    cropped++;
    for (let y = 0; y < raster.height; y++) for (let x = 0; x < raster.width; x++) {
      assert.equal(pixel({ image: menu.source, x: menu.x - over.x, y: menu.y - over.y }, x, y), raster.getPixel(x, y), `seed ${seed} at ${x},${y}`);
    }
  }
  assert.ok(cropped > 20 && empty > 20, `${cropped} cropped, ${empty} empty`);
});
