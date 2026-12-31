// The watch's direct link for input, both ends on the Mac.
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-watch-radio-'));
const watch = 'apple-watch/Faceclaw', phone = 'App_Resources/iOS/src', tests = 'tests/native';
const xcrun = (...args) => execFileSync('xcrun', args, { cwd: root, stdio: 'inherit' });
const frameworks = (...names) => names.flatMap((name) => ['-framework', name]);

/** PhoneRadio.swift makes the frames, FaceclawWatchRadio.m opens them. */
function frames() {
  xcrun('swiftc', `${watch}/Protocol.swift`, `${watch}/PhoneRadio.swift`, `${tests}/apple-watch-radio/main.swift`, '-o', join(dir, 'frame'));
  xcrun('clang', '-fobjc-arc', ...frameworks('Foundation', 'CoreBluetooth', 'Security'),
    '-I', phone, `${tests}/ios-watch-radio-test.m`, `${phone}/FaceclawWatchRadio.m`, '-o', join(dir, 'radio'));
  execFileSync(join(dir, 'radio'), [join(dir, 'frame')], { stdio: 'inherit' });
}

/** Which copies of an input count, and when the phone can be found. */
function phoneEnd() {
  xcrun('clang', '-fobjc-arc', '-Wno-incomplete-implementation', '-Wno-objc-property-implementation', ...frameworks('Foundation'),
    '-I', phone, '-I', `${tests}/ios-watch-bridge`, `${tests}/ios-watch-bridge/test.m`, `${phone}/FaceclawWatchBridge.m`, '-o', join(dir, 'bridge'));
  execFileSync(join(dir, 'bridge'), { stdio: 'inherit' });
}

/** What the watch sends over the direct link alone. */
function watchEnd() {
  const libraries = ['WatchConnectivity', 'WatchKit'].map((name) => {
    const library = join(dir, `lib${name}.a`);
    xcrun('swiftc', '-emit-library', '-static', '-emit-module', '-module-name', name, '-emit-module-path', join(dir, `${name}.swiftmodule`),
      `${tests}/apple-watch-phone-link/${name}.swift`, '-o', library);
    return library;
  });
  xcrun('swiftc', '-I', dir, ...libraries, ...['Protocol', 'PadStatus', 'PhoneLink'].map((name) => `${watch}/${name}.swift`),
    `${tests}/apple-watch-phone-link/main.swift`, '-o', join(dir, 'link'));
  execFileSync(join(dir, 'link'), { stdio: 'inherit' });
}

for (const run of [frames, phoneEnd, watchEnd]) {
  try { run(); } catch { process.exitCode = 1; }
}
rmSync(dir, { recursive: true, force: true });
