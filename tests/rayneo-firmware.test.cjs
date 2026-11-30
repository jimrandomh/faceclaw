const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { applyRayNeoPatches, buildRayNeoPackage, serializeManifest, RayNeoFirmwareError } = require('../.test-build/app/rayneo/firmware-package.js');
const plan = require('../.test-build/app/rayneo/flash-plan.js');
const { RAYNEO_FIRMWARE } = require('../.test-build/app/rayneo/firmware/cfw-patches.js');
const { REQUIRED_FACECLAW_FIRMWARE_VERSION } = require('../.test-build/app/g2/firmware-compat.js');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest('hex');
const noise = (length, seed) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed * 17 + (i >> 3)) & 0xff);

/** A zip the way the stock archive is made: every member deflated, in manifest order. */
function zipOf(entries) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const packed = zlib.deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    directory.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const centralBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBytes, end]));
}

/** A stock archive in RayNeo's layout, a patch set for it the way the update script makes one, and the image it makes. */
function fixture() {
  const ap = noise(4000, 1);
  const audio = noise(1500, 2);
  // In place, then an append: Faceclaw's module with the stock footer (the last 8 bytes) moved after it.
  const module = noise(300, 3);
  const output = new Uint8Array(ap.length + 8 + module.length + 8);
  output.set(ap);
  output.set([0xaa, 0xbb], 100);
  output.fill(0, ap.length - 8, ap.length + 8);
  output.set(module, ap.length + 8);
  output.set(ap.subarray(ap.length - 8), ap.length + 8 + module.length);
  const ops = [
    { offset: 100, data: 'aabb', desc: 'a hook' },
    { offset: ap.length - 8, data: '00'.repeat(16) },
    { offset: ap.length + 8, data: Buffer.from(module).toString('hex') },
    { offset: ap.length + 8 + module.length, copyFrom: ap.length - 8, length: 8 },
  ];
  const rows = [
    { Name: 'nuttx_audio.bin', Size: audio.length, Md5: md5(audio), BurnMode: 1, BurnAddr: '0', BurnPath: '' },
    { Name: 'nuttx_ap.bin', Size: ap.length, Md5: md5(ap), BurnMode: 1, BurnAddr: '0', BurnPath: '' },
  ];
  // The stock manifest's own layout differs from the re-serialized one, as RayNeo's does.
  const stockManifest = Buffer.from('[\n' + rows.map((row) => JSON.stringify(row)).join('\n,\n') + '\n]\n');
  const archive = zipOf([
    { name: 'OtaFileInfo.json', data: stockManifest },
    { name: 'nuttx_audio.bin', data: audio },
    { name: 'nuttx_ap.bin', data: ap },
  ]);
  const cfwRows = rows.map((row) => (row.Name === 'nuttx_ap.bin' ? { ...row, Size: output.length, Md5: md5(output) } : row));
  const set = {
    source: 'test',
    stockVersion: '1.0.4.12',
    faceclawRevision: 38,
    cfwRevision: 14,
    stockArchive: { url: 'https://example.invalid/stock.zip', sha256: sha(archive), size: archive.length },
    apName: 'nuttx_ap.bin',
    manifestName: 'OtaFileInfo.json',
    base: { sha256: sha(ap), size: ap.length },
    output: { sha256: sha(output), size: output.length, md5: md5(output) },
    cfw: { manifestSha256: sha(Buffer.from(JSON.stringify(cfwRows, null, 2) + '\n')), otaSize: 7777 },
    stock: { manifestSha256: sha(Buffer.from(JSON.stringify(rows, null, 2) + '\n')), otaSize: 6666 },
    ops,
  };
  return { ap, audio, output, archive, set, cfwRows };
}

const text = (bytes) => Buffer.from(bytes).toString('latin1');

test('the patch ops rebuild the image, copying stock runs from the download', () => {
  const { ap, output, set } = fixture();
  assert.deepEqual(applyRayNeoPatches(ap, set), output);
});

