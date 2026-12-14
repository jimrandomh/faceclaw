const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const rules = require('../.test-build/app/g2/wake-gestures.js');
const { WAKE_GESTURES, WAKE_DESTINATIONS, repairWakeGestures, wakeGesturesValid } = rules;

const map = (doubleTap, hold, shortThenLong) => ({ 'double-tap': doubleTap, hold, 'short-then-long': shortThenLong });

test('a set with a gesture that opens the app switcher or the last app is left alone', () => {
  for (const doubleTap of WAKE_DESTINATIONS) for (const hold of WAKE_DESTINATIONS) for (const shortThenLong of WAKE_DESTINATIONS) {
    const gestures = map(doubleTap, hold, shortThenLong);
    const valid = [doubleTap, hold, shortThenLong].some(d => d === 'switcher' || d === 'last-app');
    assert.equal(wakeGesturesValid(gestures), valid);
    const repaired = repairWakeGestures(gestures);
    assert.equal(wakeGesturesValid(repaired), true);
    if (valid) assert.equal(repaired, gestures);
    // Only ever one gesture moves.
    else assert.equal(WAKE_GESTURES.filter(gesture => repaired[gesture] !== gestures[gesture]).length, 1);
  }
});

test('choosing away the last way into the regular UI moves it to the gesture that repeats the choice', () => {
  // Double-tap was the way in; setting it to what short-then-long does swaps the two.
  assert.deepEqual(repairWakeGestures(map('glanceboard', 'voice', 'glanceboard'), 'double-tap', 'last-app'),
    map('glanceboard', 'voice', 'last-app'));
  assert.deepEqual(repairWakeGestures(map('voice', 'voice', 'glanceboard'), 'double-tap', 'switcher'),
    map('voice', 'switcher', 'glanceboard'));
  assert.deepEqual(repairWakeGestures(map('voice', 'glanceboard', 'glanceboard'), 'hold', 'switcher'),
    map('voice', 'glanceboard', 'switcher'), 'the changed gesture keeps its new choice');
  // The other two repeat each other, or all three match: the least used gesture gives way.
  assert.deepEqual(repairWakeGestures(map('voice', 'glanceboard', 'glanceboard'), 'double-tap', 'last-app'),
    map('voice', 'glanceboard', 'last-app'));
  assert.deepEqual(repairWakeGestures(map('voice', 'voice', 'voice'), 'double-tap', 'switcher'),
    map('voice', 'voice', 'switcher'));
  assert.deepEqual(repairWakeGestures(map('voice', 'voice', 'voice'), 'short-then-long', 'switcher'),
    map('voice', 'switcher', 'voice'));
});

test('a stored set that breaks the rule reads with a repeated gesture on the app switcher', () => {
  assert.deepEqual(repairWakeGestures(map('voice', 'glanceboard', 'glanceboard')), map('voice', 'glanceboard', 'switcher'));
  assert.deepEqual(repairWakeGestures(map('glanceboard', 'glanceboard', 'voice')), map('glanceboard', 'switcher', 'voice'));
  assert.deepEqual(repairWakeGestures(map('voice', 'voice', 'voice')), map('voice', 'voice', 'switcher'));
  // What the gesture did before would not help either: the app switcher it is.
  assert.deepEqual(repairWakeGestures(map('voice', 'voice', 'glanceboard'), 'double-tap', 'glanceboard'),
    map('voice', 'switcher', 'glanceboard'));
});

test('a plain wake lands where the first gesture that opens the regular UI does', () => {
  assert.equal(rules.regularUiDestination(map('voice', 'last-app', 'switcher')), 'last-app');
  assert.equal(rules.regularUiDestination(map('switcher', 'last-app', 'last-app')), 'switcher');
  assert.equal(rules.regularUiDestination(map('glanceboard', 'voice', 'last-app')), 'last-app');
  assert.equal(rules.otherRegularUi('switcher'), 'last-app');
  assert.equal(rules.otherRegularUi('last-app'), 'switcher');
});

