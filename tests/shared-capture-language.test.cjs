const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

/** The Android controller's own fields and methods for continuous capture, without the rest of it. */
function controller(context) {
  const source = ts.createSourceFile('controller.ts', fs.readFileSync('app/g2/dashboard-controller.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const { members } = source.statements.find(node => ts.isClassDeclaration(node) && node.name.text === 'DashboardController');
  const names = ['continuousClients', 'transcriptionChoices', 'startContinuousVoiceCapture', 'stopContinuousVoiceCapture', 'transcriptionChoice'];
  const own = members.filter(node => names.includes(node.name?.getText(source))).map(node => node.getText(source));
  const exports = {};
  vm.runInNewContext(ts.transpileModule(`export class Harness { ${own.join('\n')} }`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports, ...context });
  return new exports.Harness();
}

test('Android: of the windows open, the one that asked last decides the language', () => {
  const heard = [];
  const c = controller({ voiceControlBridge: { stopContinuousCapture() {} } });
  Object.assign(c, { syncContinuousRecording() {}, ensureContinuousCapture() {}, syncContinuousClaim() {},
    retargetContinuousCapture() { heard.push(this.transcriptionChoice()?.language ?? 'default'); } });
  const ask = (client, language) => c.startContinuousVoiceCapture(client, { transcription: language && { provider: 'soniox', language } });
  ask('transcribe', 'es');
  ask('translate', 'fr');
  assert.equal(heard.at(-1), 'fr');
  ask('translate', 'ja');
  assert.equal(heard.at(-1), 'ja');
  ask('transcribe', 'de');
  assert.equal(heard.at(-1), 'de');
  c.stopContinuousVoiceCapture('transcribe');
  assert.equal(heard.at(-1), 'ja', 'back to the one still open');
  ask('transcribe', undefined);
  assert.equal(heard.at(-1), 'ja', 'the default gives way to a language');
  c.stopContinuousVoiceCapture('translate');
  assert.equal(heard.at(-1), 'default');
});