test('a custom-firmware package has the patched AP and its rewritten manifest row', () => {
  const { archive, set, output, audio, cfwRows } = fixture();
  let patching = 0;
  const pkg = buildRayNeoPackage(set, 'cfw', archive, sha, () => patching++);
  assert.equal(patching, 1);
  assert.deepEqual(pkg.files.map((file) => file.name), ['OtaFileInfo.json', 'nuttx_audio.bin', 'nuttx_ap.bin']);
  assert.equal(text(pkg.files[0].bytes), JSON.stringify(cfwRows, null, 2) + '\n');
  assert.deepEqual(pkg.files[1].bytes, audio);
  assert.deepEqual(pkg.files[2].bytes, output);
  assert.equal(pkg.otaSize, 7777);
  assert.equal(pkg.otaVersion, '1.0.4.12');
});

test('a stock package is the download unchanged, its manifest re-serialized', () => {
  const { archive, set, ap } = fixture();
  const pkg = buildRayNeoPackage(set, 'stock', archive, sha);
  assert.deepEqual(pkg.files[2].bytes, ap);
  assert.equal(pkg.otaSize, 6666);
});

test('every pin is checked', () => {
  const { archive, set } = fixture();
  const failsWith = (changed, pattern, target = 'cfw', bytes = archive) =>
    assert.throws(() => buildRayNeoPackage(changed, target, bytes, sha), (error) => error instanceof RayNeoFirmwareError && pattern.test(error.message));
  failsWith({ ...set, stockArchive: { ...set.stockArchive, sha256: '0'.repeat(64) } }, /download failed verification/);
  failsWith({ ...set, base: { ...set.base, sha256: '0'.repeat(64) } }, /not the one Faceclaw's firmware is built on/);
  failsWith({ ...set, ops: set.ops.slice(1) }, /patched firmware failed verification/);
  failsWith({ ...set, cfw: { ...set.cfw, manifestSha256: '0'.repeat(64) } }, /manifest failed verification/);
  failsWith({ ...set, stock: { ...set.stock, manifestSha256: '0'.repeat(64) } }, /manifest failed verification/, 'stock');
  failsWith({ ...set, ops: [{ offset: set.output.size - 1, data: 'aabb' }] }, /past the end/);
});

test('manifest file names stay inside the package directory', () => {
  const { set, ap } = fixture();
  const rows = [{ Name: '../evil.bin', Size: ap.length, Md5: '', BurnMode: 1 }];
  const archive = zipOf([{ name: 'OtaFileInfo.json', data: Buffer.from(JSON.stringify(rows)) }, { name: 'evil.bin', data: ap }]);
  assert.throws(() => buildRayNeoPackage({ ...set, stockArchive: { ...set.stockArchive, sha256: sha(archive) } }, 'cfw', archive, sha), /doesn't understand/);
});

test('the manifest is written as tools/ota_pack.py writes it', () => {
  const rows = [{ Name: 'a.bin', Size: 1, Md5: 'x', BurnMode: 1, BurnAddr: '0', BurnPath: '' }];
  assert.equal(serializeManifest(rows), '[\n  {\n    "Name": "a.bin",\n    "Size": 1,\n    "Md5": "x",\n    "BurnMode": 1,\n    "BurnAddr": "0",\n    "BurnPath": ""\n  }\n]\n');
});

test('the embedded firmware is one this app accepts', () => {
  // The session halts on an iO whose firmware reports an older revision, so the install must not leave one.
  assert.ok(RAYNEO_FIRMWARE.faceclawRevision >= REQUIRED_FACECLAW_FIRMWARE_VERSION,
    `embedded Faceclaw/${RAYNEO_FIRMWARE.faceclawRevision}, the app needs ${REQUIRED_FACECLAW_FIRMWARE_VERSION}`);
  // Its own revision is what tells an installed build from this one.
  assert.ok(Number.isInteger(RAYNEO_FIRMWARE.cfwRevision) && RAYNEO_FIRMWARE.cfwRevision > 0);
});

test('the embedded patch set carries none of the stock image it patches', () => {
  // Faceclaw's own bytes and copy ops only: no `old` bytes, and the relocated footer is copied.
  assert.ok(RAYNEO_FIRMWARE.ops.every((op) => !('old' in op)));
  assert.ok(RAYNEO_FIRMWARE.ops.some((op) => 'copyFrom' in op && op.copyFrom === RAYNEO_FIRMWARE.base.size - 8 && op.length === 8));
  const last = RAYNEO_FIRMWARE.ops.reduce((end, op) => Math.max(end, op.offset + ('data' in op ? op.data.length / 2 : op.length)), 0);
  assert.equal(last, RAYNEO_FIRMWARE.output.size);
});

// The real download, when a faceclaw-rayneo-cfw build has cached it: the app must rebuild exactly what was flashed.
const STOCK_ARCHIVE = process.env.RAYNEO_STOCK_ARCHIVE ||
  path.join(os.homedir(), 'repositories/experiments/faceclaw-rayneo-cfw/cache/StrixOS-1.0.4.12-STOCK-PAYLOADS-REPACK.zip');
const BUILT_CFW = path.join(path.dirname(path.dirname(STOCK_ARCHIVE)), 'build/rayneo-io-faceclaw-cfw-1.0.4.12.ota.zip');
test('the real stock archive becomes the pinned custom firmware', { skip: !fs.existsSync(STOCK_ARCHIVE) && 'no cached stock archive' }, () => {
  const archive = new Uint8Array(fs.readFileSync(STOCK_ARCHIVE));
  if (sha(archive) !== RAYNEO_FIRMWARE.stockArchive.sha256) return; // a different checkout's cache
  const pkg = buildRayNeoPackage(RAYNEO_FIRMWARE, 'cfw', archive, sha);
  assert.equal(pkg.files.length, 15);
  const ap = pkg.files.find((file) => file.name === 'nuttx_ap.bin').bytes;
  assert.equal(sha(ap), RAYNEO_FIRMWARE.output.sha256);
  assert.equal(md5(ap), RAYNEO_FIRMWARE.output.md5);
  if (fs.existsSync(BUILT_CFW)) {
    const { readZipEntry } = require('../.test-build/app/g1/firmware-image.js');
    const built = new Uint8Array(fs.readFileSync(BUILT_CFW));
    for (const file of pkg.files) assert.deepEqual(file.bytes, readZipEntry(built, file.name), file.name);
  }
  const stock = buildRayNeoPackage(RAYNEO_FIRMWARE, 'stock', archive, sha);
  assert.equal(sha(stock.files.find((file) => file.name === 'nuttx_ap.bin').bytes), RAYNEO_FIRMWARE.base.sha256);
});

test('reports say what the glasses run', () => {
  const custom = plan.parseRayNeoReport('{"osVersion":"Strix OS 1.0.4.12","otaState":"idle","confirmed":true,"battery":null,' +
    '"ident":{"name":"FaceclawCFW-IO/15","revision":15,"flags":255,"faceclawRevision":45}}');
  assert.equal(plan.rayneoFirmwareState(custom, 45), 'current');
  assert.equal(plan.rayneoFirmwareState(custom, 44), 'current');
  assert.equal(plan.rayneoFirmwareState(custom, 46), 'older-faceclaw');
  // The same display lists in an earlier build of the firmware: usable, and the app offers the one it carries.
  assert.equal(plan.rayneoCfwRevision(custom.ident), 15);
  assert.equal(plan.rayneoFirmwareState(custom, 45, 15), 'current');
  assert.equal(plan.rayneoFirmwareState(custom, 45, 14), 'current');
  assert.equal(plan.rayneoFirmwareState(custom, 45, 16), 'update-available');
  assert.equal(plan.rayneoFirmwareState(custom, 46, 16), 'older-faceclaw');
  // A build from before the firmware had its own name counts as older than any numbered one.
  const unnamed = plan.parseRayNeoReport('{"osVersion":"Strix OS 1.0.4.12","ident":{"name":"GLASSLYCFW-IO/13","revision":13,"flags":255,"faceclawRevision":45}}');
  assert.equal(plan.rayneoCfwRevision(unnamed.ident), 0);
  assert.equal(plan.rayneoFirmwareState(unnamed, 45, 16), 'update-available');
  const glassly = plan.parseRayNeoReport('{"osVersion":"Strix OS 1.0.4.12","ident":{"name":"GLASSLYCFW-IO/13","revision":13,"flags":127,"faceclawRevision":-1}}');
  assert.equal(plan.rayneoFirmwareState(glassly, 45), 'other-custom');
  const stock = plan.parseRayNeoReport('{"osVersion":"Strix OS 1.0.5.12","battery":64,"ident":null}');
  assert.equal(plan.rayneoFirmwareState(stock, 45), 'stock');
  assert.equal(stock.battery, 64);
  assert.equal(plan.rayneoStockVersion(stock.osVersion), '1.0.5.12');
});
