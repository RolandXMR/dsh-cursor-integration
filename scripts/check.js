import { readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const syntax = file => {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
for (const dir of ['src', 'src/vendor', 'test', 'scripts']) for (const file of await readdir(join(root, dir))) if (file.endsWith('.js')) syntax(join(root, dir, file));
syntax(join(root, 'client.js'));

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (manifest.type !== 'module' || manifest.dsh?.bundle?.patch !== './cordis.patch.yml') throw new Error('Invalid DSH manifest');
if (!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes')) throw new Error('Account controls require the DSH Remote facade');
for (const file of ['client.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg', 'src/index.js', 'src/vendor/LICENSE-oh-my-pi', 'locale/en.json', 'locale/zh.json']) {
  if (!(await stat(join(root, file))).isFile()) throw new Error(`Missing distribution file: ${file}`);
}
// Every configurable field needs a label in both languages.
const configKeys = [...(await readFile(join(root, 'src/index.js'), 'utf8')).matchAll(/^ {2}(\w+): z\./gmu)].map(match => match[1]);
for (const lang of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(join(root, 'locale', `${lang}.json`), 'utf8'));
  if (!locale.meta?.title || !locale.meta?.description) throw new Error(`Missing ${lang} display metadata`);
  for (const key of configKeys) if (typeof locale.config?.[key] !== 'string') throw new Error(`Missing ${lang} config label: ${key}`);
}
const svg = await readFile(join(root, 'icon.svg'), 'utf8');
if (!svg.includes('viewBox="0 0 24 24"') || /<(?:script|style|image|foreignObject|text)\b|\bon\w+=/iu.test(svg) || Buffer.byteLength(svg) > 256 * 1024) throw new Error('Invalid self-contained icon');

// The Remote contract must be byte-identical between Host and Client (modulo indentation).
const contract = text => {
  const start = text.indexOf('// BEGIN CURSOR REMOTE CONTRACT'); const end = text.indexOf('// END CURSOR REMOTE CONTRACT');
  if (start < 0 || end < 0) throw new Error('Missing Remote contract markers');
  return text.slice(start, end).split('\n').map(line => line.trim()).join('\n');
};
if (contract(await readFile(join(root, 'src/ui-remote.js'), 'utf8')) !== contract(await readFile(join(root, 'client.js'), 'utf8'))) {
  throw new Error('Host and Client Remote contracts differ');
}
// Never persist tokens in configuration or log them.
for (const file of await readdir(join(root, 'src'))) {
  if (!file.endsWith('.js')) continue;
  const text = await readFile(join(root, 'src', file), 'utf8');
  if (/console\.(?:log|info|debug)\(/u.test(text)) throw new Error(`Unexpected console logging in src/${file}`);
}
console.log('Syntax, manifest, locales, icon, Remote contract and distribution resources: PASS');
