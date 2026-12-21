import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

// BEGIN CURSOR REMOTE CONTRACT — keep byte-identical to the Client factory.
const REMOTE_NAMESPACE = 'cursorIntegration';
const UI_METHODS = ['status', 'start', 'cancel', 'refresh', 'signOut'];
const MAX_CENTS = 1_000_000_000_000;
function parseAttemptId(value) {
  if (typeof value !== 'string' || !value || value.length > 128) throw new TypeError('Invalid Cursor attempt ID.');
  return value;
}
function parseUiModel(value) {
  const text = (item, max) => typeof item === 'string' && item.length > 0 && item.length <= max;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !text(value.id, 256) || !text(value.name, 256)) throw new TypeError('Invalid Cursor model.');
  const model = { id: value.id, name: value.name, isDefault: value.isDefault === true, efforts: [] };
  if (value.contextWindow !== undefined) {
    if (!Number.isSafeInteger(value.contextWindow) || value.contextWindow <= 0 || value.contextWindow > 1_000_000_000) throw new TypeError('Invalid Cursor model context.');
    model.contextWindow = value.contextWindow;
  }
  if (value.efforts !== undefined) {
    if (!Array.isArray(value.efforts) || value.efforts.length > 16 || value.efforts.some(effort => !text(effort, 64))) throw new TypeError('Invalid Cursor model efforts.');
    model.efforts = [...value.efforts];
  }
  if (value.defaultEffort !== undefined) {
    if (!model.efforts.includes(value.defaultEffort)) throw new TypeError('Invalid Cursor default effort.');
    model.defaultEffort = value.defaultEffort;
  }
  if (value.supportsImages !== undefined) {
    if (typeof value.supportsImages !== 'boolean') throw new TypeError('Invalid Cursor image input capability.');
    model.supportsImages = value.supportsImages;
  }
  if (value.spentCents !== undefined) {
    if (!Number.isSafeInteger(value.spentCents) || value.spentCents < 0 || value.spentCents > MAX_CENTS) throw new TypeError('Invalid Cursor model spend.');
    model.spentCents = value.spentCents;
  }
  return model;
}
function parseUiStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.configured !== 'boolean'
      || !['idle', 'pending', 'authorized', 'cancelled', 'failed'].includes(value.state)
      || !Number.isSafeInteger(value.modelCount) || value.modelCount < 0 || value.modelCount > 256) throw new TypeError('Invalid Cursor account status.');
  const status = { configured: value.configured, state: value.state, modelCount: value.modelCount, models: [] };
  if (value.models !== undefined) {
    if (!Array.isArray(value.models) || value.models.length !== value.modelCount) throw new TypeError('Invalid Cursor model roster.');
    status.models = value.models.map(parseUiModel);
  }
  if (value.usage !== undefined) {
    const usage = value.usage;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage) || !Number.isSafeInteger(usage.spentCents) || usage.spentCents < 0 || usage.spentCents > MAX_CENTS
        || !Number.isSafeInteger(usage.start) || !Number.isSafeInteger(usage.end) || usage.start <= 0 || usage.end <= usage.start
        || (usage.limitCents !== undefined && (!Number.isSafeInteger(usage.limitCents) || usage.limitCents <= 0 || usage.limitCents > MAX_CENTS))
        || (usage.recentDays !== undefined && (!Array.isArray(usage.recentDays) || usage.recentDays.length > 7
          || usage.recentDays.some(day => !day || typeof day !== 'object' || Array.isArray(day) || !Number.isSafeInteger(day.day) || day.day <= 0
            || !Number.isSafeInteger(day.spendCents) || day.spendCents < 0 || day.spendCents > MAX_CENTS)))) throw new TypeError('Invalid Cursor usage.');
    status.usage = { spentCents: usage.spentCents, start: usage.start, end: usage.end,
      ...(usage.limitCents !== undefined ? { limitCents: usage.limitCents } : {}),
      ...(usage.recentDays !== undefined ? { recentDays: usage.recentDays.map(day => ({ day: day.day, spendCents: day.spendCents })) } : {}) };
  }
  if (value.usageUnavailable !== undefined) {
    if (typeof value.usageUnavailable !== 'boolean') throw new TypeError('Invalid Cursor usage status.');
    status.usageUnavailable = value.usageUnavailable;
  }
  if (value.attemptId !== undefined) status.attemptId = parseAttemptId(value.attemptId);
  for (const field of ['error', 'email']) if (value[field] !== undefined) {
    if (typeof value[field] !== 'string' || value[field].length > 2048) throw new TypeError(`Invalid Cursor status ${field}.`);
    status[field] = value[field];
  }
  if (value.notice !== undefined) {
    if (!value.notice || typeof value.notice !== 'object' || typeof value.notice.message !== 'string' || value.notice.message.length > 2048) throw new TypeError('Invalid Cursor notice.');
    status.notice = { message: value.notice.message };
    if (typeof value.notice.url === 'string' && value.notice.url.length <= 4096) {
      const url = new URL(value.notice.url);
      if (url.protocol === 'https:' && url.hostname === 'cursor.com' && !url.username && !url.password) status.notice.url = url.href;
    }
  }
  return status;
}
const attemptCodec = { mode: 'strict', typeSymbol: 'CursorUiAttemptId', create: () => ({ parse: parseAttemptId }) };
const statusCodec = { mode: 'strict', typeSymbol: 'CursorUiStatus', create: () => ({ parse: parseUiStatus }), encode: parseUiStatus, decode: parseUiStatus };
const UI_REMOTE = {
  package: 'dsh-cursor-integration',
  descriptors: UI_METHODS.map(method => ({
    id: `dsh-cursor-integration#${REMOTE_NAMESPACE}/${method}`,
    service: REMOTE_NAMESPACE, namespace: REMOTE_NAMESPACE, method,
    invocation: { kind: 'direct' },
    parameters: method === 'cancel' ? [{ name: 'attemptId', wire: 'attemptId', source: 'json', codec: attemptCodec }] : [],
    result: statusCodec,
  })),
};
// END CURSOR REMOTE CONTRACT

