const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Run the worker's actual hub session-list builder with its collaborators stubbed.
function hub({ presets = [], hasClaudeButton = false } = {}) {
  const file = 'app/apps/terminal/terminal-app.worker.ts';
  const source = ts.createSourceFile(file, fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = new Set(['hubSessionItems', 'isControlConnected', 'controlStatusWord', 'orderedSessions', 'recencyKey', 'sessionLabel', 'disconnectedHostRow', 'sshIssueAction', 'launchAction', 'claudeItem', 'connectedControls']);
  const variables = new Set(['endingSessions', 'SHELL_PRESET', 'isClaudeStarting']);
  const selected = source.statements.filter((s) =>
    ts.isFunctionDeclaration(s) && functions.has(s.name?.text) ||
    ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => variables.has(d.name.getText(source))));
  const connected = [], fixed = [], launched = [];
  const context = {
    controls: new Map(), sessionRecency: new Map(),
    launchPresetNames: () => presets,
    terminalClaudeButtonSetting: { get: () => hasClaudeButton },
    connectionDisplayName: (config) => config.name,
    clientOptionsFor: (config) => (config.url === 'bad' ? null : { kind: config.url === 'tmux' ? 'tmux' : 'g2mirror' }),
    isSessionActive: () => false, viewGlyphForSocket: () => null, viewWindowIdForSocket: () => null,
    connectControl: (control) => connected.push(control.config.name),
    openSshIssuePage: (_window, control) => fixed.push(control.config.name),
    launchOnHost: (_window, control) => launched.push(control.config.name),
  };
  vm.runInNewContext(ts.transpileModule(selected.map((s) => s.getText(source)).join('\n'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  const window = { sessionOrder: [] };
  return {
    connected, fixed, launched,
    add(name, { enabled = true, phase = null, sessions = [], retrying = false, url = 'ok', status = '', retryable = true, sshIssue = null } = {}) {
      context.controls.set(name, {
        config: { id: name, name, url, enabled },
        sshIssue, client: url === 'tmux' ? { launchClaude() {} } : {},
        state: phase && { phase, status, retryable, sessions: sessions.map((title) => ({ socket: title, title, command: title })) },
        reconnectTimer: retrying ? 1 : null,
      });
    },
    config: (name) => context.controls.get(name).config,
    items: () => context.hubSessionItems(window).slice(2), // past Manage Connections + Settings
  };
}

// Array.from: the items are arrays from the vm realm.
const rows = (items) => Array.from(items, (item) => [
  item.host || item.icon ? '# ' : '', item.label, item.detail ? `  (${item.detail})` : '', item.action ? ` > ${item.action}` : '', item.onSelect ? '' : ' [x]',
].join(''));

test('every configured host gets a row in stored order that says its state and its next step', () => {
  const h = hub();
  h.add('alpha', { phase: 'connecting' });
  h.add('beta', { phase: 'connected', sessions: ['vim'] });
  h.add('gamma', { phase: 'failed', retrying: true });
  h.add('delta', { enabled: false });
  h.add('epsilon', { url: 'bad' });
  assert.deepEqual(rows(h.items()), [
    '# alpha  (connecting)',
    '# beta [x]',
    'vim',
    '# gamma  (retrying) > Connect now',
    '# delta  (off) > Connect',
    '# epsilon  (bad connection string) [x]',
  ]);
  h.items().find((item) => item.label === 'delta').onSelect();
  assert.deepEqual(h.connected, ['delta']);
});

test('a lone host still shows its row; a connected host launches when presets exist', () => {
  const h = hub({ presets: ['shell'] });
  h.add('solo', { phase: 'connected' });
  assert.deepEqual(rows(h.items()), ['# solo > New shell', '(no live sessions; run g2mirror <command>)']);
  const lone = hub();
  lone.add('solo', { phase: 'connecting' });
  assert.deepEqual(rows(lone.items()), ['# solo  (connecting)'], 'keeps the highlight of the tap that connected it');
  lone.items()[0].onSelect();
  assert.deepEqual(lone.connected, []);
});

test('a tmux host can always start a shell, and says so instead of explaining an empty list', () => {
  const h = hub();
  h.add('box', { url: 'tmux', phase: 'connected' });
  assert.deepEqual(rows(h.items()), ['# box > New shell']);
  h.items()[0].onSelect();
  assert.deepEqual(h.launched, ['box']);
});

test('the launch step names the preset, or that there is a choice of them', () => {
  const one = hub({ presets: ['htop'] });
  one.add('box', { phase: 'connected', sessions: ['vim'] });
  assert.deepEqual(rows(one.items()), ['# box > Launch htop', 'vim']);
  const two = hub({ presets: ['shell', 'htop'] });
  two.add('box', { phase: 'connected', sessions: ['vim'] });
  assert.deepEqual(rows(two.items()), ['# box > Launch...', 'vim']);
});

test('a host that needs the user names the fix, and selecting it opens that', () => {
  const h = hub();
  h.add('new', { phase: 'failed', sshIssue: { kind: 'hostkey-unknown' } });
  h.add('locked', { phase: 'failed', sshIssue: { kind: 'auth', passwordAllowed: true } });
  assert.deepEqual(rows(h.items()), [
    '# new  (verify host key) > Verify host key...',
    '# locked  (password needed) > Enter password...',
  ]);
  h.items()[1].onSelect();
  assert.deepEqual(h.fixed, ['locked']);
});

test('a failure retrying cannot fix says why under its host', () => {
  const h = hub();
  h.add('old', { phase: 'failed', retryable: false, status: 'tmux is not installed.' });
  assert.deepEqual(rows(h.items()), ['# old  (failed) > Connect', 'tmux is not installed. [x]']);
});

test('the Claude Code row is there only when turned on, and says what it needs or does', () => {
  const claude = (h) => rows(h.items())[0];
  const off = hub();
  off.add('box', { url: 'tmux', phase: 'connected' });
  assert.equal(claude(off), '# box > New shell');
  const h = hub({ hasClaudeButton: true });
  h.add('mirror', { phase: 'connected' });
  assert.equal(claude(h), '# Claude Code  (no ssh:// host connected) [x]');
  h.add('box', { url: 'tmux', phase: 'connected' });
  assert.equal(claude(h), '# Claude Code > Start');
  h.config('box').skipsClaudePermissions = true;
  assert.equal(claude(h), '# Claude Code  (no permission prompts) > Start');
  h.add('other', { url: 'tmux', phase: 'connected' });
  assert.equal(claude(h), '# Claude Code > Start...');
});
