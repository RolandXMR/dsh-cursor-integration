import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(root, 'client.js'), 'utf8');
// Pure source/formatting tests only. This does not emulate React/DOM or verify rendering.
const dictionaries = vm.runInNewContext(`${source.slice(source.indexOf('    const dictionaries = '), source.indexOf('    const css = '))}\ndictionaries`);
// A stub createElement lets the pure render helpers run without React.
const helpers = vm.runInNewContext(`const React = { Fragment: 'fragment' }; const h = (type, props, ...children) => ({ type, props, children });\n${source.slice(source.indexOf('    function formatMoney('), source.indexOf('    function ModelList('))}\n({ formatSpent, spendBreakdown, combineUsageMetrics, formatCompactTokens, formatExactTokens, formatUsagePercent })`);
const formatSpent = helpers.formatSpent;
const money = cents => `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

test('account and spend render as labelled blocks instead of text lines', () => {
  assert.match(source, /h\('dl', \{ className: 'cp-facts' \}, facts\.map\(fact => h\('div', \{ className: 'cp-fact', key: fact\.key, 'data-pop': fact\.pop \? '' : undefined,\s*tabIndex: fact\.pop \? 0 : undefined, 'aria-describedby': fact\.pop \? popId : undefined, title: fact\.pop \? undefined : fact\.title \},\s*h\('dt', null, fact\.label\), h\('dd', null, fact\.value,\s*fact\.pop \? h\('div', \{ className: 'cp-pop', role: 'tooltip', id: popId \}, h\('div', \{ className: 'cp-pop-in' \}, fact\.pop\)\) : null\)\)\)\)/u);
  assert.match(source, /\{ key: 'account', label: t\('account'\), value: status\.email \}/u);
  assert.match(source, /\{ key: 'spent', label: t\('spent'\), value: formatSpent\(status\.usage\),\s*pop: status\.usage\.recentDays\?\.length \? spendBreakdown\(\{ usage: status\.usage, t, formatDate \}\) : undefined,/u);
  assert.doesNotMatch(source, /cp-intro|cp-account|formatCycle|t\('intro'\)/u);
  assert.match(source, /\.cp-facts\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:8px;margin:16px 0 0\}/u);
  assert.match(source, /\.cp-fact\{[^}]*border:1px solid var\(--cp-border\);border-radius:var\(--dsw-radius-md,12px\)/u);
});

test('hover breakdown lists the last seven days with their total and the reset date', () => {
  const t = key => dictionaries.en[key];
  const recentDays = [{ day: 15 * 86400000, spendCents: 125 }, { day: 14 * 86400000, spendCents: 0 }, { day: 13 * 86400000, spendCents: 4940 }];
  const usage = { spentCents: 5065, start: 1, end: 2 * 86400000, limitCents: 100000, recentDays };
  const zones = [];
  const formatDate = (date, options) => { zones.push(options.timeZone); return `D${date / 86400000}`; };
  // Objects come from another vm context, so compare plain data.
  const plain = value => JSON.parse(JSON.stringify(value));
  const [head, reset, rows] = plain(helpers.spendBreakdown({ usage, t, formatDate })).children;
  assert.deepEqual(head, { type: 'div', props: { className: 'cp-pop-head' }, children: [
    { type: 'span', props: null, children: ['Last 7 days'] },
    { type: 'span', props: { className: 'cp-pop-value' }, children: ['$50.65'] }] });
  assert.deepEqual(reset, { type: 'p', props: { className: 'cp-pop-reset' }, children: ['Resets D2'] });
  assert.deepEqual(rows.children.flat().map(row => [row.children[0].children, row.children[1].children]), [
    [['D15', { type: 'span', props: { className: 'cp-pop-today' }, children: [' (Today)'] }], ['$1.25']],
    // The stub keeps the null "today" marker that React would drop.
    [['D14', null], ['$0.00']],
    [['D13', null], ['$49.40']],
  ]);
  assert.deepEqual(zones, [undefined, 'UTC', 'UTC', 'UTC']);
});

test('the spent block reveals its breakdown on hover or focus', () => {
  assert.match(source, /@media \(hover:hover\)\{\.cp-fact\[data-pop\]:hover\{[^}]*\}\.cp-fact\[data-pop\]:hover \.cp-pop\{opacity:1;visibility:visible;transform:none;pointer-events:auto\}\}/u);
  assert.match(source, /\.cp-fact\[data-pop\]:focus-within \.cp-pop\{opacity:1;visibility:visible;transform:none;pointer-events:auto\}/u);
  assert.match(source, /\.cp-pop\{position:absolute;z-index:20;top:100%;[^}]*padding-top:6px;[^}]*pointer-events:none\}/u);
  assert.match(source, /\.cp-fact\{position:relative;min-width:0;/u);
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
  const unknownSingleRequest = helpers.combineUsageMetrics(
    { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0, unknownCacheInput: 100 }],
  );
  assert.equal(unknownSingleRequest.totalTokens, 120);
  assert.equal(unknownSingleRequest.cacheHit, null);
});

test('usage metrics replace the standard usage pill instead of adding a separate line', () => {
  assert.doesNotMatch(source, /multi-request|moreTokens|trae-response-metrics|cursor-response-metrics/u);
  assert.match(source, /id: 'usage', order: 1, priority: -20/u);
  assert.match(source, /useProjection\('tokenUsage'\)/u);
  assert.match(source, /useProjection\('traeResponseMetrics'\)/u);
  assert.match(source, /useProjection\('cursorResponseMetrics'\)/u);
});