export { UI_REMOTE, parseUiStatus };

/** Native Remote endpoints are browser-owned account controls, never agent tools. */
class CursorUiRemoteService extends TypertRemoteService {
  constructor(ctx, controller) {
    super(ctx, REMOTE_NAMESPACE);
    this.controller = controller;
    for (const initialize of remoteInitializers) initialize.call(this);
  }
  async callBrowser(action, payload) {
    const peer = this.ctx.invocation?.peer;
    // Desktop now uses a Peer owned by its private credential verifier. Other owner Peers can belong to API clients.
    const desktop = peer?.principal.kind === 'owner'
      && peer.ctx?.fiber.parent.fiber.runtime?.name === 'host-authentication-desktop';
    if (!peer || (!desktop && peer !== this.ctx.connection.browserPeer)) {
      throw new RemoteError('cursor/forbidden', 'Cursor account controls are available only to the authenticated browser UI.', {});
    }
    try { return parseUiStatus(await this.controller.call(action, payload)); }
    catch { throw new RemoteError('cursor/action-failed', 'Cursor operation failed. Check the network and your Cursor account, then retry.', {}); }
  }
  status() { return this.callBrowser('status'); }
  start() { return this.callBrowser('start'); }
  cancel(attemptId) { return this.callBrowser('cancel', { attemptId }); }
  refresh() { return this.callBrowser('refresh'); }
  signOut() { return this.callBrowser('signOut'); }
}

// Standard Remote decorators expose an initializer contract in installed DSH; invoke that public API in native JS.
const remoteInitializers = [];
for (const name of UI_METHODS) {
  Remote(CursorUiRemoteService.prototype[name], {
    kind: 'method', name, static: false, private: false,
    addInitializer(initialize) { remoteInitializers.push(initialize); },
  });
}

export function installUiRemote(ctx, controller) {
  ctx.typert.register({ package: UI_REMOTE.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: UI_REMOTE.descriptors });
  return new CursorUiRemoteService(ctx, controller);
}
