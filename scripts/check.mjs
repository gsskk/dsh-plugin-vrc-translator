import assert from 'node:assert/strict';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const slash = path => path.replaceAll('\\', '/');
const helpers = ['bridge', 'setup_check', 'capture_probe', 'ocr_probe', 'bubble_detector', 'local_ocr', 'message_tracker', 'input_guard', 'visual_exclusions'];

async function walk(root, directory) {
  const entries = await readdir(resolve(root, directory), { withFileTypes: true });
  const files = await Promise.all(entries.map(async entry => {
    assert(!entry.isSymbolicLink(), `Unexpected symlink: ${directory}/${entry.name}`);
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? walk(root, path) : [path];
  }));
  return files.flat().sort();
}

export async function checkProject(root = projectRoot) {
  root = resolve(root);
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-vrc-translator');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.main, manifest.exports['.']);
  assert(manifest.engines.dsh && manifest.engines.node, 'Declare runtime compatibility');
  assert(!manifest.scripts?.prepare && !manifest.scripts?.install && !manifest.scripts?.postinstall, 'Installation must not build or download OCR');
  const locales = ['locale/en.json', 'locale/zh.json'];
  const assets = ['docs/example.svg', 'icon.svg', ...locales];
  assert.deepEqual(manifest.files, ['lib', 'python/ocr/*.py', 'docs/*.md', ...assets, 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE'], 'Review the explicit distribution boundary when adding files');
  assert.equal(manifest.exports['./icon'], './icon.svg');
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');

  const js = await walk(root, 'lib');
  assert(js.every(path => path.endsWith('.js')), 'lib must contain runtime JavaScript only');
  const python = await readdir(resolve(root, 'python/ocr'));
  const py = python.filter(name => name.endsWith('.py')).sort();
  assert.deepEqual(py, helpers.map(name => `${name}.py`).sort(), 'Keep the Python runtime dependency closure complete');
  const docs = ['README.md', 'CHANGELOG.md', 'docs/development.md', 'docs/ocr.md'];
  assert.deepEqual(await walk(root, 'docs'), [...docs.slice(2), 'docs/example.svg'].sort(), 'Review public documentation and images');
  const files = ['package.json', ...js, ...py.map(name => `python/ocr/${name}`), ...docs, ...assets, 'cordis.patch.yml', 'LICENSE'].sort();
  const shipped = new Set(files);
  async function requireFile(path, context) {
    const target = slash(relative(root, resolve(root, path)));
    assert(target && !target.startsWith('../') && !isAbsolute(target), `Path escapes package: ${context}`);
    assert(shipped.has(target), `Missing from package: ${target} (${context})`);
    assert((await lstat(resolve(root, target))).isFile(), `Not a regular file: ${target}`);
  }
  for (const path of files) await requireFile(path, 'distribution');
  for (const [entry, target] of Object.entries(manifest.exports)) {
    if (entry !== './locale/*.json') await requireFile(target, `exports ${entry}`);
  }
  for (const path of locales) {
    const { meta } = JSON.parse(await readFile(resolve(root, path), 'utf8'));
    assert(meta?.title?.trim() && meta?.description?.trim(), `Missing plugin metadata: ${path}`);
  }
  for (const path of ['icon.svg', 'docs/example.svg']) {
    const svg = await readFile(resolve(root, path), 'utf8');
    assert(Buffer.byteLength(svg) <= 256 * 1024 && svg.startsWith('<svg '), `Invalid SVG: ${path}`);
    assert(!/<(?:script|foreignObject|image|style)\b|\s(?:on\w+|(?:xlink:)?href)=/iu.test(svg), `Expected a standalone image: ${path}`);
  }
  const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /\bname:\s*dsh-vrc-translator\s*$/mu);
  assert((await readFile(resolve(root, 'CHANGELOG.md'), 'utf8')).split(/\r?\n/u).includes(`## ${manifest.version}`), 'Missing version in changelog');
  for (const path of js) {
    const source = await readFile(resolve(root, path), 'utf8');
    for (const match of source.matchAll(/\b(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/gu)) {
      await requireFile(resolve(dirname(resolve(root, path)), match[1]), `${path} import`);
    }
    // Helpers and package metadata are resources loaded by URL, not JS imports.
    for (const match of source.matchAll(/new URL\(['"](\.[^'"]+)['"],\s*import\.meta\.url\)/gu)) {
      if (match[1].endsWith('/')) continue;
      await requireFile(resolve(dirname(resolve(root, path)), match[1]), `${path} resource`);
    }
  }
  const client = await readFile(resolve(root, manifest.exports['./client']), 'utf8');
  new Script(client, { filename: manifest.exports['./client'] });
  assert(client.includes(`id: "${manifest.name}"`), 'Client module ID must match package name');
  assert(client.includes(`const VERSION = "${manifest.version}"`), 'Client and manifest versions must agree');
  assert(!/registerHistory|uiConversation|VRC_TRANSLATION_V1/u.test(client), 'Do not restore obsolete native history integration');
  for (const path of docs) {
    const source = await readFile(resolve(root, path), 'utf8');
    for (const match of source.matchAll(/\]\(<?([^\s)>]+)>?\)/gu)) {
      const link = match[1];
      if (/^(?:[a-z][a-z\d+.-]*:|#)/iu.test(link)) continue;
      const target = decodeURIComponent(link.split('#')[0]);
      if (target) await requireFile(resolve(dirname(resolve(root, path)), target), `${path} link`);
    }
  }
  return { files, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await checkProject();
    console.log(`Structure, runtime resources and local documentation links OK (${result.files.length} package files).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
