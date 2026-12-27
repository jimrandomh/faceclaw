const test = require('node:test');
const assert = require('node:assert/strict');
const { listeningApp } = require('./helpers/listening-app.cjs');

const KEY = { openai: 'voice.openAiApiKey', soniox: 'voice.sonioxApiKey' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Windows left open keep their clocks running.
const open = new Set();
test.afterEach(() => { for (const app of open) app.window.close(); open.clear(); });

/** `phone`: what it hears, the pairs it translates, whether its language model is ready, and what it takes a text for. */
function translate({ settings = {}, phone = {} } = {}) {
  const state = { hears: ['en', 'es', 'fr'], pairs: {}, model: false, detects: null, ...phone };
  const requests = [], downloads = [], known = new Set();
  /** Each way to translate takes its requests here; the test answers them. */
  const translator = (id) => (options) => {
    const request = { id, text: options.text ?? options.messages[0].content, system: options.system, options, cancelled: false,
      done: (text) => options.onDone(options.messages ? { text } : text) };
    requests.push(request);
    return { cancel() { request.cancelled = true; } };
  };
  const h = listeningApp('apps/translate/translate-app', 'createTranslateAppWindow', { settings, native: {
    'native/phone-languages': {
      phoneSpeechLanguages: () => state.hears,
      detectLanguage: () => state.detects,
      phoneTranslationStatus: (from, to, onKnown) => { known.add(onKnown); return state.pairs[`${from}>${to}`] ?? 'unsupported'; },
      translateOnPhone: translator('phone'),
      downloadPhoneTranslation: (from, to, done) => downloads.push({ from, to, done }),
    },
    'native/local-llm': { isLocalModelReady: () => state.model, isLocalModelSupported: () => true, LOCAL_MODEL: { id: 'local', label: 'Apple Intelligence' }, streamLocalModel: translator('local') },
    'native/openai': { streamOpenAiResponse: translator('openai') },
    'native/openai-chat': { isVeniceApiBaseUrl: () => false },
    'native/anthropic': {},
  } });
  open.add(h.app);
  return { ...h, state, requests, downloads,
    tap: () => h.app.window.handleInput({ type: 'click' }, 0),
    text: () => h.screen().text.replace(/\n/g, ' '),
    /** The phone found out about its languages. */
    phoneKnows: (pairs) => { Object.assign(state.pairs, pairs); for (const fn of [...known]) fn(); } };
}
const BOTH = { 'translate.language': 'es', 'translate.direction': 'both' };
const PAIRS = (status) => ({ 'es>en': status, 'en>es': status });

test('out of the box: whatever is spoken goes into English, and a tap changes nothing', async () => {
  const h = translate({ settings: { [KEY.openai]: 'k' } });
  assert.deepEqual(h.captures, ['whisper:']);
  assert.equal(h.screen().status, 'Any language → English via OpenAI');
  h.hear('Bonjour');
  assert.match(h.requests[0].text, /^Translate this speech into English:/);
  await h.tap();
  assert.deepEqual(h.captures, ['whisper:']);
});

test('a conversation: each side into the other language, by the engine, the letters, or the model itself', () => {
  const h = translate({ settings: { ...BOTH, 'translate.language': 'ru', [KEY.openai]: 'k' } });
  assert.deepEqual(h.captures, ['whisper:ru,en']);
  assert.equal(h.screen().status, 'Russian ↔ English via OpenAI');
  const asked = (...heard) => { h.hear(...heard); const { text } = h.requests.at(-1); h.requests.at(-1).done('...'); return text; };
  assert.match(asked('Который час?'), /this Russian speech into English:/);
  assert.match(asked('Half past ten.'), /this English speech into Russian:/);
  assert.match(asked('OK', true, { language: 'ru' }), /this Russian speech into English:/, 'the engine knows better than the letters');

  const same = translate({ settings: { ...BOTH, [KEY.openai]: 'k', 'voice.provider': 'whisper' } });
  same.hear('Hola');
  assert.match(same.requests[0].text, /this speech into English, or into Spanish if it is English:/);
  same.requests[0].done('Hello');
  same.state.detects = 'en';
  same.hear('How are you?');
  assert.match(same.requests[1].text, /this English speech into Spanish:/);
});

test('without a key: the phone hears and translates, its language model only finished speech', async () => {
  const h = translate({ settings: { 'translate.language': 'es' }, phone: { model: true } });
  assert.deepEqual(h.captures, ['onboard:es']);
  assert.equal(h.screen().status, 'Spanish → English');
  h.hear('Dónde está', false);
  assert.equal(h.requests.length, 0);
  h.hear('¿Dónde está la estación?');
  assert.deepEqual(h.requests.map(({ id }) => id), ['local']);
  h.requests[0].done('Where is the station?');
  h.phoneKnows(PAIRS('installed'));
  h.hear('Gracias', false);
  assert.equal(h.requests[1].id, 'phone', 'its translation takes speech as it comes');
  await h.tap();
  await h.tap();
  assert.deepEqual(h.captures, ['onboard:es', 'onboard:es,en', 'onboard:en']);
  assert.equal(h.screen().status, 'English → Spanish');
});

test('a direction that does not work says why, and a tap goes on to the next', async () => {
  const h = translate({ settings: { 'translate.language': 'fa' }, phone: { model: true } });
  assert.deepEqual(h.captures, ['stop']);
  assert.equal(h.screen().status, 'Farsi → English');
  assert.match(h.text(), /can't transcribe Farsi by itself.*Tap for Farsi ↔ English/);
  await h.tap();
  assert.match(h.text(), /can't transcribe Farsi by itself.*Tap for English → Farsi/);
  await h.tap();
  assert.equal(h.captures.at(-1), 'onboard:en');
  h.set('translate.to', 'fa');
  await settle();
  assert.equal(h.captures.at(-1), 'stop');
  assert.match(h.text(), /same language twice/);
});

test('any language with nothing to hear it: says what it takes, and a key put in starts it', async () => {
  const h = translate({ phone: { model: true } });
  assert.match(h.text(), /which language is spoken.*Choose it in the app menu.*Tap to check again/);
  h.set(KEY.openai, 'k');
  await settle();
  assert.equal(h.captures.at(-1), 'whisper:');
});

test('the header goes by the capture that runs, not by the one asked for', () => {
  const h = translate({ settings: { ...BOTH, [KEY.openai]: 'k', 'voice.provider': 'whisper' } });
  assert.equal(h.screen().status, 'Spanish ↔ English via OpenAI');
  h.runs({ provider: 'soniox', language: 'es,en' });
  assert.equal(h.screen().status, 'Spanish ↔ English via Soniox');
  h.say({ status: 'Listening (Soniox)...' });
  h.runs({ provider: 'soniox', language: 'ja' });
  assert.equal(h.screen().status, 'Listening (Soniox)...', 'another window decides what is listened for');
});

test('a key that goes away moves the capture at once, in a conversation too; other settings leave it alone', async () => {
  const h = translate({ settings: { ...BOTH, [KEY.openai]: 'k', [KEY.soniox]: 'k', 'voice.provider': 'soniox' }, phone: { hears: ['en'] } });
  h.set('display.brightness', '3');
  h.set('translate.showOriginal', true);
  await settle();
  assert.deepEqual(h.captures, ['soniox:es,en']);
  h.set(KEY.soniox, '');
  await settle();
  assert.equal(h.captures.at(-1), 'whisper:es,en');
  h.set(KEY.openai, '');
  await settle();
  assert.equal(h.captures.at(-1), 'stop');
  assert.equal(h.captures.length, 3);
});

test('goes on to the next translator when one fails, and passes it over for a while', () => {
  const h = translate({ settings: { 'translate.language': 'es', [KEY.openai]: 'k' }, phone: { model: true, pairs: PAIRS('installed') } });
  h.hear('Hola');
  h.requests[0].options.onError('no network');
  assert.match(h.screen().status, /no network/);
  h.requests[1].options.onError('not now');
  assert.deepEqual(h.requests.map(({ id }) => id), ['openai', 'phone', 'local']);
  h.requests[2].done('Hello');
  assert.equal(h.screen().status, 'Spanish → English');
  h.hear('Gracias');
  assert.equal(h.requests[3].id, 'local', 'the only one that has not just failed');
});

test('a declined text goes to the next translator without passing over the first', () => {
  const h = translate({ settings: { 'translate.language': 'es', [KEY.openai]: 'k' }, phone: { model: true } });
  h.hear('Hola');
  h.requests[0].options.onDone({ text: '', stopReason: 'refusal' });
  h.requests[1].done('Hello');
  h.hear('Gracias');
  assert.deepEqual(h.requests.map(({ id }) => id), ['openai', 'local', 'openai']);
});

test('a translation language is downloaded from the menu, and translating starts once it is there', async () => {
  const h = translate({ settings: BOTH, phone: { pairs: PAIRS('supported') } });
  assert.match(h.text(), /Nothing here can translate Spanish into English yet.*choose Download in the app menu/);
  await h.choose('Download Spanish ↔ English');
  assert.deepEqual([h.downloads[0].from, h.downloads[0].to], ['es', 'en']);
  assert.match(h.screen().status, /^Confirm the download/);
  h.downloads[0].done('cancelled');
  assert.equal(h.screen().status, 'Not downloaded: cancelled');
  h.phoneKnows(PAIRS('installed'));
  h.downloads[0].done('');
  assert.equal(h.captures.at(-1), 'onboard:es,en');
  await h.choose();
  assert.ok(h.rows().every(({ label }) => !label.startsWith('Download')));
});

test('what the phone finds out after the window closed does not turn the microphone on again', () => {
  const h = translate({ settings: { 'translate.language': 'es' } });
  h.app.window.close();
  const before = h.captures.length;
  h.phoneKnows(PAIRS('installed'));
  assert.equal(h.captures.length, before);
});

test('the languages and the direction are set in the app menu', async () => {
  const h = translate({ settings: { [KEY.openai]: 'k' } });
  await h.choose();
  assert.ok(!h.rows().some(({ label }) => label === 'Direction'), 'nothing goes into any language');
  h.app.stack.clearToBase();
  await h.choose('They speak', 'Deutsch');
  await h.choose('I speak', 'Français');
  await h.choose('Direction', 'German ↔ French');
  await settle();
  assert.equal(h.screen().status, 'German ↔ French via OpenAI');
  assert.equal(h.captures.at(-1), 'whisper:de,fr');
});

test('the language of a text goes by most of its words, those of the other being loans', () => {
  const { languageByScript: of } = translate().load('speech/languages');
  const pair = ['fa', 'en'];
  assert.equal(of('سلام', pair), 'fa');
  assert.equal(of('Hello there', pair), 'en');
  assert.equal(of('من فردا یک meeting مهم دارم', pair), 'fa');
  assert.equal(of('meeting داریم', pair), 'fa', 'a tie goes to the language that borrows');
  assert.equal(of('Her name is زهرا', pair), 'en');
  assert.equal(of('12:30', pair), null);
  assert.equal(of('Hola', ['es', 'en']), null, 'same letters');
  assert.equal(of('東京に行きます', ['zh', 'ja']), 'ja');
});
