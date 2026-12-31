// How scripts on computers reach the phone: the shell script the computer runs, in
// every shell found here, and the phone's side of it against computers that
// are off, slow, or hostile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { teleprompter, tempDir: home, connection, wait, until } = require('./helpers/teleprompter.cjs');
const { appLoader } = require('./helpers/app-window-env.cjs');

const load = appLoader({});
const { feedCommand, FeedReader, MAX_SCRIPT_BYTES } = load('apps/teleprompter/script-feed');
const folderOf = (dir) => path.join(dir, '.faceclaw', 'teleprompter');
function put(dir, files) {
  fs.mkdirSync(folderOf(dir), { recursive: true });
  let at = Date.now() / 1000 - 1000;
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(folderOf(dir), name), text);
    fs.utimesSync(path.join(folderOf(dir), name), at, at++);
  }
}
const encode = (text) => Buffer.from(text).toString('base64');
const computerRows = (app) => app.rows().filter((label) => label !== 'Open a file');

const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash', '/bin/tcsh', '/opt/homebrew/bin/fish'].filter((shell) => fs.existsSync(shell));
for (const shellPath of SHELLS) {
  test(`scripts arrive, change and go with ${shellPath} as the login shell`, async () => {
    const mac = home();
    put(mac, { 'Old one.txt': 'first', 'Ökonomie.txt': 'grüß euch', 'New $(touch pwned) `id` "q" & ;.md': 'latest words here' });
    const app = teleprompter({ computers: { mac }, shellPath });
    try {
      await until(() => computerRows(app).length === 3, 'the list');
      assert.deepEqual(computerRows(app), ['New $(touch pwned) `id` "q" & ;', 'Ökonomie', 'Old one']);
      // Some shells keep files of their own in a new home.
      for (const dir of [mac, folderOf(mac)]) assert.ok(!fs.existsSync(path.join(dir, 'pwned')), 'a file name was run');
      fs.rmSync(path.join(folderOf(mac), 'Old one.txt'));
      fs.writeFileSync(path.join(folderOf(mac), 'Another.txt'), 'x');
      await until(() => computerRows(app)[0] === 'Another', 'the change');
      assert.ok(!computerRows(app).includes('Old one'));
      await app.send('click');
      assert.equal(app.top().constructor.name, 'TeleprompterReaderLayer');
    } finally { app.close(); }
  });
}

test('only real script files of a sane size are sent, however they are named', async () => {
  const mac = home();
  put(mac, { 'Good.txt': 'yes', '-n.txt': 'dash', 'a  two  spaces.txt': 'spaces', 'line\nbreak.txt': 'odd', '.hidden.txt': 'no', 'image.png': 'no',
    'Huge.txt': 'x'.repeat(MAX_SCRIPT_BYTES + 1), 'Largest.txt': 'x '.repeat(MAX_SCRIPT_BYTES / 2) });
  fs.writeFileSync(path.join(mac, 'secret'), 'secret');
  fs.symlinkSync(path.join(mac, 'secret'), path.join(folderOf(mac), 'Link.txt'));
  fs.mkdirSync(path.join(folderOf(mac), 'Folder.txt'));
  const app = teleprompter({ computers: { mac } });
  try {
    await until(() => computerRows(app).length === 4, 'the list');
    assert.deepEqual(computerRows(app).sort(), ['-n', 'Good', 'Largest', 'a  two  spaces']);
    await wait(100);
    const { AgentScripts } = app.load('apps/teleprompter/agent-scripts');
    const stored = new AgentScripts();
    assert.equal(stored.read(stored.list().find(({ title }) => title === 'Largest').sum).length, MAX_SCRIPT_BYTES);
  } finally { app.close(); }
});

test('no folder yet, then the first script', async () => {
  const mac = home();
  const app = teleprompter({ computers: { mac } });
  try {
    await wait(200);
    assert.deepEqual(computerRows(app), []);
    put(mac, { 'First.txt': 'hello' });
    await until(() => computerRows(app)[0] === 'First', 'the first script');
  } finally { app.close(); }
});

