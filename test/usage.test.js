import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAdapterClass } from '../src/adapter.js';
import { createUiController } from '../src/ui-controller.js';
import { fetchUsage, matchLane, projectUsage, recentSpend } from '../src/usage.js';
import { options } from './helpers.js';

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const row = (category, spendCents) => ({ day: '1000', category, spendCents, totalTokens: '1000' });

const catalog = [
  { id: 'gpt-x', name: 'GPT X', efforts: ['low', 'high'], routes: { low: { modelId: 'gpt-x', detailsId: 'gpt-x-low', maxMode: false }, high: { modelId: 'gpt-x', detailsId: 'gpt-x-high', maxMode: false } } },
  { id: 'gpt-x-1m-max-mode', name: 'GPT X Max', efforts: ['high'], routes: { high: { modelId: 'gpt-x', detailsId: 'gpt-x-high', maxMode: true } } },
  { id: 'gpt-x-fast', name: 'GPT X (fast)', efforts: ['high'], routes: { high: { modelId: 'gpt-x', detailsId: 'gpt-x-high-fast', maxMode: false } } },
  { id: 'flash', name: 'Flash', efforts: [], routes: { '': { modelId: 'flash', detailsId: 'flash', maxMode: false } } },
];

function fakeDashboard(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = String(url.pathname).split('/').at(-1);
    const body = JSON.parse(init.body);
    calls.push({ method, body, headers: init.headers });
    return handlers[method] ? handlers[method](body) : json({ code: 'not_found' }, 404);
  };
  return { calls, fetchImpl };
}

test('fetchUsage reads the billing cycle and Cursor per-model spend report', async () => {
  const { calls, fetchImpl } = fakeDashboard({
    GetCurrentBillingCycle: () => json({ startDateEpochMillis: '1000', endDateEpochMillis: '2000' }),
    GetDailySpendByCategory: () => json({ effectiveLimitCents: 100000, dailySpend: [row('gpt-x-high', 104), row('flash', 25)] }),
  });
  const report = await fetchUsage(options, 'tok', { fetchImpl });
  assert.deepEqual(report, { start: 1000, end: 2000, rows: [row('gpt-x-high', 104), row('flash', 25)], limitCents: 100000 });
  assert.deepEqual(calls.map(call => call.method), ['GetCurrentBillingCycle', 'GetDailySpendByCategory']);
  assert.deepEqual(calls[1].body, { periodStartMs: 1000, periodEndMs: 2000, groupBy: 'SPEND_GROUP_BY_CATEGORY_MODEL' });
  assert.equal(calls[0].headers.authorization, 'Bearer tok');
  assert.equal(calls[0].headers['connect-protocol-version'], '1');
});

test('fetchUsage works without a spend limit and is undefined without a cycle or a report', async () => {
  const cycle = { GetCurrentBillingCycle: () => json({ startDateEpochMillis: 1000, endDateEpochMillis: 2000 }) };
  const { fetchImpl } = fakeDashboard({ ...cycle, GetDailySpendByCategory: () => json({ dailySpend: [] }) });
  assert.deepEqual(await fetchUsage(options, 'tok', { fetchImpl }), { start: 1000, end: 2000, rows: [] });
  const noReport = fakeDashboard(cycle);
  assert.equal(await fetchUsage(options, 'tok', { fetchImpl: noReport.fetchImpl }), undefined);
  const noCycle = fakeDashboard({ GetCurrentBillingCycle: () => json({}) });
  assert.equal(await fetchUsage(options, 'tok', { fetchImpl: noCycle.fetchImpl }), undefined);
});

test('matchLane resolves details ids and effort suffixes onto the standard lane', () => {
  assert.equal(matchLane('gpt-x-high', catalog).id, 'gpt-x');
  assert.equal(matchLane('gpt-x-high-fast', catalog).id, 'gpt-x-fast');
  assert.equal(matchLane('gpt-x-low', catalog).id, 'gpt-x');
  assert.equal(matchLane('flash', catalog).id, 'flash');
  assert.equal(matchLane('tab-autocomplete', catalog), undefined);
  assert.equal(matchLane('gpt-x-max', catalog), undefined);
});

