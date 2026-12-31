/** Transcribe and Translate in their real windows, on a phone that hears what the test says it does. */
const fs = require('node:fs');
const path = require('node:path');
const { appLoader } = require('./app-loader.cjs');

const TERMINUS_16 = path.resolve(__dirname, '../../app/fonts/terminus/ter-u16n.bdf');

function settingsStore(values) {
  const listeners = new Set();
  const read = (key, fallback) => values.has(key) ? values.get(key) : fallback;
  const write = (key, value) => { values.set(key, value); for (const listener of [...listeners]) listener(key); };
  return { getStringSetting: read, getBooleanSetting: read, setStringSetting: write, setBooleanSetting: write,
    onSettingsStoreChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } };
}

/** `phone.hears`: the languages it transcribes by itself. `native`: more stand-ins, or others. */
function listeningApp(module, create, { settings = {}, phone = {}, native = {}, fonts, isIOS = true } = {}) {
  const values = new Map(Object.entries(settings));
  const captures = [], status = new Set(), transcript = new Set();
  let current = { status: 'Listening (on-device)...', listening: true, detail: '' };
  const voiceControlBridge = {
    transcription: null, recording: false, recordingFailed: false, onMicLevel: () => () => {}, onSpeechPause: () => () => {}, onRecordingChange: () => () => {},
    onStatus: (fn) => { status.add(fn); fn(current); return () => status.delete(fn); },
    onTranscript: (fn) => { transcript.add(fn); return () => transcript.delete(fn); },
  };
  const run = (...args) => args.at(-1)();
  const mocks = {
    'native/settings-store': settingsStore(values),
    'native/frame-timings': { span: run, spanCurrent: run, spanAsync: run, runWithFrame: run, startFrame: () => 0, annotateFrame() {}, finishFrame() {}, logFrame() {}, spanStart() {}, spanEnd() {} },
    'native/svg-rasterizer': { rasterizeSvg: () => null },
    'native/voice-control': { voiceControlBridge },
    'native/phone-languages': { phoneSpeechLanguages: () => phone.hears ?? ['en', 'es', 'fr'] },
    'native/whisper-server-stt': { normalizeWhisperServerUrl: (url) => url },
    ...native,
  };
  const { BdfFont } = appLoader(mocks)('graphics/bdffont');
  const font = BdfFont.parse(fs.readFileSync(TERMINUS_16, 'utf8'));
  mocks['graphics/ui-fonts'] = fonts ?? { getDefaultSmallFont: () => font, getDefaultMediumFont: () => font, getDefaultLargeFont: () => font, getUnscaledSmallFont: () => font };
  const load = appLoader(mocks, isIOS ? { isIOS } : { isAndroid: true });
  const { noopLayerActions } = load('ui/layers');
  const app = load(module)[create]({
    actions: { ...noopLayerActions }, submitFrame: async () => {}, setSurfaceVisible() {}, removeSurface() {}, onClosed() {},
    startContinuousVoiceCapture: ({ transcription }) => {
      voiceControlBridge.transcription = transcription ?? { provider: 'onboard', language: '' };
      captures.push(transcription ? `${transcription.provider}:${transcription.language}` : 'default');
    },
    stopContinuousVoiceCapture: () => { voiceControlBridge.transcription = null; captures.push('stop'); },
  });

  const listeningHeader = load('ui/listening-header');
  const { GrayImage } = load('graphics/image');
  const { paintListeningHeader } = listeningHeader, { drawText } = GrayImage.prototype;
  return {
    app, load, captures, values, phone,
    /** What the view shows: its header's status, and all its lines. */
    screen() {
      const lines = [];
      let shown = '';
      listeningHeader.paintListeningHeader = (...args) => { shown = args[3]; return paintListeningHeader(...args); };
      GrayImage.prototype.drawText = function (...args) { lines.push(args[3]); return drawText.apply(this, args); };
      try {
        app.stack.paint();
      } finally {
        listeningHeader.paintListeningHeader = paintListeningHeader;
        GrayImage.prototype.drawText = drawText;
      }
      return { status: shown, text: lines.join('\n') };
    },
    /** The rows of the menu on top; the app's own column of its context menu. */
    rows: () => { const top = app.stack.layers.at(-1); return (top.app ?? top).items; },
    /** Open the context menu and pick a row, then one in the menu that opens, and so on; then close what is left. */
    async choose(...labels) {
      await app.window.handleInput({ type: 'short-then-long-press' }, 0);
      const ctx = { stack: app.stack, actions: { ...noopLayerActions } };
      for (const label of labels) await this.rows().find((item) => item.label === label).onSelect(ctx);
      if (labels.length) app.stack.clearToBase();
    },
    set: (key, value) => mocks['native/settings-store'].setStringSetting(key, value),
    /** The capture that runs is another than the app asked for. */
    runs: (transcription) => { voiceControlBridge.transcription = transcription; },
    say: (state) => { current = { listening: true, detail: '', ...state }; for (const fn of [...status]) fn(current); },
    hear: (text, isFinal = true, more = {}) => { for (const fn of [...transcript]) fn({ text, isFinal, paragraphBreakAfter: isFinal, ...more }); },
  };
}

module.exports = { listeningApp };
