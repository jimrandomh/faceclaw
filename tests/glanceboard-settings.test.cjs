const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const layout = require('../.test-build/app/apps/glanceboard/layout.js');

function load(file, dependencies) {
  const context = { exports: {}, console, require: (name) => {
    assert.ok(name in dependencies, name);
    return dependencies[name];
  } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports;
}

function harness() {
  const values = new Map();
  const listeners = new Set();
  const live = new Set();
  const glasses = { haveCompass: true, rayNeoIo: false };
  // Installed EvenHub apps with a dashboard card, as the card slot's picker lists them.
  const cards = [];
  // What each painted widget was told about its card, by widget id.
  const painted = new Map();
  class Setting {
    constructor(options) { Object.assign(this, options); }
    get() {
      const value = values.get(this.storageKey) ?? this.defaultValue;
      return this.normalize ? this.normalize(value) : value;
    }
    set(value) { values.set(this.storageKey, value); }
  }
  const config = {
    ConfigSettingBoolean: Setting, ConfigSettingEnum: Setting,
    glassesHaveCompass: () => glasses.haveCompass,
    onAnySettingChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const widgets = {
    glanceWidgetSpans: (choice) => choice === 'calendar' || choice === 'terminal',
    findGlanceWidget: (choice) => ({ create: () => ({
      start() { live.add(choice); }, stop() { live.delete(choice); },
      paint(image, card) { painted.set(choice, { width: image.width, height: image.height, ...card }); },
    }) }),
  };
  const settings = load('app/apps/glanceboard/glanceboard-settings.ts', {
    '../../graphics/screen-size': { isRayNeoIoConfigured: () => glasses.rayNeoIo },
    '../../ui/dashboard-settings': config, './layout': layout, './widgets': widgets,
    '../evenhub/widget/cards': { installedEvenCards: () => cards },
    './configuration': { GLANCEBOARD_ENABLED_KEY: 'glanceboard.enabled' },
  });
  class GrayImage {
    constructor(width, height) { this.width = width; this.height = height; }
    drawLine() {}
    composeInto() {}
    drawDisplayList() {}
  }
  const { GlanceBoard } = load('app/apps/glanceboard/board.ts', {
    '../../graphics/image': { GrayImage, grayToNibble: require('../.test-build/app/graphics/image.js').grayToNibble },
    '../../ui/dashboard-settings': config,
    './divider-list': require('../.test-build/app/apps/glanceboard/divider-list.js'),
    './glanceboard-settings': settings, './layout': layout, './widgets': widgets,
  });
  return { settings, GlanceBoard, values, listeners, live, glasses, painted, cards, notify: () => [...listeners].forEach((listener) => listener()) };
}

test('layout defaults to 2x2; expanding preserves stored slots and remembers the extra row', () => {
  const { settings: s, values } = harness();
  values.set('glanceboard.quadrants.slot.0', 'compass');
  assert.equal(s.glanceLayoutSetting.get(), '2x2');
  assert.equal(s.glanceLayout(), layout.QUADRANT_LAYOUT);
  s.glanceLayoutSetting.set('2x3');
  assert.equal(s.glanceLayout(), layout.SIX_SLOT_LAYOUT);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()),
    ['compass', 'calendar', 'music', 'calendar', 'none', 'none']);
  s.glanceSlotSettings()[5].set('nightscout');
  s.glanceLayoutSetting.set('2x2');
  assert.equal(s.glanceSlotSettings().length, 4);
  s.glanceLayoutSetting.set('2x3');
  assert.equal(s.glanceSlotSettings()[5].get(), 'nightscout');
});

test('a spanning widget in the middle row keeps only one adjacent partner', () => {
  const { settings: s } = harness();
  s.glanceLayoutSetting.set('2x3');
  const slots = s.glanceSlotSettings();
  for (const index of [0, 2, 4]) slots[index].set('terminal');
  s.clearConflictingSlots(s.glanceLayout(), 2, 'terminal');
  assert.deepEqual(Array.from(slots, (slot) => slot.get()),
    ['terminal', 'calendar', 'terminal', 'calendar', 'none', 'none']);
  slots[4].set('terminal');
  s.clearConflictingSlots(s.glanceLayout(), 4, 'terminal');
  assert.equal(slots[0].get(), 'none');
  assert.equal(slots[2].get(), 'terminal');
});