test('projectUsage reports Cursor spend per lane and over the whole cycle', () => {
  const report = { start: 1000, end: 2000, limitCents: 100000,
    rows: [row('gpt-x-high', 104), row('gpt-x-low', 51), row('flash', 25), row('Other', 15), row('flash', 0)] };
  assert.deepEqual(projectUsage(report, catalog), { start: 1000, end: 2000, spentCents: 195, limitCents: 100000, models: { 'gpt-x': 155, flash: 25 } });
  assert.deepEqual(projectUsage({ start: 1, end: 2, rows: [{ category: 'flash' }] }, catalog), { start: 1, end: 2, spentCents: 0, models: {} });
});

test('recentSpend reports the last seven UTC days, newest first, with unreported days at zero', () => {
  const DAY = 86_400_000;
  const on = (day, category, spendCents) => ({ day: String(day * DAY), category, spendCents, totalTokens: '1000' });
  const report = { start: 1, end: 2, rows: [
    on(15, 'a', 100), on(15, 'b', 25), // today: two categories
    on(9, 'a', 300), // the oldest day in the window
    on(8, 'a', 400), // before the window
    { day: 'nonsense', category: 'a', spendCents: 50 },
  ] };
  const days = recentSpend(report, 15 * DAY + 5 * 3600_000);
  assert.deepEqual(days.map(day => [day.day / DAY, day.spendCents]), [[15, 125], [14, 0], [13, 0], [12, 0], [11, 0], [10, 0], [9, 300]]);
  assert.deepEqual(recentSpend(undefined, 15 * DAY).map(day => day.spendCents), [0, 0, 0, 0, 0, 0, 0]);
  // Fractional cents are rounded once per day, after summing, so the strict Remote contract still accepts the report.
  const fractional = recentSpend({ rows: [on(15, 'a', 0.4), on(15, 'b', 0.4), on(14, 'a', 0.5)] }, 15 * DAY);
  assert.deepEqual(fractional.map(day => day.spendCents), [1, 1, 0, 0, 0, 0, 0]);
});

test('readUsage caches the report per account and is invalidated with the catalog', async () => {
  let reports = 0;
  const tokens = { accessToken: async () => ({ access: 'tok', payload: { subject: 'u1' } }) };
  const adapter = new (createAdapterClass(class {}))(options, tokens, { discover: async () => catalog,
    readReport: async () => { reports++; return { start: 1000, end: 2000, rows: [row('gpt-x-high', 300)] }; } });
  const first = await adapter.readUsage();
  assert.deepEqual(first, { start: 1000, end: 2000, rows: [row('gpt-x-high', 300)] });
  assert.equal(await adapter.readUsage(), first);
  assert.equal(reports, 1);
  await adapter.readUsage({ force: true });
  assert.equal(reports, 2);
  adapter.invalidate();
  await adapter.readUsage();
  assert.equal(reports, 3);
});

test('account status loads the catalog and the spend report together and carries per-model spend', async () => {
  const record = { kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'a', refresh: 'r', expires: Date.now() + 1e6, subject: 'u1', email: 'me@example.com' } };
  const DAY = 86_400_000;
  const report = { start: 1000, end: 2000, limitCents: 100000, rows: [{ ...row('gpt-x-high', 17688), day: String(15 * DAY) }, row('flash', 68)] };
  let readBeforeCatalog;
  const adapter = { catalog: [], invalidate() {},
    listModels: async () => { await new Promise(resolve => setImmediate(resolve)); adapter.catalog = catalog; return catalog; },
    readUsage: async () => { readBeforeCatalog = adapter.catalog.length === 0; return report; } };
  const controller = createUiController({ authorization: {}, credentials: { readRecord: async () => record }, key: 'k', adapter, now: () => 15 * DAY + 3600_000 });
  const status = await controller.call('status');
  assert.equal(readBeforeCatalog, true);
  assert.deepEqual(status.usage, { spentCents: 17756, start: 1000, end: 2000, limitCents: 100000,
    recentDays: [{ day: 15 * DAY, spendCents: 17688 }, ...Array.from({ length: 6 }, (_, offset) => ({ day: (14 - offset) * DAY, spendCents: 0 }))] });
  assert.deepEqual(status.models.find(model => model.id === 'gpt-x'), { id: 'gpt-x', name: 'GPT X', efforts: ['low', 'high'], isDefault: false, spentCents: 17688 });
  assert.equal(status.models.find(model => model.id === 'flash').spentCents, 68);
  assert.equal(status.models.find(model => model.id === 'gpt-x-1m-max-mode').spentCents, undefined);
  assert.equal(status.usageUnavailable, undefined);

  const failing = createUiController({ authorization: {}, credentials: { readRecord: async () => record }, key: 'k',
    adapter: { ...adapter, readUsage: async () => { throw new Error('offline'); } } });
  const offline = await failing.call('status');
  assert.equal(offline.usageUnavailable, true);
  assert.equal(offline.usage, undefined);
  assert.equal(offline.models[0].spentCents, undefined);
});

