import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(root, 'client.js'), 'utf8');
// Pure source/formatting tests only. This does not emulate React/DOM or verify rendering.
const dictionaries = vm.runInNewContext(`${source.slice(source.indexOf('    const dictionaries = '), source.indexOf('    const css = '))}\ndictionaries`);
const helpers = vm.runInNewContext(`${source.slice(source.indexOf('    function formatMoney('), source.indexOf('    function ModelList('))}\n({ formatSpent, combineUsageMetrics, formatCompactTokens, formatExactTokens, formatUsagePercent })`);
const formatSpent = helpers.formatSpent;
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

test('image-capable models are marked in the settings page', () => {
  assert.ok(source.includes("model.supportsImages === true ? h('span', { className: 'cp-badge' }, t('imageBadge')) : null"));
  assert.ok(source.includes("field(t('imageInput'), t('imageInputSupported'), t('imageInputTitle'))"));
  for (const lang of ['en', 'zh']) { assert.ok(dictionaries[lang].imageBadge); assert.ok(dictionaries[lang].imageInputSupported); }
});
test('spend block shows the reported total, limit and share only', () => {
  assert.equal(formatSpent({ spentCents: 43254, limitCents: 100000 }), `${money(43254)} / ${money(100000)} (43%)`);
  assert.equal(formatSpent({ spentCents: 125 }), money(125));
  assert.equal(formatSpent({ spentCents: 0, limitCents: 100000 }), `${money(0)} / ${money(100000)} (0%)`);
});

test('combined usage merges standard tokenUsage with withheld Cursor totals', () => {
  const standard = { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 50 };
  const cursor = { input: 500, output: 10, cacheRead: 400, cacheWrite: 20, knownCacheInput: 500 };
  assert.deepEqual(JSON.parse(JSON.stringify(helpers.combineUsageMetrics(standard, [cursor, null]))), {
    uncachedInputTokens: 180, outputTokens: 30, cacheReadTokens: 700, cacheWriteTokens: 70,
    billedInput: 950, totalTokens: 980, knownCacheInput: 950, cacheHit: 700 / 950, context: null,
  });
  const unknown = helpers.combineUsageMetrics(undefined, [
    { input: 100, output: 5, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0 },
  ]);
  assert.equal(unknown.totalTokens, 105);
  assert.equal(unknown.cacheHit, null);
  assert.equal(helpers.combineUsageMetrics(standard, []).totalTokens, 470);
});

test('usage metrics replace the standard usage pill instead of adding a separate line', () => {
  assert.doesNotMatch(source, /multi-request|moreTokens|trae-response-metrics|cursor-response-metrics/u);
  assert.match(source, /id: 'usage', order: 1, priority: -20/u);
  assert.match(source, /useProjection\('tokenUsage'\)/u);
  assert.match(source, /useProjection\('traeResponseMetrics'\)/u);
  assert.match(source, /useProjection\('cursorResponseMetrics'\)/u);
});