test('an active empty board resizes and requests a frame when the layout changes', () => {
  const h = harness();
  for (const slot of h.settings.glanceSlotSettings(layout.SIX_SLOT_LAYOUT)) slot.set('none');
  let renders = 0;
  const board = new h.GlanceBoard(() => renders++);
  board.start();
  assert.equal(board.paint().height, 288);
  h.settings.glanceLayoutSetting.set('2x3');
  h.notify();
  assert.equal(board.paint().width, 576);
  assert.equal(board.paint().height, 432);
  assert.equal(renders, 1);
  h.settings.glanceLayoutSetting.set('2x2');
  h.notify();
  assert.equal(board.paint().height, 288);
  assert.equal(renders, 2);
  board.stop();
  assert.equal(h.listeners.size, 0);
});

test('glasses without a compass: no compass in the picker, and a stored one reads as Empty until a G2 returns', () => {
  const h = harness();
  h.values.set('glanceboard.quadrants.slot.0', 'compass');
  assert.ok(h.settings.glanceSlotSettings()[0].values.includes('compass'));
  assert.equal(h.settings.glanceSlotSettings()[0].get(), 'compass');

  h.glasses.haveCompass = false;
  const [slot] = h.settings.glanceSlotSettings();
  assert.ok(!slot.values.includes('compass'));
  // Empty, not the slot's default: System card may already be elsewhere on the board.
  assert.equal(slot.get(), 'none');
  assert.equal(h.values.get('glanceboard.quadrants.slot.0'), 'compass');

  h.glasses.haveCompass = true;
  assert.equal(h.settings.glanceSlotSettings()[0].get(), 'compass');
});

test('an unknown stored slot value still falls back to the slot default', () => {
  const { settings: s, values } = harness();
  values.set('glanceboard.quadrants.slot.0', 'removed-widget');
  assert.equal(s.glanceSlotSettings()[0].get(), 'system-card');
});

test('a live board drops the compass widget when the paired glasses have no compass', () => {
  const h = harness();
  h.values.set('glanceboard.quadrants.slot.0', 'compass');
  const board = new h.GlanceBoard(() => {});
  board.start();
  assert.ok(h.live.has('compass'));
  h.glasses.haveCompass = false;
  h.notify();
  assert.ok(!h.live.has('compass'));
  board.stop();
});

test('a RayNeo iO has its own quadrants whatever the Layout setting says, over the same slot choices', () => {
  const h = harness();
  const s = h.settings;
  h.values.set('glanceboard.quadrants.slot.0', 'nightscout');
  s.glanceLayoutSetting.set('2x3');
  s.glanceSlotSettings()[5].set('health');
  assert.equal(s.glanceLayoutSelectable(), true);

  h.glasses.rayNeoIo = true;
  assert.equal(s.glanceLayoutSelectable(), false);
  assert.equal(s.glanceLayout(), layout.RAYNEO_IO_QUADRANT_LAYOUT);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['nightscout', 'calendar', 'music', 'calendar']);
  // A choice made on the iO is the G2 board's too, and the hidden third row is remembered.
  s.glanceSlotSettings()[2].set('terminal');
  assert.equal(h.values.get('glanceboard.quadrants.slot.2'), 'terminal');
  h.glasses.rayNeoIo = false;
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()),
    ['nightscout', 'calendar', 'terminal', 'calendar', 'none', 'health']);
});

test('a RayNeo iO plays the board at depth 0 and hides the setting, keeping the stored depth for a G2', () => {
  const h = harness();
  const s = h.settings;
  s.glanceDepthSetting.set('-32');
  assert.equal(s.glanceDepthAdjustable(), true);
  assert.equal(s.glanceDepth(), -32);

  h.glasses.rayNeoIo = true;
  assert.equal(s.glanceDepthAdjustable(), false);
  assert.equal(s.glanceDepth(), 0);
  assert.equal(h.values.get('glanceboard.depth'), '-32');

  h.glasses.rayNeoIo = false;
  assert.equal(s.glanceDepth(), -32);
});

test('a board hands each widget its region\'s size and its layout\'s padding, and follows the glasses', () => {
  const h = harness();
  let renders = 0;
  const board = new h.GlanceBoard(() => renders++);
  board.start();
  const g2 = board.paint();
  assert.deepEqual([g2.width, g2.height], [576, 288]);
  assert.deepEqual(h.painted.get('system-card'), { width: 288, height: 144, padding: 8 });
  // Calendar fills both right slots: one double-height card.
  assert.deepEqual(h.painted.get('calendar'), { width: 288, height: 288, padding: 8 });

  // Pairing a RayNeo iO: the board is its screen's quarters, less the lines between them.
  h.glasses.rayNeoIo = true;
  const before = renders;
  h.notify();
  assert.equal(renders, before + 1);
  const io = board.paint();
  assert.deepEqual([io.width, io.height], [539, 219]);
  assert.deepEqual(h.painted.get('system-card'), { width: 269, height: 109, padding: 4 });
  assert.deepEqual(h.painted.get('music'), { width: 269, height: 109, padding: 4 });
  assert.deepEqual(h.painted.get('calendar'), { width: 269, height: 219, padding: 4 });
  board.stop();
});

