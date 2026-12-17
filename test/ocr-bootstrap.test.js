import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { resolve } from 'node:path';
import { BOOTSTRAP_ASSETS, downloadBootstrapAsset, extractPortablePython, parsePortableZip, zipCrc32 } from '../lib/ocr-bootstrap.js';

// Synthetic flat ZIPs, fake HTTPS bodies and fake filesystem. No actual download,
// Python startup, archive extraction or machine/global installation takes place.
const code = value => error => error.code === `vrc-translate/${value}`;
function zip(entries = [{ name: 'python.exe', data: Buffer.from('fake') }]) {
  let offset = 0; const locals = [], centrals = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.from(entry.data ?? 'safe'), method = entry.method ?? 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(zipCrc32(data), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(zipCrc32(data), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.attributes ?? 0x81b60000, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed); centrals.push(central, name); offset += local.length + name.length + packed.length;
  }
  const central = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}
const centralOffset = buffer => buffer.readUInt32LE(buffer.length - 6);

test('pinned assets are exact official HTTPS URLs and development-verified SHA256 values', () => {
  assert.equal(BOOTSTRAP_ASSETS.python.url, 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip');
  assert.equal(BOOTSTRAP_ASSETS.python.sha256, '009d6bf7e3b2ddca3d784fa09f90fe54336d5b60f0e0f305c37f400bf83cfd3b');
  assert.equal(BOOTSTRAP_ASSETS.pip.sha256, '931c303696af6fa3417112103b1cad26890e5a07eccb5b99783700e33f2b8aad');
  assert.equal(new URL(BOOTSTRAP_ASSETS.pip.url).hostname, 'files.pythonhosted.org'); assert.ok(Object.isFrozen(BOOTSTRAP_ASSETS));
});
test('restricted ZIP supports only flat regular files with verified CRC and size', () => {
  const entries = [{ name: 'python.exe', data: Buffer.from('fake exe') }, { name: 'python311._pth', data: Buffer.from('python311.zip\n.\n#import site\n'), method: 0 }];
  assert.deepEqual(parsePortableZip(zip(entries)), entries.map(({ name, data }) => ({ name, data })));
  assert.equal(zipCrc32(Buffer.from('123456789')), 0xcbf43926);
});
test('ZIP rejects traversal, absolute/drive/UNC paths, Windows aliases and duplicate case-insensitive names', () => {
  for (const name of ['../python.exe', '/python.exe', 'C:evil.exe', 'C:\\evil.exe', '\\\\host\\evil', 'dir/file', 'dir\\file', '..', '.', 'nul', 'CON.exe', 'com1.dll', 'file.', 'file:stream', 'white space', 'é.exe']) {
    assert.throws(() => parsePortableZip(zip([{ name }])), code('ocr-archive'), name);
  }
  assert.throws(() => parsePortableZip(zip([{ name: 'python.exe' }, { name: 'PYTHON.exe' }])), code('ocr-archive'));
});
test('ZIP rejects symlinks, directories, encryption, data descriptors and unsupported compression', () => {
  for (const attributes of [0xa1ff0000, 0x41ff0010]) assert.throws(() => parsePortableZip(zip([{ name: 'python.exe', attributes }])), code('ocr-archive'));
  for (const flags of [1, 8, 0x800]) {
    const buffer = zip(); buffer.writeUInt16LE(flags, 6); buffer.writeUInt16LE(flags, centralOffset(buffer) + 8);
    assert.throws(() => parsePortableZip(buffer), code('ocr-archive'));
  }
  assert.throws(() => parsePortableZip(zip([{ name: 'python.exe', method: 99 }])), code('ocr-archive'));
});
test('ZIP rejects ZIP64, multi-disk, trailing data, corrupt local/central lengths and offset overlap', () => {
  const mutations = [
    buffer => buffer.writeUInt16LE(1, buffer.length - 18),
    buffer => buffer.writeUInt16LE(1, centralOffset(buffer) + 34),
    buffer => buffer.writeUInt32LE(0xffffffff, centralOffset(buffer) + 20),
    buffer => buffer.writeUInt32LE(0xffffffff, centralOffset(buffer) + 24),
    buffer => buffer.writeUInt32LE(1, centralOffset(buffer) + 42),
    buffer => buffer.writeUInt16LE(65535, centralOffset(buffer) + 28),
    buffer => buffer.writeUInt16LE(1, 28),
    buffer => buffer.writeUInt32LE(1234, 14),
    buffer => buffer.writeUInt32LE(0x06064b50, buffer.length - 22),
  ];
  for (const mutate of mutations) { const buffer = zip(); mutate(buffer); assert.throws(() => parsePortableZip(buffer), code('ocr-archive')); }
  const original = zip(), central = centralOffset(original), end = original.length - 22;
  const zip64Extra = Buffer.concat([original.subarray(0, end), Buffer.from([1, 0, 0, 0]), original.subarray(end)]);
  zip64Extra.writeUInt16LE(4, central + 30);
  zip64Extra.writeUInt32LE(original.readUInt32LE(end + 12) + 4, zip64Extra.length - 10);
  assert.throws(() => parsePortableZip(zip64Extra), code('ocr-archive'));
  assert.throws(() => parsePortableZip(Buffer.concat([zip(), Buffer.from('tail')])), code('ocr-archive'));
  assert.throws(() => parsePortableZip(Buffer.alloc(17 * 1024 * 1024)), code('ocr-archive'));
});
test('ZIP fails closed on bad CRC, truncation and excessive decompression size', () => {
  const corrupt = zip(); corrupt[35] ^= 1; assert.throws(() => parsePortableZip(corrupt), code('ocr-archive'));
  const bomb = zip([{ name: 'python.exe', data: Buffer.alloc(20000, 65) }]);
  bomb.writeUInt32LE(1, 22); bomb.writeUInt32LE(1, centralOffset(bomb) + 24);
  assert.throws(() => parsePortableZip(bomb), code('ocr-archive'));
  assert.throws(() => parsePortableZip(zip().subarray(0, 30)), code('ocr-archive'));
});
function networkFixture(response) {
  const calls = [], writes = [], fsImpl = { async writeFile(...args) { writes.push(args); } };
  const fetchImpl = async (...args) => { calls.push(args); return response; };
  return { calls, writes, options: { fetchImpl, fsImpl }, download: () => downloadBootstrapAsset('pip', resolve('test/fake-pip.whl'), { fetchImpl, fsImpl }) };
}
function response(chunks = [], properties = {}) {
  return { ok: true, url: BOOTSTRAP_ASSETS.pip.url, headers: { get: () => null }, body: { async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; } }, ...properties };
}
test('download performs only pinned official HTTPS fetch with redirects disabled and no credentials', async () => {
  const f = networkFixture(response()); await assert.rejects(f.download(), code('ocr-integrity'));
  assert.equal(f.calls[0][0], BOOTSTRAP_ASSETS.pip.url); assert.equal(f.calls[0][1].redirect, 'error');
  assert.equal(f.calls[0][1].credentials, 'omit'); assert.equal(f.calls[0][1].referrerPolicy, 'no-referrer'); assert.equal(f.writes.length, 0);
});
test('download rejects redirects, non-OK, bad declared length, truncated/oversized body and bad hash before any write', async () => {
  const cases = [
    response([], { ok: false }), response([], { url: 'https://evil.invalid/pip.whl' }),
    response([], { headers: { get: () => '123' } }), response([Buffer.alloc(8)]),
    response([Buffer.alloc(BOOTSTRAP_ASSETS.pip.size + 1)]), response([Buffer.alloc(BOOTSTRAP_ASSETS.pip.size)]),
  ];
  for (const packet of cases) { const f = networkFixture(packet); await assert.rejects(f.download(), error => /ocr-download|ocr-integrity/u.test(error.code)); assert.equal(f.writes.length, 0); }
});
test('download is explicit, cancelled before fetch and accepts no arbitrary asset names or relative destinations', async () => {
  const f = networkFixture(response()); assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(downloadBootstrapAsset('pip', resolve('test/fake.whl'), { ...f.options, signal: controller.signal }), code('cancelled'));
  await assert.rejects(downloadBootstrapAsset('get-pip', resolve('test/fake.whl'), f.options), code('ocr-config'));
  await assert.rejects(downloadBootstrapAsset('pip', 'relative', f.options), code('ocr-config')); assert.equal(f.calls.length, 0);
});
test('download cancellation aborts in-flight reader and leaves no files', async () => {
  const controller = new AbortController(); let suppliedSignal;
  const f = networkFixture(response()); f.options.fetchImpl = async (_url, options) => { suppliedSignal = options.signal; controller.abort(); return new Promise(() => {}); };
  await assert.rejects(downloadBootstrapAsset('pip', resolve('test/fake.whl'), { ...f.options, signal: controller.signal }), code('cancelled'));
  assert.equal(suppliedSignal.aborted, true); assert.equal(f.writes.length, 0);
});
test('download timeout is bounded even if fake fetch never settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); let suppliedSignal;
  const f = networkFixture(response()); f.options.fetchImpl = (_url, options) => { suppliedSignal = options.signal; return new Promise(() => {}); };
  const pending = downloadBootstrapAsset('pip', resolve('test/fake.whl'), { ...f.options, timeoutMs: 20 });
  t.mock.timers.tick(21); await assert.rejects(pending, code('ocr-timeout')); assert.equal(suppliedSignal.aborted, true); assert.equal(f.writes.length, 0);
});
test('portable extraction requires exact pinned outer hash before mkdir or write', async () => {
  const writes = [], fsImpl = { async readFile() { return zip(); }, async mkdir(...args) { writes.push(args); }, async writeFile(...args) { writes.push(args); } };
  await assert.rejects(extractPortablePython(resolve('test/fake.zip'), resolve('test/private/python'), { fsImpl }), code('ocr-integrity')); assert.equal(writes.length, 0);
});
