import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(root, 'client.js'), 'utf8');
// Pure source/formatting tests only. This does not emulate React/DOM or verify rendering.
const dictionaries = vm.runInNewContext(`${source.slice(source.indexOf('    const dictionaries = '), source.indexOf('    const css = '))}\ndictionaries`);
const formatSpent = vm.runInNewContext(`${source.slice(source.indexOf('    function formatMoney('), source.indexOf('    function ModelList('))}\nformatSpent`);
const money = cents => `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

test('account and spend render as labelled blocks instead of text lines', () => {
  assert.match(source, /h\('dl', \{ className: 'cp-facts' \}, facts\.map\(fact => h\('div', \{ className: 'cp-fact', key: fact\.key, title: fact\.title \},\s*h\('dt', null, fact\.label\), h\('dd', null, fact\.value\)\)\)\)/u);
  assert.match(source, /\{ key: 'account', label: t\('account'\), value: status\.email \}/u);
  assert.match(source, /\{ key: 'spent', label: t\('spent'\), value: formatSpent\(status\.usage\), title: `\$\{t\('resets'\)/u);
  assert.doesNotMatch(source, /cp-intro|cp-account|formatCycle|t\('intro'\)/u);
  assert.match(source, /\.cp-facts\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:8px;margin:16px 0 0\}/u);
  assert.match(source, /\.cp-fact\{[^}]*border:1px solid var\(--cp-border\);border-radius:var\(--dsw-radius-md,12px\)/u);
});

test('every label is localized in both languages and the removed intro labels are gone', () => {
  const used = [...source.matchAll(/\bt\('([^']+)'\)/gu)].map(match => match[1]);
  for (const lang of ['en', 'zh']) {
    for (const key of used) assert.ok(dictionaries[lang][key], `Missing ${lang} label: ${key}`);
    for (const key of ['account', 'spent', 'resets', 'usageUnavailable']) assert.ok(dictionaries[lang][key]);
    assert.ok(!('intro' in dictionaries[lang]) && !('spentCycle' in dictionaries[lang]));
  }
});

test('spend block shows the reported total, limit and share only', () => {
  assert.equal(formatSpent({ spentCents: 43254, limitCents: 100000 }), `${money(43254)} / ${money(100000)} (43%)`);
  assert.equal(formatSpent({ spentCents: 125 }), money(125));
  assert.equal(formatSpent({ spentCents: 0, limitCents: 100000 }), `${money(0)} / ${money(100000)} (0%)`);
});
