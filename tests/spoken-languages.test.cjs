const test = require('node:test');
const assert = require('node:assert/strict');
const { appLoader } = require('./helpers/app-loader.cjs');
const { loader } = require('./helpers/load-typescript.cjs');
const { listeningApp } = require('./helpers/listening-app.cjs');

// Windows left open keep their level meters running.
const opened = [];
test.afterEach(() => { for (const { app } of opened.splice(0)) app.window.close(); });
function transcribe(options) {
  const h = listeningApp('apps/transcribe/transcribe-app', 'createTranscribeAppWindow', options);
  opened.push(h);
  return h;
}
// Settings tell their listeners one turn of the event loop later, and the apps wait until nothing changes any more.
test.beforeEach(({ mock }) => mock.timers.enable({ apis: ['setTimeout'] }));
const typing = ({ mock }) => { mock.timers.tick(300); mock.timers.tick(0); };
const settle = ({ mock }) => { mock.timers.tick(1); mock.timers.tick(1000); };
const KEY = { elevenlabs: 'voice.elevenLabsApiKey', openai: 'voice.openAiApiKey', soniox: 'voice.sonioxApiKey' };

test('every language has a two-letter code, an English name and its own', () => {
  const { SPOKEN_LANGUAGES, SPOKEN_LANGUAGE_CODES } = appLoader({})('speech/languages');
  const names = SPOKEN_LANGUAGE_CODES.map((code) => SPOKEN_LANGUAGES[code].name);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, 63);
  assert.ok(SPOKEN_LANGUAGE_CODES.every((code) => /^[a-z]{2}$/.test(code) && SPOKEN_LANGUAGES[code].own));
});

test('what transcribes a language: the chosen service, else the phone, else a service that is set up', () => {
  const cases = [
    [{}, 'es', 'onboard:es'], [{}, 'fa', null],
    [{ [KEY.openai]: 'k' }, 'es', 'onboard:es'], [{ [KEY.openai]: 'k' }, 'fa', 'whisper:fa'],
    [{ [KEY.openai]: 'k', [KEY.soniox]: 'k', 'voice.provider': 'soniox' }, 'es', 'soniox:es'],
    // The provider chosen has no key.
    [{ 'voice.provider': 'whisper' }, 'fa', null], [{ 'voice.provider': 'whisper' }, 'es', 'onboard:es'],
  ];
  for (const [settings, language, expected] of cases) {
    const choice = transcribe({ settings }).load('speech/engine').chooseEngine(language);
    assert.equal(choice && `${choice.provider}:${choice.language}`, expected, JSON.stringify([settings, language]));
  }
});

test('until a language is chosen Transcribe asks for none and shows the status as it is', () => {
  const h = transcribe();
  assert.deepEqual(h.captures, ['default']);
  assert.equal(h.screen().status, 'Listening (on-device)...');
});

test('a language chosen while listening moves the capture over, starts a line, and is remembered', async () => {
  const h = transcribe({ settings: { [KEY.openai]: 'k' } });
  h.hear('Hello.', false);
  await h.choose('Language', 'فارسی');
  assert.deepEqual(h.captures, ['default', 'whisper:fa']);
  assert.equal(h.screen().status, 'Farsi via OpenAI');
  h.hear('Hello.', true, { paragraphBreakAfter: false });
  h.hear('سلام');
  assert.match(h.screen().text, /Hello\.\nسلام/);
  await h.choose('Language', 'Español');
  assert.equal(h.captures.at(-1), 'onboard:es');
  assert.equal(h.screen().status, 'Spanish', 'no service to name when the phone does it');

  const again = transcribe({ settings: Object.fromEntries(h.values) });
  assert.deepEqual(again.captures, ['onboard:es']);
  await again.choose('Language', 'Default');
  assert.equal(again.captures.at(-1), 'default');
});

test('the phone is asked for its languages when the app opens, not when the list does', () => {
  let asked = 0;
  transcribe({ native: { 'native/phone-languages': { phoneSpeechLanguages: () => { asked++; return []; } } } });
  assert.ok(asked > 0);
});

test('a key typed letter by letter moves the capture once, when it is there', async (t) => {
  const h = transcribe({ settings: { 'transcribe.language': 'fa' } });
  assert.deepEqual(h.captures, ['stop']);
  for (const key of ['s', 'sk', 'sk-1']) { h.set(KEY.openai, key); typing(t); }
  assert.deepEqual(h.captures, ['stop'], 'still typing');
  settle(t);
  assert.deepEqual(h.captures, ['stop', 'whisper:fa']);
});

test('anything but plain listening stays in the header', async () => {
  const h = transcribe({ settings: { 'transcribe.language': 'es' } });
  h.say({ status: 'Downloading on-device speech model… 40%' });
  assert.equal(h.screen().status, 'Downloading on-device speech model… 40%');
});

test('the header goes by the capture that runs, not by the one asked for', () => {
  const h = transcribe({ settings: { [KEY.openai]: 'k', 'voice.provider': 'whisper', 'transcribe.language': 'es' } });
  assert.equal(h.screen().status, 'Spanish via OpenAI');
  h.runs({ provider: 'soniox', language: 'es' });
  assert.equal(h.screen().status, 'Spanish via Soniox', 'another service hears it');
  h.runs({ provider: 'onboard', language: 'es' });
  assert.equal(h.screen().status, 'Spanish', 'it fell back to the phone');
  h.say({ status: 'Listening (OpenAI)...' });
  for (const other of [{ provider: 'whisper', language: 'ja' }, null]) {
    h.runs(other);
    assert.equal(h.screen().status, 'Listening (OpenAI)...', 'listening for something else');
  }
});

