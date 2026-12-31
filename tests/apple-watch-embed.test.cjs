const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { environmentConfig } = require('../scripts/apple-watch-embed.cjs');

const WATCH = path.join(__dirname, '../apple-watch/Faceclaw');

test('the watch config follows build_paths.sh, and crown press is only ever in Debug builds', () => {
  assert.deepEqual(environmentConfig({}), ['FACECLAW_IOS_BUNDLE_ID = com.faceclaw.app']);
  assert.deepEqual(environmentConfig({ IOS_BUNDLE_ID: 'org.example.app', IOS_TEAM_ID: 'TEAM', FACECLAW_WATCH_CROWN_PRESS: '1' }), [
    'FACECLAW_IOS_BUNDLE_ID = org.example.app',
    'DEVELOPMENT_TEAM = TEAM',
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS[config=Debug] = $(inherited) FACECLAW_CROWN_PRESS',
  ]);
  assert.equal(environmentConfig({ FACECLAW_WATCH_CROWN_PRESS: '0' }).length, 1);
});

test('the private call is nowhere but in the file that is left out by default', () => {
  const users = fs.readdirSync(WATCH).filter((file) => file.endsWith('.swift') && fs.readFileSync(path.join(WATCH, file), 'utf8').includes('LSApplicationWorkspace'));
  assert.deepEqual(users, ['CrownPress.swift']);
  const source = fs.readFileSync(path.join(WATCH, 'CrownPress.swift'), 'utf8').trim();
  assert.ok(source.startsWith('#if FACECLAW_CROWN_PRESS\n') && source.endsWith('\n#endif'));
  assert.equal(source.match(/^#/gm).length, 2);
});
