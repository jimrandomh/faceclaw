// Compile the watch app's hand gesture recognizers for the Mac and run their checks.
const { execFileSync } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-apple-watch-hands-'));
const src = 'apple-watch/Faceclaw';
execFileSync('xcrun', ['swiftc', '-O', `${src}/FlickRecognizer.swift`, `${src}/AirGestureRecognizer.swift`,
  'tests/native/apple-watch-hands/main.swift', '-o', join(dir, 'apple-watch-hands-test')], { cwd: root, stdio: 'inherit' });
execFileSync(join(dir, 'apple-watch-hands-test'), [], { stdio: 'inherit' });