test('input events map onto the wake gestures', () => {
  assert.equal(rules.wakeGestureForInput('double-click'), 'double-tap');
  assert.equal(rules.wakeGestureForInput('long-press'), 'hold');
  assert.equal(rules.wakeGestureForInput('short-then-long-press'), 'short-then-long');
  for (const type of ['click', 'long-press-release', 'scroll-up', 'display-wake', 'head-tilt']) {
    assert.equal(rules.wakeGestureForInput(type), null, type);
  }
});

test('Listen until offers Release only where a held gesture starts voice input', () => {
  const none = map('switcher', 'glanceboard', 'last-app');
  assert.equal(rules.wakeGesturesStartVoice(none), false);
  const doubleTapOnly = map('voice', 'glanceboard', 'last-app');
  assert.equal(rules.wakeGesturesStartVoice(doubleTapOnly), true);
  assert.deepEqual([...rules.listenUntilChoices(doubleTapOnly)], ['silence', 'tap']);
  assert.equal(rules.defaultListenUntil(doubleTapOnly), 'silence');
  for (const held of [map('switcher', 'voice', 'last-app'), map('switcher', 'glanceboard', 'voice'), map('voice', 'voice', 'switcher')]) {
    assert.deepEqual([...rules.listenUntilChoices(held)], ['release', 'silence', 'tap']);
    assert.equal(rules.defaultListenUntil(held), 'release');
  }
  // A double-tap has no press to let go.
  assert.equal(rules.listenUntilFor('double-tap', 'release'), 'silence');
  assert.equal(rules.listenUntilFor('hold', 'release'), 'release');
  assert.equal(rules.listenUntilFor('short-then-long', 'release'), 'release');
  for (const gesture of WAKE_GESTURES) for (const setting of ['silence', 'tap']) {
    assert.equal(rules.listenUntilFor(gesture, setting), setting);
  }
});

/** The real settings (wake-gesture-settings.ts over the real ConfigSettingEnum) on an in-memory settings store. */
function settingsEnv(stored = {}) {
  const store = new Map(Object.entries(stored));
  const settingsStore = { onSettingsStoreChanged() {},
    getStringSetting: (key, fallback) => store.get(key) ?? fallback, setStringSetting: (key, value) => store.set(key, value),
    getBooleanSetting: (key, fallback) => store.get(key) ?? fallback, setBooleanSetting: (key, value) => store.set(key, value) };
  const run = (file, require) => {
    const sandbox = { exports: {}, global: { isIOS: false }, setTimeout: fn => fn(), require };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, sandbox);
    return sandbox.exports;
  };
  const dashboardSettings = run('app/ui/dashboard-settings.ts',
    id => id.includes('settings-store') ? settingsStore : { Layer: class {}, ASSISTANT_MODEL_CHOICES: [] });
  const settings = run('app/ui/wake-gesture-settings.ts', id => {
    if (id === './dashboard-settings') return dashboardSettings;
    if (id === '../native/settings-store') return settingsStore;
    if (id === '../g2/wake-gestures') return rules;
    if (id === '../apps/glanceboard/configuration') return { GLANCEBOARD_ENABLED_KEY: 'glanceboard.enabled',
      isGlanceboardEnabled: () => store.get('glanceboard.enabled') ?? false };
    throw new Error(`Unstubbed import: ${id}`);
  });
  return { store, settings, read: () => ({ ...settings.wakeGestures() }),
    labels: () => WAKE_GESTURES.map(gesture => settings.wakeGestureSettings[gesture].displayValue()) };
}

