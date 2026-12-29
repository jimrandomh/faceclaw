const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const loader = require('../scripts/ios-presentation-hmr.cjs');

const leaf = './app/apps/launcher/_launcher-entry-icon.ts';
const liveSync = Symbol.for('OriginalLiveSync');

function install() {
  const calls = [];
  const applied = [];
  const globals = {
    [liveSync](...args) { calls.push(args); },
  };
  const hot = {
    async apply(modules) {
      assert.equal(this, hot);
      applied.push(modules);
      return modules;
    },
  };
  loader.call({
    getOptions: () => ({ modules: [leaf] }),
    callback(error, output) {
      assert.equal(error, null);
      vm.runInNewContext(output, { module: { hot }, global: globals });
    },
  }, '');
  return { calls, applied, globals, hot };
}

test('iOS presentation HMR keeps the current native root view', async () => {
  const { calls, globals, hot } = install();
  const updated = [leaf];
  assert.equal(await hot.apply(updated), updated);
  globals[liveSync]();
  assert.deepEqual(calls, []);
  globals[liveSync]();
  assert.deepEqual(calls, [[]]);
});

test('iOS LiveSync still refreshes the view for mixed, empty and contextual updates', async () => {
  const { calls, applied, globals, hot } = install();
  const mixed = [leaf, './app/phone-ui/main-page.ios.ts'];
  await hot.apply(mixed);
  globals[liveSync]();
  await hot.apply([]);
  globals[liveSync]();
  await hot.apply([leaf]);
  const context = { path: 'app.css', type: 'style' };
  globals[liveSync](context);
  assert.deepEqual(applied, [mixed, [], [leaf]]);
  assert.deepEqual(calls, [[], [], [context]]);
});
