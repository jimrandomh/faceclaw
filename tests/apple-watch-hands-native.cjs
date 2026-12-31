// Compile the watch app's hand control for the Mac and run its checks.
const { execFileSync } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-apple-watch-hands-'));
const src = 'apple-watch/Faceclaw';
const swiftc = (...args) => execFileSync('xcrun', ['swiftc', '-O', ...args], { cwd: root, stdio: 'inherit' });

swiftc(`${src}/FlickRecognizer.swift`, `${src}/AirGestureRecognizer.swift`,
  'tests/native/apple-watch-hands/main.swift', '-o', join(dir, 'apple-watch-hands-test'));
execFileSync(join(dir, 'apple-watch-hands-test'), [], { stdio: 'inherit' });

const control = 'tests/native/apple-watch-hand-control';
swiftc('-emit-library', '-static', '-emit-module', '-module-name', 'WatchKit', '-emit-module-path', join(dir, 'WatchKit.swiftmodule'),
  `${control}/WatchKit.swift`, '-o', join(dir, 'libWatchKit.a'));
swiftc('-I', dir, join(dir, 'libWatchKit.a'), ...['FlickRecognizer', 'AirGestureRecognizer', 'Protocol', 'HandControl', 'HandSession'].map((name) => `${src}/${name}.swift`),
  `${control}/main.swift`, '-o', join(dir, 'apple-watch-hand-control-test'));
execFileSync(join(dir, 'apple-watch-hand-control-test'), [], { stdio: 'inherit' });
