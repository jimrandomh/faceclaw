// The watch's direct link for input, both ends on the Mac: PhoneRadio.swift makes the frames, FaceclawWatchRadio.m opens them.
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-watch-radio-'));
const watch = 'apple-watch/Faceclaw', phone = 'App_Resources/iOS/src';
try {
  execFileSync('xcrun', ['swiftc', `${watch}/Protocol.swift`, `${watch}/PhoneRadio.swift`, 'tests/native/apple-watch-radio/main.swift',
    '-o', join(dir, 'frame')], { cwd: root, stdio: 'inherit' });
  execFileSync('xcrun', ['clang', '-fobjc-arc', '-framework', 'Foundation', '-framework', 'CoreBluetooth', '-framework', 'Security',
    '-I', phone, 'tests/native/ios-watch-radio-test.m', `${phone}/FaceclawWatchRadio.m`, '-o', join(dir, 'test')], { cwd: root, stdio: 'inherit' });
  execFileSync(join(dir, 'test'), [join(dir, 'frame')], { stdio: 'inherit' });
} catch {
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
