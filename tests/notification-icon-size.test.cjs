const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { GrayImage } = require('../.test-build/app/graphics/image.js');

// The Android notification icon reader over a stand-in listener service that
// rasterizes `count` icons at whatever size it is asked for, on glasses that
// a test can swap.
function reader({ count = 2 } = {}) {
  const glasses = { rayNeoIo: false };
  const fetches = [];
  const service = {
    getActiveNotificationIconGrays(size, _max, keys) {
      fetches.push(['all', size]);
      for (let index = 0; index < count; index++) keys.add(`n${index}`);
      return new Uint8Array(size * size * count).fill(200);
    },
    getNotificationIconGrayForKey(key, size) {
      fetches.push([key, size]);
      return new Uint8Array(size * size).fill(180);
    },
  };
  class ArrayList {
    constructor() { this.items = []; }
    add(item) { this.items.push(item); }
    size() { return this.items.length; }
    get(index) { return this.items[index]; }
  }
  const load = loader({
    global: { isAndroid: true }, Date, Map, Set,
    com: { faceclaw: { app: { FaceclawMediaNotificationListenerService: service } } },
    java: { util: { ArrayList } },
  }, {
    '../graphics/image': { GrayImage },
    '../graphics/screen-size': { isRayNeoIoConfigured: () => glasses.rayNeoIo },
    './frame-timings': { logCurrent() {}, spanCurrent: (_name, fn) => fn() },
    './notification-sources': { rememberNotificationSources() {} },
    './image-files': { PHOTO_TONE: { gamma: 1, dither: false }, grayImageFromPacket: () => null },
  });
  return { glasses, fetches, icons: load('app/native/notification-icons.ts'), size: load('app/native/notification-icon-size.ts') };
}

// Copied out of the module's realm, so they compare with this one's arrays.
const sizes = (icons) => Array.from(icons, (icon) => [icon.width, icon.height]);

test('notification icons are 25px on a G2 and 19px, three quarters of that, on a RayNeo iO', () => {
  const { glasses, size } = reader();
  assert.equal(size.notificationIconSize(), 25);
  glasses.rayNeoIo = true;
  assert.equal(size.notificationIconSize(), 19);
});

test('icons are fetched at the paired glasses\' size, and a cache from other glasses is never served', () => {
  const { glasses, fetches, icons } = reader();
  const first = icons.readActiveNotificationIcons(8, false);
  assert.deepEqual(fetches, [['all', 25]]);
  assert.deepEqual(sizes(first.icons), [[25, 25], [25, 25]]);
  assert.deepEqual([Array.from(first.keys), first.stale], [['n0', 'n1'], false]);
  // Cached: a repaint asks the listener nothing.
  assert.deepEqual(sizes(icons.readActiveNotificationIcons(8, true).icons), [[25, 25], [25, 25]]);
  assert.equal(fetches.length, 1);

  // A RayNeo iO is paired. A paint that may not block gets no icons rather
  // than the G2's, which its layout no longer has room for...
  glasses.rayNeoIo = true;
  const stale = icons.readActiveNotificationIcons(8, true);
  assert.deepEqual([stale.icons.length, stale.stale], [0, true]);
  assert.equal(fetches.length, 1);
  // ...and the repaint that follows fetches them at the iO's size.
  const fresh = icons.readActiveNotificationIcons(8, false);
  assert.deepEqual(fetches.at(-1), ['all', 19]);
  assert.deepEqual(sizes(fresh.icons), [[19, 19], [19, 19]]);
  assert.equal(fresh.icons[0].pixels.length, 19 * 19);
  assert.deepEqual(sizes(icons.readActiveNotificationIcons(1, true).icons), [[19, 19]]);
  assert.equal(fetches.length, 2);
});

test('a single notification\'s icon follows the glasses the same way', () => {
  const { glasses, fetches, icons } = reader();
  const g2 = icons.readNotificationIconByKey('n0', false);
  assert.deepEqual([g2.icon.width, g2.icon.height, g2.stale], [25, 25, false]);
  assert.deepEqual(fetches, [['n0', 25]]);
  assert.equal(icons.readNotificationIconByKey('n0', true).icon.width, 25);
  assert.equal(fetches.length, 1);

  glasses.rayNeoIo = true;
  const stale = icons.readNotificationIconByKey('n0', true);
  assert.deepEqual([stale.icon, stale.stale], [null, true]);
  const io = icons.readNotificationIconByKey('n0', false);
  assert.deepEqual([io.icon.width, io.icon.height, io.icon.pixels.length], [19, 19, 19 * 19]);
  assert.deepEqual(fetches.at(-1), ['n0', 19]);
  // Back on a G2, likewise.
  glasses.rayNeoIo = false;
  assert.equal(icons.readNotificationIconByKey('n0', false).icon.width, 25);
});
