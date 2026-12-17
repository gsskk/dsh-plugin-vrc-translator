import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { PluginError } from './host-core.js';

// Verified by actually downloading these official HTTPS assets into the project
// .preview/bootstrap-reference on 2026-10-31; pip digest also matches PyPI JSON.
export const BOOTSTRAP_ASSETS = Object.freeze({
  python: Object.freeze({
    url: 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip',
    filename: 'python-3.11.9-embed-amd64.zip', size: 11249023,
    sha256: '009d6bf7e3b2ddca3d784fa09f90fe54336d5b60f0e0f305c37f400bf83cfd3b',
  }),
  pip: Object.freeze({
    url: 'https://files.pythonhosted.org/packages/62/36/a3aed958d60531cb442b7ab4596cda7b3621cfb916f8ae1d6769795c7dc1/pip-26.2-py3-none-any.whl',
    filename: 'pip-26.2-py3-none-any.whl', size: 1816475,
    sha256: '931c303696af6fa3417112103b1cad26890e5a07eccb5b99783700e33f2b8aad',
  }),
});
const error = (code, message) => new PluginError(code, message);
const aborted = signal => { if (signal?.aborted) throw error('cancelled', 'OCR 初始化已取消。'); };
const badZip = () => error('ocr-archive', 'Python 安装包格式或校验无效，已拒绝解压。');

/** No network, timer or writes exist before an explicit call. No redirects. */
export async function downloadBootstrapAsset(kind, destination, { signal, fetchImpl = globalThis.fetch, fsImpl = fs, timeoutMs = 120000 } = {}) {
  const asset = BOOTSTRAP_ASSETS[kind];
  if (!asset || !isAbsolute(destination)) throw error('ocr-config', 'OCR 下载目标无效。');
  aborted(signal);
  const controller = new AbortController();
  let timer, response, rejectCancelled;
  const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
  const onAbort = () => { controller.abort(); rejectCancelled(error('cancelled', 'OCR 初始化已取消。')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(error('ocr-timeout', 'OCR 组件下载超时，请稍后重试。')); }, timeoutMs);
    });
    const work = (async () => {
      response = await fetchImpl(asset.url, { redirect: 'error', signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!response.ok || (response.url && response.url !== asset.url) || !response.body) throw error('ocr-download', '无法从官方来源下载 OCR 组件。');
      const length = response.headers?.get?.('content-length');
      if (length && Number(length) !== asset.size) throw error('ocr-download', 'OCR 组件大小不符，已停止下载。');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        aborted(signal); if (controller.signal.aborted) throw error('ocr-timeout', 'OCR 组件下载已停止。');
        size += chunk.length;
        if (size > asset.size) throw error('ocr-download', 'OCR 组件过大，已停止下载。');
        chunks.push(Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      if (size !== asset.size || createHash('sha256').update(buffer).digest('hex') !== asset.sha256) throw error('ocr-integrity', 'OCR 组件校验失败，未安装。');
      aborted(signal);
      return buffer;
    })();
    const buffer = await Promise.race([work, timeout, cancelled]);
    aborted(signal);
    // Hash the entire bounded asset before creating any file. Never overwrite.
    await fsImpl.writeFile(destination, buffer, { flag: 'wx', mode: 0o600 });
    aborted(signal);
    return destination;
  } catch (cause) {
    if (signal?.aborted) throw error('cancelled', 'OCR 初始化已取消。');
    if (cause instanceof PluginError) throw cause;
    throw error('ocr-download', 'OCR 官方组件下载失败，未更改原有环境。');
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', onAbort); controller.abort();
    // Abort releases the real fetch reader/socket even if a fake never settles.
    try { void response?.body?.cancel?.()?.catch?.(() => {}); } catch { /* reader may already be locked/closed */ }
  }
}

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
export function zipCrc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = crcTable[(value ^ byte) & 255] ^ value >>> 8;
  return (value ^ 0xffffffff) >>> 0;
}
function checkExtra(buffer) {
  for (let offset = 0; offset < buffer.length;) {
    if (offset + 4 > buffer.length) throw badZip();
    const id = buffer.readUInt16LE(offset), length = buffer.readUInt16LE(offset + 2);
    offset += 4 + length;
    if (id === 1 || offset > buffer.length) throw badZip(); // ZIP64 deliberately unsupported.
  }
}