test('the Even card layout keeps the quadrants\' left column and adds a slot for an installed EvenHub app\'s card', () => {
  const h = harness();
  const s = h.settings;
  s.glanceSlotSettings()[2].set('nightscout');
  s.glanceLayoutSetting.set('even-card');
  assert.equal(s.glanceLayout(), layout.EVEN_CARD_LAYOUT);
  assert.equal(s.glanceLayoutSetting.formatValue('even-card'), 'Even card');
  // Top left and bottom left are what 2x2 had there; the card slot starts empty.
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['system-card', 'nightscout', 'none']);
  assert.deepEqual(Array.from(s.glanceSlotSettings()[2].values), ['none']);

  // The card slot offers the cards of installed apps, by the app's name, and nothing else; a widget slot offers no cards.
  h.cards.push({ id: 'evenhub-card:com.example.parcels', name: 'Parcels' }, { id: 'evenhub-card:com.example.text', name: 'Daily Text' });
  const card = s.glanceSlotSettings()[2];
  assert.deepEqual(Array.from(card.values), ['none', 'evenhub-card:com.example.parcels', 'evenhub-card:com.example.text']);
  assert.equal(card.formatValue('evenhub-card:com.example.text'), 'Daily Text');
  assert.equal(card.formatValue('none'), 'Empty');
  assert.ok(Array.from(s.glanceSlotSettings()[0].values).every((value) => !value.startsWith('evenhub-card:')));
  // Which app is installed is not a setting to report.
  assert.equal(card.reportInAnalytics, false);
  assert.equal(s.glanceSlotSettings()[0].reportInAnalytics, undefined);

  card.set('evenhub-card:com.example.text');
  assert.equal(s.glanceSlotSettings()[2].get(), 'evenhub-card:com.example.text');
  // A widget chosen on the left leaves the card alone, and shows in 2x2's left column too.
  s.glanceSlotSettings()[0].set('music');
  assert.deepEqual(Array.from(s.clearConflictingSlots(s.glanceLayout(), 0, 'music')), []);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['music', 'nightscout', 'evenhub-card:com.example.text']);
  s.glanceLayoutSetting.set('2x2');
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['music', 'calendar', 'nightscout', 'calendar']);

  // Uninstalling the app empties the slot; installing it again brings the card back.
  s.glanceLayoutSetting.set('even-card');
  h.cards.length = 0;
  assert.equal(s.glanceSlotSettings()[2].get(), 'none');
  h.cards.push({ id: 'evenhub-card:com.example.text', name: 'Daily Text' });
  assert.equal(s.glanceSlotSettings()[2].get(), 'evenhub-card:com.example.text');
});

test('on the Even card layout the board paints two 223-wide widgets and the card at its own 352x288', () => {
  const h = harness();
  h.cards.push({ id: 'evenhub-card:com.example.parcels', name: 'Parcels' });
  h.settings.glanceLayoutSetting.set('even-card');
  const slots = h.settings.glanceSlotSettings();
  slots[1].set('nightscout');
  slots[2].set('evenhub-card:com.example.parcels');
  const board = new h.GlanceBoard(() => {});
  board.start();
  const image = board.paint();
  assert.deepEqual([image.width, image.height], [576, 288]);
  assert.deepEqual(h.painted.get('system-card'), { width: 223, height: 144, padding: 8 });
  assert.deepEqual(h.painted.get('nightscout'), { width: 223, height: 144, padding: 8 });
  assert.deepEqual(h.painted.get('evenhub-card:com.example.parcels'), { width: 352, height: 288, padding: 8 });
  assert.ok(h.live.has('evenhub-card:com.example.parcels'));

  // A tall widget in both left slots is one 223x288 card.
  slots[0].set('calendar');
  slots[1].set('calendar');
  h.notify();
  board.paint();
  assert.deepEqual(h.painted.get('calendar'), { width: 223, height: 288, padding: 8 });
  board.stop();
  assert.equal(h.live.size, 0);
});
