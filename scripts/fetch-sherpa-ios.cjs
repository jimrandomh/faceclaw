// Fetches sherpa-onnx's prebuilt iPhone framework (the speaker voice model's runtime, used by
// App_Resources/iOS/src/FaceclawSpeakerEmbedder.m) into the @faceclaw/kotlin plugin, which NativeScript
// links and embeds like FaceclawKit.xcframework. Android gets the same library from its Gradle build
// (App_Resources/Android/app.gradle). The download is pinned by sha256 and skipped when already in place.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

// "shared-onnxruntime-static": a dynamic framework with ONNX Runtime inside, one framework to embed.
const VERSION = '2.0.4';
const URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/xcframework/sherpa-onnx-v${VERSION}-ios-shared-onnxruntime-static.xcframework.zip`;
const SHA256 = '0b32e79eb69e2bca443ec173a84045e91415293eb772abc64822097f0d5d5c15';
const MAX_REDIRECTS = 5;

const root = path.resolve(__dirname, '..');
const destination = path.join(root, 'native/kotlin/plugin/platforms/ios');
const framework = path.join(destination, 'SherpaOnnxC.xcframework');
const marker = path.join(destination, '.sherpa-onnx-version');

function download(url, file, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error('too many redirects'));
        return download(new globalThis.URL(response.headers.location, url).href, file, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`${url}: HTTP ${response.statusCode}`));
      }
      const out = fs.createWriteStream(file);
      response.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      response.on('error', reject);
    }).on('error', reject);
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function fetchSherpaIos() {
  if (fs.existsSync(path.join(framework, 'Info.plist')) && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === `${VERSION} ${SHA256}`) return;
  console.log(`[sherpa-onnx] Fetching the iOS framework ${VERSION}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sherpa-ios-'));
  try {
    const zip = path.join(work, 'sherpa.zip');
    await download(URL, zip);
    const actual = sha256(zip);
    if (actual !== SHA256) throw new Error(`sherpa-onnx iOS framework checksum mismatch (${actual})`);
    execFileSync('unzip', ['-q', zip, '-d', work], { stdio: 'inherit' });
    fs.mkdirSync(destination, { recursive: true });
    fs.rmSync(framework, { recursive: true, force: true });
    fs.cpSync(path.join(work, 'SherpaOnnxC.xcframework'), framework, { recursive: true });
    fs.writeFileSync(marker, `${VERSION} ${SHA256}\n`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { fetchSherpaIos, VERSION, SHA256 };
if (require.main === module) {
  fetchSherpaIos().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
