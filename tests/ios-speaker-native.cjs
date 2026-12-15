// Runs the iPhone speaker embedder (FaceclawSpeakerEmbedder.m over sherpa-onnx) in an iOS simulator against
// the real speaker model: node tests/ios-speaker-native.cjs <simulator-UUID> <speaker model .onnx>
// Needs the framework: run `node scripts/fetch-sherpa-ios.cjs` first.
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-speaker-'));
const [simulator, model] = process.argv.slice(2);
if (!simulator || !model || !existsSync(model)) { console.error('usage: node tests/ios-speaker-native.cjs <simulator-UUID> <speaker model .onnx>'); process.exit(2); }
const slice = join(root, 'native/kotlin/plugin/platforms/ios/SherpaOnnxC.xcframework/ios-arm64_x86_64-simulator');
if (!existsSync(slice)) { console.error('SherpaOnnxC.xcframework is missing: run node scripts/fetch-sherpa-ios.cjs'); process.exit(2); }
const src = 'App_Resources/iOS/src', out = join(dir, 'speaker-test');
execFileSync('xcrun', ['--sdk', 'iphonesimulator', 'clang', '-target', 'arm64-apple-ios15.0-simulator', '-fobjc-arc', '-fmodules', '-O2',
  '-F', slice, '-framework', 'SherpaOnnxC', '-framework', 'Foundation', '-Wl,-rpath,' + slice, '-I', src,
  'tests/native/ios-speaker-test.m', `${src}/FaceclawSpeakerEmbedder.m`, '-o', out], { cwd: root, stdio: 'inherit' });
execFileSync('xcrun', ['simctl', 'spawn', simulator, out, model], { stdio: 'inherit' });