test('Host and Client Remote contracts are identical and validate the usage fields', async () => {
  const root = resolve(import.meta.dirname, '..');
  const contract = async file => {
    const text = readFileSync(join(root, file), 'utf8');
    return text.slice(text.indexOf('// BEGIN CURSOR REMOTE CONTRACT'), text.indexOf('// END CURSOR REMOTE CONTRACT')).split('\n').map(line => line.trim()).join('\n');
  };
  const [host, client] = await Promise.all([contract('src/ui-remote.js'), contract('client.js')]);
  assert.equal(host, client);
  const { parseUiStatus } = new Function(`${host}\nreturn { parseUiStatus };`)();
  const base = { configured: true, state: 'authorized', modelCount: 1 };
  const recentDays = [{ day: 86400000, spendCents: 125 }, { day: 2 * 86400000, spendCents: 0 }];
  const status = parseUiStatus({ ...base, usage: { spentCents: 43074, start: 1, end: 2, limitCents: 100000, recentDays },
    models: [{ id: 'a', name: 'A', efforts: [], spentCents: 100 }] });
  assert.deepEqual(status.usage, { spentCents: 43074, start: 1, end: 2, limitCents: 100000, recentDays });
  assert.deepEqual(status.models[0], { id: 'a', name: 'A', isDefault: false, efforts: [], spentCents: 100 });
  assert.equal(parseUiStatus({ ...base, usageUnavailable: true }).usageUnavailable, true);
  for (const invalid of [
    { ...base, usage: { spentCents: -1, start: 1, end: 2 } },
    { ...base, usage: { spentCents: 1, start: 2, end: 2 } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, limitCents: 0 } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, recentDays: 'yes' } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, recentDays: [{ day: 86400000 }] } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, recentDays: [{ day: 0, spendCents: 1 }] } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, recentDays: [{ day: 86400000, spendCents: -1 }] } },
    { ...base, usage: { spentCents: 1, start: 1, end: 2, recentDays: Array.from({ length: 8 }, () => recentDays[0]) } },
    { ...base, usageUnavailable: 'yes' },
    { ...base, models: [{ id: 'a', name: 'A', spentCents: 1.5 }] },
  ]) assert.throws(() => parseUiStatus(invalid), /Invalid Cursor/);
});

test('an account replacement during status cannot expose prior spend or models', async () => {
  let record = { kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'a', refresh: 'r', expires: Date.now() + 1e6, subject: 'u1', email: 'first@example.com' } };
  let finish;
  const adapter = { catalog, epoch: 0, readUsage: () => new Promise(resolve => { finish = resolve; }) };
  const controller = createUiController({ authorization: {}, credentials: { readRecord: async () => record }, key: 'k', adapter });
  const pending = controller.call('status');
  await new Promise(resolve => setImmediate(resolve));
  record = { ...record, payload: { ...record.payload, subject: 'u2', email: 'second@example.com' } };
  finish({ start: 1000, end: 2000, rows: [row('gpt-x-high', 100)] });
  const status = await pending;
  assert.equal(status.configured, true);
  assert.deepEqual(status.models, []); assert.equal(status.usage, undefined); assert.equal(status.email, undefined);
});