/** Restricted flat ZIP reader for the pinned CPython embed archive, not unzip. */
export function parsePortableZip(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > 16 * 1024 * 1024) throw badZip();
    const end = buffer.length - 22;
    if (buffer.readUInt32LE(end) !== 0x06054b50 || buffer.readUInt16LE(end + 20) !== 0
        || buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0) throw badZip();
    const count = buffer.readUInt16LE(end + 10), centralSize = buffer.readUInt32LE(end + 12), central = buffer.readUInt32LE(end + 16);
    if (!count || count > 128 || buffer.readUInt16LE(end + 8) !== count || central + centralSize !== end) throw badZip();
    let offset = central, nextLocal = 0, expanded = 0;
    const names = new Set(), files = [];
    for (let index = 0; index < count; index++) {
      if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) throw badZip();
      const flags = buffer.readUInt16LE(offset + 8), method = buffer.readUInt16LE(offset + 10);
      const crc = buffer.readUInt32LE(offset + 16), compressed = buffer.readUInt32LE(offset + 20), size = buffer.readUInt32LE(offset + 24);
      const nameLength = buffer.readUInt16LE(offset + 28), extraLength = buffer.readUInt16LE(offset + 30), commentLength = buffer.readUInt16LE(offset + 32);
      const attributes = buffer.readUInt32LE(offset + 38), local = buffer.readUInt32LE(offset + 42);
      if (flags !== 0 || ![0, 8].includes(method) || buffer.readUInt16LE(offset + 34) !== 0 || local !== nextLocal
          || size > 32 * 1024 * 1024 || compressed > buffer.length || offset + 46 + nameLength + extraLength + commentLength > end
          || (attributes & 0x10) || ![0, 0x8000].includes((attributes >>> 16) & 0xf000)) throw badZip();
      expanded += size;
      if (expanded > 64 * 1024 * 1024) throw badZip();
      const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength), name = nameBytes.toString('ascii');
      if (!nameLength || nameLength > 128 || [...nameBytes].some(byte => byte > 127)
          || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(name) || name === '.' || name === '..'
          || name.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(name)
          || names.has(name.toLowerCase())) throw badZip();
      names.add(name.toLowerCase());
      checkExtra(buffer.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength));
      if (local + 30 > central || buffer.readUInt32LE(local) !== 0x04034b50
          || buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method
          || buffer.readUInt32LE(local + 14) !== crc || buffer.readUInt32LE(local + 18) !== compressed
          || buffer.readUInt32LE(local + 22) !== size || buffer.readUInt16LE(local + 26) !== nameLength) throw badZip();
      const localExtra = buffer.readUInt16LE(local + 28), start = local + 30 + nameLength + localExtra;
      if (start + compressed > central || !buffer.subarray(local + 30, local + 30 + nameLength).equals(nameBytes)) throw badZip();
      checkExtra(buffer.subarray(local + 30 + nameLength, start));
      const packed = buffer.subarray(start, start + compressed);
      const data = method === 0 ? Buffer.from(packed) : inflateRawSync(packed, { maxOutputLength: Math.max(1, size) });
      if (data.length !== size || zipCrc32(data) !== crc) throw badZip();
      files.push({ name, data }); nextLocal = start + compressed;
      offset += 46 + nameLength + extraLength + commentLength;
    }
    if (offset !== end || nextLocal !== central) throw badZip();
    return files;
  } catch { throw badZip(); }
}

/** Only a newly-created private directory is accepted; preserve isolated ._pth. */
export async function extractPortablePython(archive, destination, { signal, fsImpl = fs } = {}) {
  aborted(signal);
  if (!isAbsolute(destination)) throw error('ocr-config', 'Python 私有目录无效。');
  const buffer = await fsImpl.readFile(archive);
  if (buffer.length !== BOOTSTRAP_ASSETS.python.size || createHash('sha256').update(buffer).digest('hex') !== BOOTSTRAP_ASSETS.python.sha256) throw error('ocr-integrity', 'Python 安装包校验失败。');
  const files = parsePortableZip(buffer);
  if (!['python.exe', 'python311.dll', 'python311.zip', 'python311._pth'].every(name => files.some(file => file.name === name))) throw badZip();
  aborted(signal);
  await fsImpl.mkdir(destination, { recursive: false });
  for (const file of files) {
    aborted(signal);
    await fsImpl.writeFile(join(destination, file.name), file.data, { flag: 'wx', mode: 0o600 });
  }
  aborted(signal);
  return join(destination, 'python.exe');
}
