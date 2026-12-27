const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

/** A Shell with nothing but tiltInput. */
function loadShell() {
  const source = ts.createSourceFile('shell.ts', fs.readFileSync(path.join(__dirname, '../app/ui/shell/shell.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const shell = source.statements.find((s) => ts.isClassDeclaration(s) && s.name?.text === 'Shell');
  const method = shell.members.find((s) => s.name?.getText(source) === 'tiltInput');
  const context = { exports: {} };
  vm.runInNewContext(ts.transpileModule(`export class Shell {\n${method.getText(source)}\n}`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports.Shell;
}

test('a tilted hand never clicks, and goes through the switcher wherever it lies', () => {
  const Shell = loadShell();
  const tilts = (state) => {
    const s = Object.assign(new Shell(), { focus: 'window', stack: { isAtBase: () => true }, foregroundWindow: () => state.window }, state);
    return ['up', 'down', 'left', 'right'].map((way) => s.tiltInput(way));
  };
  const swipes = ['swipe-up', 'swipe-down', 'swipe-left'];
  assert.deepEqual(tilts({ focus: 'sidebar' }), ['scroll-up', 'scroll-down', 'swipe-left', 'swipe-right']);
  assert.deepEqual(tilts({ window: { acceptsDirectional: true } }), [...swipes, 'swipe-right']);
  assert.deepEqual(tilts({ window: { acceptsDirectional: true, takesDirections: () => false } }), [...swipes, null], 'a layer that would take it as a click');
  assert.deepEqual(tilts({ window: {} }), [...swipes, null]);
  assert.deepEqual(tilts({ window: undefined }), [...swipes, null]);
  // An overlay has the input, whatever has the focus under it.
  for (const directional of [true, false]) {
    const stack = { isAtBase: () => false, acceptsDirectional: () => directional };
    assert.deepEqual(tilts({ focus: 'sidebar', stack, window: { acceptsDirectional: true } }), [...swipes, directional ? 'swipe-right' : null]);
  }
});