test('a provider or key that goes away moves the capture, and ends it when nothing is left', async (t) => {
  const h = transcribe({ settings: { [KEY.openai]: 'k', [KEY.soniox]: 'k', 'voice.provider': 'whisper', 'transcribe.language': 'fa' } });
  const change = async (key, value) => { h.set(key, value); settle(t); return h.captures.at(-1); };
  assert.deepEqual(h.captures, ['whisper:fa']);
  assert.equal(await change('voice.provider', 'soniox'), 'soniox:fa');
  assert.equal(await change(KEY.soniox, ''), 'whisper:fa');
  assert.equal(await change(KEY.openai, ''), 'stop');
  assert.match(h.screen().text, /can't transcribe Farsi/);
  assert.equal(h.captures.length, 4);
});

test('Default follows Settings > Voice too, and a setting that has nothing to do with it interrupts nothing', async (t) => {
  const h = transcribe({ settings: { [KEY.openai]: 'k', 'voice.provider': 'whisper' } });
  h.set('display.brightness', '3');
  h.set(KEY.soniox, 'k');
  h.set('transcribe.mics', '1');
  settle(t);
  assert.deepEqual(h.captures, ['default']);
  h.set(KEY.openai, '');
  settle(t);
  assert.deepEqual(h.captures, ['default', 'default'], 'asked for again, now without the key');
});

test('a language nothing here knows: the app says what it takes, and starts once that is there', async (t) => {
  const h = transcribe();
  h.hear('Hello.');
  await h.choose('Language', 'فارسی');
  assert.equal(h.captures.at(-1), 'stop');
  const { status, text } = h.screen();
  assert.equal(status, 'Farsi');
  assert.match(text.replace(/\n/g, ' '), /Hello\. .*can't transcribe Farsi by itself.*OpenAI/);
  h.set(KEY.openai, 'k');
  settle(t);
  assert.equal(h.captures.at(-1), 'whisper:fa');
  assert.doesNotMatch(h.screen().text, /can't/);

  const count = h.captures.length;
  h.app.window.close();
  opened.pop();
  h.set(KEY.soniox, 'k');
  settle(t);
  assert.deepEqual(h.captures.slice(count), ['stop'], 'nothing starts after closing');
});

test('the list: Default, the language in use and English, then all by their own names, dim where nothing knows them', async () => {
  const h = transcribe({ settings: { 'transcribe.language': 'es' } });
  await h.choose();
  await h.rows().find(({ label }) => label === 'Language').onSelect({ stack: h.app.stack, actions: {} });
  const labels = h.rows().map(({ label }) => label);
  assert.deepEqual(labels.slice(0, 4), ['Default', 'Español', 'English', 'Afrikaans']);
  assert.equal(labels.length, 54);
  assert.equal(new Set(labels).size, 54);
  assert.ok(!labels.some((label) => /[\u0900-\u0eff]/.test(label)), 'none in a script the glasses cannot draw');
  assert.equal(h.app.stack.layers.at(-1).selectedIndex, 1);
  const { GrayImage } = h.load('graphics/image');
  const shade = (label) => {
    const image = new GrayImage(300, 30), shades = [];
    image.drawText = (...args) => shades.push(args[4]);
    h.rows().find((row) => row.label === label).render({ image, x: 0, y: 0, width: 300 });
    return shades[0];
  };
  assert.ok(shade('فارسی') < shade('Français'));
});

test("the iPhone's language detection is only asked about languages it knows", () => {
  const asked = [];
  const { detectLanguage } = loader({ FaceclawTranslation: { languageOfAmong: (_text, among) => { asked.push(among.join()); return among[1]; } } }, {
    './settings-store': {}, './speech-analyzer-stt.ios': {},
  })('app/native/phone-languages.ios.ts');
  assert.equal(detectLanguage('How are you?', ['es', 'en']), 'en');
  assert.equal(detectLanguage('Hvordan går det?', ['en', 'no']), 'no');
  // Given Swahili and English it says English, whatever the text.
  assert.equal(detectLanguage('Habari za asubuhi', ['sw', 'en']), null);
  assert.deepEqual(asked, ['es,en', 'en,nb']);
});

test("the iPhone's languages are asked for once, kept for the next launch, and in our codes", () => {
  const values = new Map(), writes = [];
  const store = { getStringSetting: (key, fallback) => values.get(key) ?? fallback, setStringSetting: (key, value) => { writes.push(value); values.set(key, value); } };
  const phone = (supported, languages) => {
    let asked = 0;
    const { phoneSpeechLanguages } = loader({}, {
      './settings-store': store,
      './speech-analyzer-stt.ios': { speechAnalyzerSupported: () => supported, loadSpeechAnalyzerLanguages: (done) => { asked++; done(languages); } },
    })('app/native/phone-languages.ios.ts');
    return { get: () => [...phoneSpeechLanguages()], asked: () => asked };
  };
  const first = phone(true, ['en', 'nb']);
  assert.deepEqual(first.get(), []);
  assert.deepEqual([first.get(), first.asked()], [['en', 'no'], 1]);
  const next = phone(true, ['en', 'nb']);
  assert.deepEqual(next.get(), ['en', 'no']);
  assert.equal(writes.length, 1, 'the same answer changes no setting');
  assert.deepEqual(phone(false, []).get(), [], 'an iPhone without the engine knows none');
});