test('many scripts: the newest fifty', async () => {
  const mac = home();
  put(mac, Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Script ${i}.txt`, `text ${i}`])));
  const app = teleprompter({ computers: { mac } });
  try {
    await until(() => computerRows(app).length > 1, 'the list');
    assert.equal(computerRows(app).length, 50);
    assert.equal(computerRows(app)[0], 'Script 59');
  } finally { app.close(); }
});

test('scripts being replaced while they are fetched always arrive whole', async () => {
  const mac = home();
  put(mac, { 'Live.txt': 'a' });
  const app = teleprompter({ computers: { mac } });
  const { AgentScripts } = app.load('apps/teleprompter/agent-scripts');
  let n = 0;
  const writer = setInterval(() => {
    const file = path.join(folderOf(mac), 'Live.txt'), letter = 'abcdefgh'[n++ % 8];
    fs.writeFileSync(`${file}.tmp`, letter.repeat(200_000 + n)); fs.renameSync(`${file}.tmp`, file);
  }, 400);
  try {
    let checked = 0;
    for (const end = Date.now() + 6500; Date.now() < end; await wait(50)) {
      const stored = new AgentScripts();
      for (const { sum } of stored.list()) { assert.match(stored.read(sum), /^(.)\1*$/); checked++; }
    }
    assert.ok(checked > 0, "something arrived");
  } finally { clearInterval(writer); app.close(); }
});

test('what was fetched is there without the computer, and the list says it is offline', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': 'good evening everyone' });
  const online = teleprompter({ computers: { mac } });
  await until(() => computerRows(online)[0] === 'Talk', 'the list');
  online.close();

  const off = teleprompter({ root: online.root, computers: { mac: ({ listener }) => { setImmediate(() => listener.onFailure({ kind: 'network', message: 'timed out' })); return { send() {}, close() {} }; } } });
  try {
    assert.deepEqual(computerRows(off), ['Talk'], 'at once, before any computer answers');
    assert.equal(off.home.layout.footer(), '');
    await until(() => off.home.layout.footer() === 'Offline', 'the notice');
    await off.send('click');
    assert.equal(off.top().constructor.name, 'TeleprompterReaderLayer');
  } finally { off.close(); }
});

test('a computer that never answers holds up neither the list nor the others', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': 'hello' });
  const closed = [];
  const app = teleprompter({ computers: { silent: () => ({ send() {}, close: () => closed.push('silent') }), mac } });
  try {
    await until(() => computerRows(app)[0] === 'Talk', 'the other computer');
    assert.equal(app.home.layout.footer(), '');
  } finally { app.close(); }
  assert.deepEqual(closed, ['silent']);
});

test('the same script on two computers is listed once', async () => {
  const [mac, mini] = [home(), home()];
  put(mac, { 'Talk.txt': 'hello', 'Mine.txt': 'a' });
  put(mini, { 'Talk.txt': 'hello', 'Mine.txt': 'b' });
  const app = teleprompter({ computers: { mac, mini } });
  try {
    await until(() => computerRows(app).length === 3, 'both lists');
    assert.deepEqual(computerRows(app).sort(), ['Mine', 'Mine', 'Talk']);
  } finally { app.close(); }
});

test('only confirmed, enabled SSH computers are asked, with their own password and pinned key', async () => {
  const quiet = () => ({ send() {}, close() {} });
  const app = teleprompter({
    computers: { good: quiet, off: quiet, unconfirmed: quiet },
    connections: [connection('good', { url: 'ssh://alex@good:2222' }), connection('off', { enabled: false }), connection('unconfirmed', { hostKeys: [] }),
      connection('mirror', { url: 'g2mirror://token@host' })],
  });
  try {
    assert.deepEqual(app.opened.map(({ endpoint }) => endpoint),
      [{ user: 'alex', host: 'good', port: 2222, hostKeys: ['key'], password: 'secret of terminal.password.good', useKey: true }]);
    assert.equal(app.opened[0].spec.type, 'exec');
  } finally { app.close(); }
});

test('a refused login is not tried over and over; a lost computer is', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const fail = (kind) => ({ listener }) => { listener.onFailure({ kind, message: '' }); return { send() {}, close() {} }; };
  const app = teleprompter({ computers: { refused: fail('auth'), changed: fail('hostkey-mismatch'), lost: fail('network') } });
  try {
    t.mock.timers.tick(31_000);
    t.mock.timers.tick(31_000);
    assert.deepEqual(app.opened.map(({ endpoint }) => endpoint.host), ['refused', 'changed', 'lost', 'lost', 'lost']);
  } finally { app.close(); }
});

test('a refused login is not tried again when the list comes back, until the login changed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  const passwords = { value: 'old' };
  const app = teleprompter({ computers: { mac: ({ listener }) => { setImmediate(() => listener.onFailure({ kind: 'auth', message: '' })); return { send() {}, close() {} }; } }, passwords });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await settle();
    for (let i = 0; i < 5; i++) {
      app.shell.focusWindow('other');
      app.shell.focusWindow('teleprompter');
      t.mock.timers.tick(2000);
      await settle();
    }
    assert.equal(app.opened.length, 1);
    assert.equal(app.home.layout.footer(), 'Offline');
    passwords.value = 'new';
    app.shell.focusWindow('other');
    app.shell.focusWindow('teleprompter');
    await settle();
    assert.equal(app.opened.length, 2, 'a new password is worth a try');
  } finally { app.close(); }
});

test('a list left open lets go of the computers after a while, and asks again when it is used', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  let open = 0;
  const app = teleprompter({ computers: { mac: () => { open++; return { send() {}, close: () => open-- }; } } });
  try {
    t.mock.timers.tick(9 * 60_000);
    assert.equal(open, 1);
    await app.send('scroll-down');
    t.mock.timers.tick(9 * 60_000);
    assert.equal(open, 1, 'used in between');
    t.mock.timers.tick(2 * 60_000);
    assert.equal(open, 0);
    await app.send('scroll-up');
    assert.equal(open, 1);
  } finally { app.close(); }
});

test('scripts stay when their folder is gone, and go when it is empty', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': 'hello' });
  const first = teleprompter({ computers: { mac } });
  await until(() => computerRows(first)[0] === 'Talk', 'the list');
  first.close();
  fs.renameSync(folderOf(mac), `${folderOf(mac)}-away`);
  const second = teleprompter({ root: first.root, computers: { mac } });
  try {
    await wait(300);
    assert.deepEqual(computerRows(second), ['Talk']);
    fs.mkdirSync(folderOf(mac));
    await until(() => computerRows(second)[0] !== 'Talk', 'the empty folder');
  } finally { second.close(); }
});

test('a script without spaces between its words is as long as it takes to say', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': '今天我想'.repeat(500) });
  const app = teleprompter({ computers: { mac } });
  try {
    await until(() => computerRows(app)[0] === 'Talk', 'the list');
    const { AgentScripts } = app.load('apps/teleprompter/agent-scripts');
    assert.equal(new AgentScripts().list()[0].words, 2000);
  } finally { app.close(); }
});

test('nothing is fetched while a script is read, the display is off, or another app is in front', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let open = 0;
  const count = () => { open++; return { send() {}, close: () => open-- }; };
  const app = teleprompter({ computers: { mac: count }, settings: { 'teleprompter.recents': JSON.stringify([{ path: '/x.txt', name: 'x.txt', openedMs: 1 }]) },
    native: { } });
  try {
    fs.writeFileSync(path.join(app.root, 'x.txt'), 'hello there');
    assert.equal(open, 1);
    app.shell.sleep?.();
    if (app.shell.isScreenOn()) app.shell.screenOn = false;
    t.mock.timers.tick(2000);
    assert.equal(open, 0, 'display off');
    app.shell.screenOn = true;
    t.mock.timers.tick(2000);
    assert.equal(open, 1, 'display on');
    app.shell.focusWindow('other');
    assert.equal(open, 0, 'another app');
    app.shell.focusWindow('teleprompter');
    t.mock.timers.tick(2000);
    assert.equal(open, 1);
  } finally { app.close(); }
  assert.equal(open, 0, 'closed');
});

test('scripts of a computer that was removed go away', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': 'hello' });
  const first = teleprompter({ computers: { mac } });
  await until(() => computerRows(first)[0] === 'Talk', 'the list');
  first.close();
  const second = teleprompter({ root: first.root, computers: {}, settings: { 'teleprompter.computerScripts': true } });
  assert.deepEqual(computerRows(second), []);
  assert.deepEqual(fs.readdirSync(path.join(first.root, 'teleprompter')), ['index.json']);
  second.close();
});

function reader(known = []) {
  const got = [], sent = [];
  const feed = new FeedReader({ hasText: (sum) => known.includes(sum), send: (line) => sent.push(line), onScripts: (scripts, texts) => got.push({ scripts, texts }) });
  return { got, sent, lines: (...lines) => lines.forEach((line) => feed.line(line)) };
}
const HELLO = `SCRIPT 1-5 1700000000 ${encode('Hello.txt')}`;

test('a list that breaks off changes nothing', () => {
  const { got, lines } = reader();
  lines('ALIVE', 'LIST', HELLO);
  lines('LIST', HELLO, 'END', `TEXT 1-5 ${encode('hel')}`);
  assert.deepEqual(got, []);
  lines('LIST', 'END', 'DONE');
  assert.deepEqual(got.map(({ scripts }) => scripts.length), [0]);
});

test('a text cut short or never asked for is not kept', () => {
  const { got, sent, lines } = reader(['2-5']);
  lines('LIST', HELLO, `SCRIPT 2-5 1700000000 ${encode('Known.txt')}`, 'END',
    `TEXT 1-5 ${encode('hel')}`, `TEXT 2-5 ${encode('wrong')}`, `TEXT 9-5 ${encode('extra')}`, 'DONE');
  assert.deepEqual(sent, ['1-5']);
  assert.equal(got[0].texts.size, 0);
  lines('LIST', HELLO, 'END', `TEXT 1-5 ${encode('hello')}`, 'DONE');
  assert.deepEqual([...got[1].texts], [['1-5', encode('hello')]]);
});

test('a computer that sends nonsense gets nowhere', () => {
  const { got, sent, lines } = reader();
  lines('TEXT 1-5 aGVsbG8=', 'DONE', 'END', 'LIST',
    `SCRIPT ../../x-5 1700000000 ${encode('Path.txt')}`, `SCRIPT 1-9999999 1700000000 ${encode('Huge.txt')}`, `SCRIPT 1-5 x ${encode('Time.txt')}`,
    'SCRIPT 1-5 1700000000 ****', `SCRIPT 1-5 1700000000 ${encode('.txt')}`, `SCRIPT 3-5 1700000000 ${encode('\u202eevil\u0007\n.txt')}`,
    `SCRIPT 4-5 1700000000 ${encode(Buffer.from([0xff, 0xfe, 0x2e]))}`, 'x'.repeat(2_000_000), ...Array(500).fill(HELLO), 'END', 'DONE');
  assert.ok(got[0].scripts.length <= 50);
  assert.equal(got[0].scripts[0].title, 'evil');
  assert.ok(sent.every((line) => /^[\d\- ]*$/.test(line)));
});

test('more text than the phone will take at once is left out, oldest first', () => {
  const { sent, lines } = reader();
  lines('LIST', ...Array.from({ length: 50 }, (_, i) => `SCRIPT ${i + 1}-${MAX_SCRIPT_BYTES} 1700000000 ${encode(`${i}.txt`)}`), 'END');
  assert.deepEqual(sent[0].split(' '), Array.from({ length: 11 }, (_, i) => `${i + 1}-${MAX_SCRIPT_BYTES}`));
});

test('the command can be quoted by any login shell and ends with its channel', async () => {
  const command = feedCommand(), mac = home();
  put(mac, { 'Talk.txt': 'hello' });
  assert.match(command, /^exec \/bin\/sh -c '[^'\\\n]*'$/);
  const { status } = spawnSync('/bin/sh', ['-c', command], { input: '', env: { PATH: process.env.PATH, HOME: mac }, timeout: 5000 });
  assert.equal(status, 0);
});

test('a script read from the cache is plain text', async () => {
  const mac = home();
  put(mac, { 'Odd.txt': 'one\u001b[31m two\u202e three\u0000' });
  const app = teleprompter({ computers: { mac } });
  try {
    await until(() => computerRows(app)[0] === 'Odd', 'the list');
    const stored = new (app.load('apps/teleprompter/agent-scripts').AgentScripts)();
    assert.equal(stored.read(stored.list()[0].sum), 'one[31m two three');
    // A damaged cache starts over.
    fs.writeFileSync(path.join(app.root, 'teleprompter', 'index.json'), '{"oops');
    assert.deepEqual(new (app.load('apps/teleprompter/agent-scripts').AgentScripts)().list(), []);
    fs.writeFileSync(path.join(app.root, 'teleprompter', 'index.json'), '[{"computer":"mac","title":"x","sum":"../../y","modifiedMs":1,"words":1},null,3]');
    assert.deepEqual(new (app.load('apps/teleprompter/agent-scripts').AgentScripts)().list(), []);
  } finally { app.close(); }
});

test('no computer is asked until that was chosen, and turning it off forgets its scripts', async () => {
  const mac = home();
  put(mac, { 'Talk.txt': 'hello' });
  const app = teleprompter({ computers: { mac }, settings: { 'teleprompter.computerScripts': false } });
  try {
    await wait(100);
    assert.equal(app.opened.length, 0);
    assert.deepEqual(app.rows(), ['Open a file', 'Get scripts from me@mac']);
    await app.send('scroll-down', 'click');
    await until(() => app.rows()[0] === 'Talk', 'the list');
    assert.deepEqual(app.rows(), ['Talk', 'Open a file']);
    await app.send('short-then-long-press');
    const { items } = app.top().app;
    assert.equal(items.at(-1).label, 'Stop scripts from computers');
    for (let i = 1; i < items.length; i++) await app.send('scroll-down');
    await app.send('click');
    assert.deepEqual(app.rows(), ['Open a file', 'Get scripts from me@mac']);
    assert.deepEqual(fs.readdirSync(path.join(app.root, 'teleprompter')), ['index.json']);
  } finally { app.close(); }
  const several = teleprompter({ computers: { mac, mini: mac }, settings: { 'teleprompter.computerScripts': false } });
  assert.equal(several.rows().at(-1), 'Get scripts from 2 computers: me@mac, me@mini');
  several.close();
  const none = teleprompter({});
  assert.deepEqual(none.rows(), ['Open a file'], 'nothing to offer without a computer');
  none.close();
});
