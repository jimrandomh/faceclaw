// Records that modules keep in the settings store are not setting changes: they repaint nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shellEnv } = require('./helpers/shell-env.cjs');

const RECORDS = {
  'assistant.conversations': 'app/ui/shell/shell.ts',
  'timers.state': 'app/apps/timer/timer-engine.ts',
  'weather.cache': 'app/native/weather.ts',
  'integrations.nightscout.missedBolusLastAlertMs': 'app/apps/nightscout/missed-bolus-monitor.ts',
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test('saving a record tells no one that a setting changed, and a setting still does', async () => {
  const listeners = [];
  const { load } = shellEnv({ native: { 'native/settings-store': {
    getStringSetting: (_key, fallback) => fallback, getBooleanSetting: (_key, fallback) => fallback,
    setStringSetting() {}, setBooleanSetting() {}, onSettingsStoreChanged: (listener) => { listeners.push(listener); },
  } } });
  let changes = 0;
  load('ui/dashboard-settings').onAnySettingChanged(() => { changes++; });
  for (const key of Object.keys(RECORDS)) for (const listener of listeners) listener(key);
  await settle();
  assert.equal(changes, 0);
  for (const listener of listeners) listener('display.uiFont2');
  await settle();
  assert.equal(changes, 1);
});

test('the keys are the ones their modules write', () => {
  for (const [key, file] of Object.entries(RECORDS)) {
    assert.ok(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').includes(`"${key}"`), `${key} in ${file}`);
  }
});
