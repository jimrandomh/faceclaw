const test = require('node:test');
const assert = require('node:assert/strict');
const { appLoader } = require('./helpers/shell-env.cjs');

/** A board with one widget per slot, each recording when it starts and stops. */
function boardWith(definitions) {
  const calls = [];
  const slots = ['a', 'b'].map((id, index) => ({ id, rect: { x: index * 10, y: 0, width: 10, height: 10 } }));
  const layout = { width: 20, height: 10, padding: 0 };
  const load = appLoader({
    'ui/dashboard-settings': { onAnySettingChanged: () => () => {} },
    'apps/glanceboard/glanceboard-settings': { glanceLayout: () => layout, glanceShowLinesSetting: { get: () => false },
      glanceSlotSettings: () => slots.map(({ id }) => ({ get: () => id })) },
    'apps/glanceboard/layout': { dividerLines: () => [],
      resolveGlanceRegions: () => slots.map(({ id, rect }) => ({ choice: id, slots: [id], rect })) },
    'apps/glanceboard/divider-list': {},
    'apps/glanceboard/widgets/index': { glanceWidgetSpans: () => false, findGlanceWidget: id => ({ ...definitions[id],
      create: () => ({ start: () => calls.push(`${id} start`), stop: () => calls.push(`${id} stop`), paint() {} }) }) },
  });
  const { GlanceBoard } = load('apps/glanceboard/board');
  return { board: new GlanceBoard(() => {}), take: () => calls.splice(0) };
}

test('on a board kept ready, only widgets that may run in the dark do', () => {
  const { board, take } = boardWith({ a: {}, b: { onlyWhileShowing: true } });
  board.start(true);
  assert.deepEqual(take(), ['a start']);
  board.paint();
  board.setStandby(false);
  assert.deepEqual(take(), ['b start'], 'the board shows');
  board.setStandby(false);
  assert.deepEqual(take(), []);
  board.setStandby(true);
  assert.deepEqual(take(), ['b stop'], 'hidden again');
  board.stop();
  assert.deepEqual(take(), ['a stop', 'b stop']);
  board.setStandby(false);
  assert.deepEqual(take(), [], 'a stopped board starts nothing');
});

test('a board that is not kept ready starts every widget as it shows', () => {
  const { board, take } = boardWith({ a: {}, b: { onlyWhileShowing: true } });
  board.start();
  assert.deepEqual(take(), ['a start', 'b start']);
});
