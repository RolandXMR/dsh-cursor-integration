export const PROVIDER = 'cursor';
export const OWNER = 'cursor-integration';

/** Released Cursor agent CLI build whose protocol surface the vendored OMP codecs mirror. */
export const CURSOR_CLIENT_VERSION = 'cli-2026.09.02-c22c1a3';
/** OAuth client the Cursor IDE renews its login session with (verified in Cursor Desktop 3.32 and OMP). */
export const CURSOR_CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB';
export const CURSOR_LOGIN_URL = 'https://cursor.com/loginDeepControl';

export const PATHS = Object.freeze({
  poll: '/auth/poll',
  refresh: '/oauth/token',
  me: '/aiserver.v1.DashboardService/GetMe',
  dashboard: '/aiserver.v1.DashboardService',
  run: '/agent.v1.AgentService/Run',
  usableModels: '/agent.v1.AgentService/GetUsableModels',
  defaultModel: '/agent.v1.AgentService/GetDefaultModelForCli',
  availableModels: '/aiserver.v1.AiService/AvailableModels',
});

export const DEFAULTS = Object.freeze({
  apiBaseURL: 'https://api2.cursor.sh',
  clientVersion: CURSOR_CLIENT_VERSION,
  openBrowser: true,
  requestTimeoutMs: 30_000,
  loginTimeoutMs: 300_000,
  idleTimeoutMs: 180_000,
  parkedTimeoutMs: 660_000, // Leave time to deliver a result after DSH's 600-second job wait.
  modelCacheMs: 300_000,
  fallbackContextWindow: 96_000, // DSH pressure budget when Cursor omits model capacity.
  maxFrameBytes: 16 * 1024 * 1024,
  maxParkedRuns: 8,
  auxiliaryProvider: '',
  auxiliaryModel: '',
});

const CURSOR_HOST = /(?:^|\.)(?:cursor\.sh|cursor\.com|cursorapi\.com)$/u;

export function resolveOptions(input = {}) {
  const options = { ...DEFAULTS, ...input };
  const base = new URL(options.apiBaseURL);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !CURSOR_HOST.test(base.hostname)) {
    throw new Error('apiBaseURL must be an HTTPS Cursor API origin (cursor.sh, cursor.com or cursorapi.com)');
  }
  options.apiBaseURL = base.origin;
  if (typeof options.clientVersion !== 'string' || !/^[\w.-]{1,64}$/u.test(options.clientVersion)) throw new Error('clientVersion must be a Cursor client build identifier');
  if (typeof options.openBrowser !== 'boolean') throw new Error('openBrowser must be a boolean');
  for (const key of ['auxiliaryProvider', 'auxiliaryModel']) {
    if (typeof options[key] !== 'string' || /[\r\n\0]/u.test(options[key])) throw new Error(`${key} must be a provider/model identifier`);
    options[key] = options[key].trim();
  }
  if (Boolean(options.auxiliaryProvider) !== Boolean(options.auxiliaryModel)) throw new Error('auxiliaryProvider and auxiliaryModel must be configured together');
  if (options.auxiliaryProvider === PROVIDER) throw new Error('The auxiliary provider must not route back to Cursor');
  for (const key of ['requestTimeoutMs', 'loginTimeoutMs', 'idleTimeoutMs', 'parkedTimeoutMs', 'modelCacheMs', 'fallbackContextWindow', 'maxFrameBytes', 'maxParkedRuns']) {
    if (!Number.isSafeInteger(options[key]) || options[key] <= 0 || options[key] > 1_000_000_000) throw new Error(`${key} must be a positive integer`);
  }
  return Object.freeze(options);
}

export function failure(message, code = 'TRANSPORT', extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** Headers shared by Cursor's authenticated CLI RPCs (mirrors OMP `cursorClientHeaders`). */
export function cursorHeaders(options, accessToken, contentType = 'application/proto') {
  return {
    ...(options.attribution ?? {}),
    'content-type': contentType,
    authorization: `Bearer ${accessToken}`,
    'x-cursor-client-type': 'cli',
    'x-cursor-client-version': options.clientVersion,
    // Privacy mode: Cursor must not retain prompts; retention-required models are filtered from the catalog.
    'x-ghost-mode': 'true',
    'connect-protocol-version': '1',
  };
}
