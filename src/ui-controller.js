import { randomUUID } from 'node:crypto';
import { PROVIDER, failure } from './options.js';
import { REAUTH_RECORD, matchesGrant } from './auth.js';
import { projectUsage, recentSpend } from './usage.js';

function projectModels(catalog, usage) {
  return catalog.slice(0, 256).map(model => {
    const spent = usage?.models?.[model.id];
    return {
      id: model.id.slice(0, 256), name: model.name.slice(0, 256),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      efforts: model.efforts.slice(0, 16),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      isDefault: model.isDefault === true,
      ...(model.supportsImages === true ? { supportsImages: true } : {}),
      ...(spent ? { spentCents: Math.round(spent) } : {}),
    };
  });
}

/** User-only account controls over the registered DSH authorization flow. Token values never leave Host. */
export function createUiController({ authorization, credentials, key, adapter, onCatalog = () => {}, now = Date.now }) {
  let attempt;
  let disposed = false;
  const status = async () => {
    let record = await credentials.readRecord(key);
    const subject = record?.payload?.subject; const epoch = adapter.epoch; const initialAttempt = attempt;
    let configured = matchesGrant(record);
    let catalogError; let report;
    if (configured && attempt?.state !== 'pending') {
      // The catalog and the spend report are independent reads, so they load together.
      const results = await Promise.all([
        adapter.catalog.length ? undefined : adapter.listModels(PROVIDER).then(
          () => { if (!adapter.catalog.length) catalogError = 'Signed in, but no Cursor models were loaded. Try Refresh.'; },
          () => { catalogError = 'Signed in, but the Cursor model catalog could not be loaded. Try Refresh.'; }),
        // Usage is optional: the card reports it as unavailable instead of failing the account status.
        adapter.readUsage().catch(() => undefined),
      ]);
      report = results[1];
      // Discovery may have refreshed or retired the grant; report the record as it is now.
      record = await credentials.readRecord(key);
      configured = matchesGrant(record);
    }
    if (disposed || attempt !== initialAttempt || adapter.epoch !== epoch || record?.payload?.subject !== subject) {
      return { configured, state: attempt?.state ?? (configured ? 'authorized' : 'idle'), models: [], modelCount: 0 };
    }
    const email = configured ? record?.payload?.email : undefined;
    const active = configured && attempt?.state !== 'pending';
    const usage = active && report ? projectUsage(report, adapter.catalog) : undefined;
    const models = active ? projectModels(adapter.catalog, usage) : [];
    return { configured, state: attempt?.state ?? (configured ? 'authorized' : 'idle'),
      ...(attempt?.id ? { attemptId: attempt.id } : {}), ...(attempt?.notice ? { notice: attempt.notice } : {}),
      ...(attempt?.error ?? catalogError ? { error: attempt?.error ?? catalogError } : {}),
      ...(email ? { email } : {}), models, modelCount: models.length,
      ...(usage ? { usage: { spentCents: usage.spentCents, start: usage.start, end: usage.end,
        ...(usage.limitCents ? { limitCents: usage.limitCents } : {}), recentDays: recentSpend(report, now()) } } : active ? { usageUnavailable: true } : {}) };
  };
  return {
    async call(endpoint, payload = {}) {
      if (disposed) throw failure('Cursor settings have been disposed.', 'REGISTRATION_DISPOSED');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(field => field !== 'attemptId')) {
        throw failure('Invalid Cursor UI request.', 'INVALID_REQUEST');
      }
      if (endpoint === 'status') return status();
      if (endpoint === 'start') {
        if (attempt?.state === 'pending') throw failure('Cursor sign-in is already in progress.', 'INVALID_REQUEST');
        const current = { id: randomUUID(), state: 'pending', controller: new AbortController() };
        attempt = current;
        current.promise = authorization.begin({ key, method: 'browser', signal: current.controller.signal,
          interaction: {
            notify(notice) { if (attempt === current) current.notice = { message: notice.message, ...(notice.url ? { url: notice.url } : {}) }; },
            async prompt() { throw failure('The Cursor browser flow does not request typed input.', 'UNSUPPORTED_OPTION'); },
          },
        }).then(async outcome => {
          if (attempt !== current) return;
          current.notice = undefined;
          if (outcome.status === 'authorized') {
            try { await adapter.refreshCatalog({ force: true }); onCatalog(); }
            catch { current.error = 'Signed in, but the model catalog could not be loaded. Try Refresh.'; }
          }
          current.state = outcome.status;
        }, () => {
          if (attempt !== current) return;
          current.state = current.controller.signal.aborted ? 'cancelled' : 'failed'; current.notice = undefined;
          if (current.state === 'failed') current.error = 'Cursor sign-in failed or timed out. Try again.';
        });
        return status();
      }
      if (endpoint === 'cancel') {
        if (attempt?.state === 'pending' && payload.attemptId === attempt.id) { attempt.controller.abort(); authorization.cancel(key); }
        return status();
      }
      if (endpoint === 'refresh') {
        if (attempt?.state === 'pending') throw failure('Wait for sign-in to finish before refreshing.', 'INVALID_REQUEST');
        // The catalog and the spend report are independent reads, so they refresh together.
        await Promise.all([adapter.refreshCatalog({ force: true }), adapter.readUsage({ force: true }).catch(() => {})]);
        onCatalog();
        if (attempt) attempt.error = undefined;
        return status();
      }
      if (endpoint === 'signOut') {
        if (attempt?.state === 'pending') { attempt.controller.abort(); authorization.cancel(key); }
        await credentials.modifyRecord(key, async () => REAUTH_RECORD);
        attempt = undefined; adapter.invalidate(); onCatalog();
        return status();
      }
      throw failure('Unknown Cursor UI action.', 'INVALID_REQUEST');
    },
    dispose() { disposed = true; if (attempt?.state === 'pending') { attempt.controller.abort(); authorization.cancel(key); } },
  };
}
