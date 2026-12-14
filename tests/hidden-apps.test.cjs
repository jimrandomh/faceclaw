const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

/** Transpile one source file and run it in a vm; every import not listed in `modules` is an empty object. */
function load(file, modules = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const context = { exports: {}, require: (name) => modules[name] ?? {}, console }
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context, { filename: file })
  return context.exports
}

function storage() {
  const values = new Map()
  return {
    getStringSetting: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
    setStringSetting: (key, value) => { values.set(key, value) },
    values,
  }
}

test('hiding and unhiding an app is remembered, and reads back as a set', () => {
  const store = storage()
  const hidden = load('app/ui/hidden-apps.ts', { '../native/settings-store': store })
  assert.equal(hidden.getHiddenApps().size, 0)
  assert.equal(hidden.isAppHidden('music'), false)
  hidden.setAppHidden('weather', true)
  hidden.setAppHidden('music', true)
  assert.equal(hidden.isAppHidden('music'), true)
  assert.equal(hidden.isAppHidden(undefined), false)
  assert.equal(store.values.get('launcher.hiddenApps'), '["music","weather"]')
  assert.equal(hidden.getHiddenAppsFingerprint(), '["music","weather"]')
  hidden.setAppHidden('music', false)
  assert.equal(hidden.isAppHidden('music'), false)
  assert.equal(hidden.isAppHidden('weather'), true)
})

test('malformed stored values read as nothing hidden', () => {
  for (const raw of ['not json', '{"a":1}', '[1,null,""]']) {
    const store = storage()
    store.setStringSetting('launcher.hiddenApps', raw)
    const hidden = load('app/ui/hidden-apps.ts', { '../native/settings-store': store })
    assert.equal(hidden.getHiddenApps().size, 0, raw)
  }
})

function switcher() {
  const store = storage()
  const hidden = load('app/ui/hidden-apps.ts', { '../native/settings-store': store })
  const { shell } = load('app/ui/shell/shell.ts', {
    '../hidden-apps': hidden,
    '../../native/frame-timings': { spanCurrent: (_name, run) => run(), runWithFrame: (_id, run) => run() },
    '../menu': { MenuLayer: class {} },
    '../layers': { LayerStack: class { isAtBase() { return true } }, noopLayerActions: {} },
    './geometry': { switcherPosition: () => 'left', sidebarWidth: () => 0 },
    './notification-modal-queue': load('app/ui/shell/notification-modal-queue.ts'),
    './chrome-layer': { ShellChromeLayer: class { statusItems() { return [] } } },
  })
  const window = (id) => ({ windowId: id, appId: id, title: id, closeable: true, handleInput() {}, requestRender() {} })
  const ids = () => Array.from(shell.chromeState().windows, (entry) => entry.windowId)
  return { shell, window, ids, hidden }
}

test('the app switcher skips hidden apps, keeps their windows open, and steps over the gap', () => {
  const { shell, window, ids, hidden } = switcher()
  for (const id of ['launcher', 'music', 'weather', 'timer']) shell.registerWindow(window(id))
  assert.deepEqual(ids(), ['launcher', 'music', 'weather', 'timer'])

  hidden.setAppHidden('music', true)
  assert.deepEqual(ids(), ['launcher', 'weather', 'timer'])
  assert.equal(shell.getWindows().length, 4)

  shell.focusWindow('weather')
  assert.equal(shell.chromeState().selectedIndex, 1)
  shell.moveSelection(1)
  assert.equal(shell.foregroundWindow().windowId, 'timer')
  shell.moveSelection(-1)
  shell.moveSelection(-1)
  assert.equal(shell.foregroundWindow().windowId, 'launcher')

  // A hidden app in front has no icon to highlight; stepping from it lands on the first or last icon.
  shell.focusWindow('music')
  assert.equal(shell.chromeState().selectedIndex, -1)
  shell.moveSelection(1)
  assert.equal(shell.foregroundWindow().windowId, 'launcher')
  shell.focusWindow('music')
  shell.moveSelection(-1)
  assert.equal(shell.foregroundWindow().windowId, 'timer')
})

test('an expanded card follows the visibility of its installed app without losing its own identity', async () => {
  const { shell, window, ids, hidden } = switcher()
  const installed = load('app/apps/evenhub/installed-apps.ts')
  const cards = load('app/apps/evenhub/widget/cards.ts')
  const { openEvenHubCard } = load('app/apps/evenhub/widget/card-window.ts', {
    '../installed-apps': installed,
    './cards': cards,
    './widget-runtime': { widgetRuntime: () => ({ retain() {}, subscribe() {} }) },
    './widget-render': { WidgetPainter: class {} },
    '../../../ui/shell/chrome-layer': { makeImageWindowIcon() {}, windowIcon() {} },
    '../../../ui/shell/in-process-window': {
      YieldAtRootLayer: class {},
      createInProcessWindow: ({ appId, windowId }) => ({ window: { ...window(windowId), appId } }),
    },
  })
  const packageId = 'demo/clock'
  const owner = installed.installedEvenHubAppId(packageId)
  shell.registerWindow(window('launcher'))
  shell.registerWindow(window(owner))
  await openEvenHubCard({
    launchInProcessApp: (_id, _surface, create) => shell.registerWindow(create({}).window),
  }, { name: 'Clock', packageId })
  shell.registerWindow(window('timer'))
  const all = ids()
  assert.equal(all.length, 4)
  hidden.setAppHidden(owner, true)
  assert.deepEqual(ids(), ['launcher', 'timer'])
  assert.equal(shell.getWindows()[2].appId, cards.evenCardId(packageId))
  shell.focusWindow('launcher')
  shell.moveSelection(1)
  assert.equal(shell.foregroundWindow().windowId, 'timer')
  hidden.setAppHidden(owner, false)
  assert.deepEqual(ids(), all)
})
