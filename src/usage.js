import { PATHS, failure } from './options.js';

const epoch = value => Number.isSafeInteger(value) ? value : typeof value === 'string' && /^\d{1,15}$/u.test(value) ? Number(value) : 0;
const cents = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** One Connect-JSON dashboard RPC with the same bearer grant the model catalog uses. */
async function dashboard(options, accessToken, method, body, { fetchImpl, signal }) {
  const timeout = AbortSignal.timeout(options.requestTimeoutMs);
  let response;
  try {
    response = await fetchImpl(new URL(`${PATHS.dashboard}/${method}`, options.apiBaseURL), {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { ...(options.attribution ?? {}), accept: 'application/json', authorization: `Bearer ${accessToken}`,
        'connect-protocol-version': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw failure('Cursor request cancelled.', 'ABORTED');
    return undefined;
  }
  if (!response.ok) return undefined;
  return response.json().catch(() => undefined);
}

/**
 * Cursor's own spend report for the signed-in account's current cycle: the dollars charged per
 * model per day and the account's effective spend limit. Read-only; nothing is derived.
 */
export async function fetchUsage(options, accessToken, { fetchImpl = fetch, signal } = {}) {
  const call = (method, body) => dashboard(options, accessToken, method, body, { fetchImpl, signal });
  const cycle = await call('GetCurrentBillingCycle', {});
  const start = epoch(cycle?.startDateEpochMillis); const end = epoch(cycle?.endDateEpochMillis);
  if (!start || end <= start) return undefined;
  const spend = await call('GetDailySpendByCategory', { periodStartMs: start, periodEndMs: end, groupBy: 'SPEND_GROUP_BY_CATEGORY_MODEL' });
  if (!Array.isArray(spend?.dailySpend)) return undefined;
  const limitCents = spend.effectiveLimitCents;
  return { start, end, rows: spend.dailySpend, ...(Number.isSafeInteger(limitCents) && limitCents > 0 ? { limitCents } : {}) };
}

const laneMax = model => Object.values(model?.routes ?? {}).some(route => route?.maxMode === true);

/** The catalog lane Cursor billed a model as: an exact route details id, else `<modelId>-<effort>`. */
export function matchLane(intent, catalog) {
  if (typeof intent !== 'string' || !intent) return undefined;
  const exact = catalog.filter(model => Object.values(model.routes ?? {}).some(route => route?.detailsId === intent));
  // MAX and standard lanes share a details id and the report does not say which ran, so spend lands on the standard lane.
  if (exact.length) return exact.find(model => !laneMax(model)) ?? exact[0];
  let best;
  for (const model of catalog) {
    const id = Object.values(model.routes ?? {}).find(route => typeof route?.modelId === 'string' && (intent === route.modelId
      || (intent.startsWith(`${route.modelId}-`) && model.efforts.includes(intent.slice(route.modelId.length + 1)))))?.modelId;
    if (id && (!best || id.length > best.id.length)) best = { id, model };
  }
  if (!best) return undefined;
  const lanes = catalog.filter(model => Object.values(model.routes ?? {}).some(route => route?.modelId === best.id));
  return lanes.find(model => !laneMax(model)) ?? best.model;
}

/** Spent per catalog lane and over the whole cycle, exactly as Cursor reports it. */
export function projectUsage(report, catalog) {
  const models = {}; let spentCents = 0;
  for (const row of Array.isArray(report?.rows) ? report.rows : []) {
    const charged = cents(row?.spendCents);
    if (!charged) continue;
    spentCents += charged;
    const model = matchLane(row?.category, catalog);
    if (model) models[model.id] = (models[model.id] ?? 0) + charged;
  }
  return { start: report.start, end: report.end, spentCents: Math.round(spentCents),
    ...(report.limitCents ? { limitCents: report.limitCents } : {}), models };
}

const DAY_MS = 86_400_000;

/**
 * Dollars charged per day over the last seven reported days, newest first. Cursor buckets its
 * report by UTC day, so the window is the seven UTC days ending with today's; days without a
 * row are reported as zero.
 */
export function recentSpend(report, now = Date.now()) {
  const today = Math.floor(now / DAY_MS);
  const days = Array.from({ length: 7 }, (_, offset) => ({ day: (today - offset) * DAY_MS, spendCents: 0 }));
  for (const row of Array.isArray(report?.rows) ? report.rows : []) {
    const index = today - Math.floor(epoch(row?.day) / DAY_MS);
    if (index >= 0 && index < days.length) days[index].spendCents += cents(row?.spendCents);
  }
  // The Remote contract accepts whole cents; round each day once its rows are summed.
  for (const day of days) day.spendCents = Math.round(day.spendCents);
  return days;
}
