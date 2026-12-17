import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkProject } from '../scripts/check.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vrc-package-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { files } = await checkProject(root);
  for (const path of files) await cp(join(root, path), join(directory, path), { recursive: true });
  return directory;
}

test('package closure includes both entries, all OCR helpers and documentation but no local tools or dependencies', async () => {
  const { files, manifest } = await checkProject(root);
  assert.equal(manifest.private, true);
  assert(files.includes('lib/index.js') && files.includes('lib/client.js'));
  assert(files.includes('python/ocr/bridge.py') && files.includes('python/ocr/setup_check.py'));
  assert.equal(files.filter(path => path.startsWith('python/ocr/')).length, 9);
  assert(files.includes('docs/ocr.md') && files.includes('docs/development.md'));
  for (const path of ['icon.svg', 'locale/en.json', 'locale/zh.json', 'docs/example.svg', 'CHANGELOG.md']) assert(files.includes(path));
  assert(!files.some(path => /^(?:test|tools|scripts|tmp|dist|\.)\//u.test(path)));
  assert(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
});

test('market entries pin Git commits and agree with the published package', async () => {
  const { files, manifest } = await checkProject(root);
  assert(!files.includes('index.json'));
  const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
  assert.equal(index.format, 1);
  const plugin = index.plugins.find(item => item.name === manifest.name);
  assert.equal(plugin.author, manifest.author);
  assert.equal(plugin.homepage, manifest.homepage);
  const url = plugin.repository.url;
  assert.equal(`git+${url}.git`, manifest.repository.url);
  assert(plugin.versions.length > 0);
  const seen = new Set();
  for (const entry of plugin.versions) {
    assert(!seen.has(entry.version));
    seen.add(entry.version);
    assert.equal(entry.source.type, 'git');
    assert.equal(entry.source.url, url);
    assert.match(entry.source.commit, /^[a-f0-9]{40}$/u);
    assert(Number.isSafeInteger(entry.publishTimestamp) && entry.publishTimestamp > 0 && entry.publishTimestamp < 1e11);
    // A new version is tagged before its separate index commit.
    if (entry.version === manifest.version) assert.equal(entry.engines.dsh, manifest.engines.dsh);
  }
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert(readme.includes(`git+${url}.git#${plugin.versions[0].source.commit}`));
});

test('package checks detect a missing production OCR helper in a standalone copy', async t => {
  const directory = await fixture(t);
  await rm(join(directory, 'python/ocr/bridge.py'));
  await assert.rejects(checkProject(directory), /Python runtime dependency closure/u);
});

test('package checks detect broken local documentation links', async t => {
  const directory = await fixture(t), path = join(directory, 'README.md');
  await writeFile(path, await readFile(path, 'utf8') + '\n[broken](<missing-guide.md>)\n');
  await assert.rejects(checkProject(directory), /Missing from package: missing-guide\.md/u);
});

test('package checks reject incomplete localized metadata and private documentation', async t => {
  const directory = await fixture(t);
  await writeFile(join(directory, 'locale/zh.json'), '{"meta":{"title":"VRChat"}}');
  await assert.rejects(checkProject(directory), /Missing plugin metadata/u);
  await writeFile(join(directory, 'docs/local-notes.md'), 'not for distribution');
  await assert.rejects(checkProject(directory), /Review public documentation/u);
});