test('until a gesture is set, the settings read as what the gestures did before', () => {
  // A fresh install: double-tap wakes into the switcher, and a hold goes to the Glanceboard, which is off.
  let env = settingsEnv();
  assert.deepEqual(env.read(), map('switcher', 'glanceboard', 'glanceboard'));
  assert.deepEqual(env.labels(), ['App switcher', 'Glanceboard (off)', 'Glanceboard (off)']);
  assert.equal(env.settings.wakeGesturesStartVoiceInput(), false);
  // Wake into last app, and the Glanceboard on with its long press.
  env = settingsEnv({ 'display.wakeToLastApp': true, 'glanceboard.enabled': true });
  assert.deepEqual(env.read(), map('last-app', 'glanceboard', 'glanceboard'));
  assert.deepEqual(env.labels(), ['Last app', 'Glanceboard', 'Glanceboard']);
  // The Glanceboard on, but not on a long press: the hold opens the regular UI a double-tap does not.
  env = settingsEnv({ 'glanceboard.enabled': true, 'glanceboard.showOnLongPress': false });
  assert.deepEqual(env.read(), map('switcher', 'last-app', 'last-app'));
  // Off, Show on long press changed nothing; nor does it now.
  env = settingsEnv({ 'glanceboard.showOnLongPress': false });
  assert.deepEqual(env.read(), map('switcher', 'glanceboard', 'glanceboard'));
});

test('setting a gesture stores it, and moves another when no gesture would open the regular UI', () => {
  const env = settingsEnv({ 'display.wakeToLastApp': true });
  const { wakeGestureSettings: gestures } = env.settings;
  assert.equal(gestures.hold.set('voice'), 'voice');
  assert.deepEqual(env.read(), map('last-app', 'voice', 'glanceboard'));
  assert.deepEqual([...env.store.keys()].filter(key => key.startsWith('wakeGestures.')), ['wakeGestures.hold'],
    'gestures left alone keep following what they did before');
  // Double-tap gives up the last app for what short-then-long does: short-then-long takes the last app over.
  assert.equal(gestures['double-tap'].set('glanceboard'), 'glanceboard');
  assert.deepEqual(env.read(), map('glanceboard', 'voice', 'last-app'));
  assert.equal(env.store.get('wakeGestures.shortThenLong'), 'last-app');
  assert.equal(gestures['short-then-long'].get(), 'last-app');
  // And back: nothing else moves while the rule holds.
  gestures['double-tap'].set('switcher');
  assert.deepEqual(env.read(), map('switcher', 'voice', 'last-app'));
});

test('a stored set that breaks the rule reads repaired, in the rows too', () => {
  const env = settingsEnv({ 'wakeGestures.doubleTap': 'voice', 'wakeGestures.hold': 'voice', 'wakeGestures.shortThenLong': 'glanceboard',
    'glanceboard.enabled': true });
  assert.deepEqual(env.read(), map('voice', 'switcher', 'glanceboard'));
  assert.deepEqual(env.labels(), ['Voice input', 'App switcher', 'Glanceboard']);
  assert.equal(env.store.get('wakeGestures.hold'), 'voice', 'reading stores nothing');
});

test('Listen until follows the gestures: Release while a held one starts voice input', () => {
  const env = settingsEnv();
  const { wakeGestureSettings: gestures, wakeListenUntilSetting: listenUntil } = env.settings;
  gestures['double-tap'].set('voice');
  assert.deepEqual(env.read(), map('voice', 'glanceboard', 'switcher'));
  assert.equal(env.settings.wakeGesturesStartVoiceInput(), true);
  assert.deepEqual([...listenUntil.values].map(value => listenUntil.displayValue(value)), ['Silence', 'Tap']);
  assert.equal(listenUntil.get(), 'silence');
  gestures.hold.set('voice');
  assert.deepEqual([...listenUntil.values].map(value => listenUntil.displayValue(value)), ['Release', 'Silence', 'Tap']);
  assert.equal(listenUntil.get(), 'release');
  assert.equal(env.settings.wakeListenUntil('hold'), 'release');
  assert.equal(env.settings.wakeListenUntil('double-tap'), 'silence');
  listenUntil.set('tap');
  assert.equal(env.settings.wakeListenUntil('hold'), 'tap');
  assert.equal(env.settings.wakeListenUntil('double-tap'), 'tap');
  // A stored Release does not apply while only the double-tap starts voice input, and comes back with a held gesture.
  listenUntil.set('release');
  gestures.hold.set('glanceboard');
  assert.equal(listenUntil.get(), 'silence');
  gestures['short-then-long'].set('voice');
  assert.equal(listenUntil.get(), 'release');
});
