import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CURSOR_CLIENT_ID, CURSOR_LOGIN_URL, PATHS, failure } from './options.js';

/** Refresh this long before the access token's own expiry. */
export const REFRESH_AHEAD_MS = 5 * 60 * 1000;
const POLL_BASE_DELAY_MS = 1000;
const POLL_MAX_DELAY_MS = 10_000;
const PROFILE_TIMEOUT_MS = 3000;

const base64url = bytes => Buffer.from(bytes).toString('base64url');

export function generatePkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function buildLoginUrl({ challenge, uuid }) {
  const params = new URLSearchParams({ challenge, uuid, mode: 'login', redirectTarget: 'cli' });
  return `${CURSOR_LOGIN_URL}?${params}`;
}

export function isCursorLoginUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'cursor.com' && url.pathname === '/loginDeepControl' && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

/** Host-side browser launch with a fixed argv; never a shell command line. */
export function openBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!isCursorLoginUrl(url)) throw failure('Refusing to open a non-Cursor login URL.', 'INVALID_REQUEST');
  const command = platform === 'darwin' ? ['open', [url]]
    : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawnImpl(command[0], command[1], { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch { return false; }
}

export function decodeJwtPayload(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : undefined;
  } catch { return undefined; }
}

export function tokenExpiry(token, now = Date.now()) {
  const exp = decodeJwtPayload(token)?.exp;
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : now + 60 * 60 * 1000;
}

export function tokenSubject(token) {
  const sub = decodeJwtPayload(token)?.sub;
  return typeof sub === 'string' && sub.trim() ? sub.trim() : undefined;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? failure('Cursor sign-in cancelled.', 'ABORTED')); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  const abort = () => { clearTimeout(timer); reject(signal.reason ?? failure('Cursor sign-in cancelled.', 'ABORTED')); };
  signal?.addEventListener('abort', abort, { once: true });
});

/** Poll Cursor until the browser authorizes this PKCE attempt. 404 means "not yet". */
export async function pollLogin(options, { uuid, verifier, signal, fetchImpl = fetch, now = Date.now, wait = sleep }) {
  const deadline = now() + options.loginTimeoutMs;
  let delay = POLL_BASE_DELAY_MS; let consecutiveErrors = 0;
  const transient = cause => {
    if (++consecutiveErrors >= 3) throw failure('Cursor sign-in polling failed repeatedly. Check the network and retry.', 'TRANSPORT', { cause });
  };
  while (now() < deadline) {
    await wait(delay, signal);
    signal?.throwIfAborted();
    let response; let data;
    try {
      const url = new URL(PATHS.poll, options.apiBaseURL);
      url.searchParams.set('uuid', uuid); url.searchParams.set('verifier', verifier);
      // Each poll is bounded on its own; the login deadline is only checked between polls.
      const timeout = AbortSignal.timeout(options.requestTimeoutMs);
      response = await fetchImpl(url, { headers: { ...(options.attribution ?? {}), accept: 'application/json' }, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (response.status === 404) { consecutiveErrors = 0; delay = Math.min(delay * 1.2, POLL_MAX_DELAY_MS); continue; }
      // Server errors and rate limits are transient, like network failures (OMP counts them toward the same limit).
      if (response.status === 429 || response.status >= 500) { transient(failure(`HTTP ${response.status}`, 'SERVER')); continue; }
      if (!response.ok) throw failure(`Cursor sign-in polling failed (HTTP ${response.status}).`, 'AUTH');
      data = await response.json().catch(() => undefined);
    } catch (error) {
      if (signal?.aborted) throw failure('Cursor sign-in cancelled.', 'ABORTED');
      if (error?.code === 'AUTH' || error?.code === 'TRANSPORT') throw error;
      transient(error);
      continue;
    }
    consecutiveErrors = 0;
    if (typeof data?.accessToken !== 'string' || !data.accessToken) throw failure('Cursor sign-in returned no access token.', 'AUTH');
    return { access: data.accessToken, refresh: typeof data.refreshToken === 'string' ? data.refreshToken : '' };
  }
  throw failure('Cursor browser sign-in timed out. Start a new sign-in attempt.', 'TIMEOUT');
}

/** Account e-mail from Cursor's own profile RPC; a failed lookup just leaves it off. */
export async function fetchAccountEmail(options, access, { fetchImpl = fetch, signal } = {}) {
  const subject = tokenSubject(access);
  if (!subject) return undefined;
  try {
    const timeout = AbortSignal.timeout(PROFILE_TIMEOUT_MS);
    const response = await fetchImpl(new URL(PATHS.me, options.apiBaseURL), {
      method: 'POST',
      headers: { ...(options.attribution ?? {}), accept: 'application/json', authorization: `Bearer ${access}`, 'connect-protocol-version': '1', 'content-type': 'application/json' },
      body: '{}', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return undefined;
    const payload = await response.json();
    return payload?.authId === subject && typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim().slice(0, 256) : undefined;
  } catch { return undefined; }
}

export function grantRecord({ access, refresh, email }, now = Date.now()) {
  return { kind: 'grant', payload: {
    version: 1, mode: 'cursor-oauth', access, refresh,
    expires: tokenExpiry(access, now), ...(tokenSubject(access) ? { subject: tokenSubject(access) } : {}), ...(email ? { email } : {}),
  } };
}

export const REAUTH_RECORD = Object.freeze({ kind: 'grant', payload: Object.freeze({ version: 1, mode: 'reauth-required' }) });

export function matchesGrant(record) {
  const payload = record?.kind === 'grant' ? record.payload : undefined;
  return payload?.version === 1 && payload.mode === 'cursor-oauth' && typeof payload.access === 'string' && payload.access.length > 0
    && typeof payload.refresh === 'string' && Number.isFinite(payload.expires);
}

/**
 * Browser PKCE sign-in. The plugin opens Cursor's own login page and polls for the grant;
 * DSH stores the tokens as a credential record (never in configuration).
 */
export async function browserLogin(options, session, dependencies = {}) {
  const fetchImpl = dependencies.fetch ?? fetch;
  session.signal.throwIfAborted();
  const { verifier, challenge } = generatePkce();
  const uuid = randomUUID();
  const url = buildLoginUrl({ challenge, uuid });
  const opened = options.openBrowser ? (dependencies.openBrowser ?? openBrowser)(url) : false;
  session.notify({ message: opened
    ? 'Continue in the Cursor sign-in page that opened in your browser. Use the account whose subscription DSH should use.'
    : 'Open the Cursor sign-in page to continue. Use the account whose subscription DSH should use.', url });
  const tokens = await pollLogin(options, { uuid, verifier, signal: session.signal, fetchImpl, ...(dependencies.wait ? { wait: dependencies.wait } : {}), ...(dependencies.now ? { now: dependencies.now } : {}) });
  if (!tokens.refresh) throw failure('Cursor sign-in returned no refresh token; DSH cannot keep the session alive.', 'AUTH');
  session.signal.throwIfAborted();
  const email = await fetchAccountEmail(options, tokens.access, { fetchImpl, signal: session.signal });
  session.signal.throwIfAborted();
  await session.commit(grantRecord({ ...tokens, email }, dependencies.now?.() ?? Date.now()));
}

const timedOut = signal => signal?.reason?.name === 'TimeoutError';

/** Wait for a shared promise without tying it to one caller's signal; the abort listener is always removed. */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('Cursor request cancelled.', 'ABORTED'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Exchange a refresh token at Cursor's OAuth endpoint (the same request Cursor Desktop sends). */
export async function refreshGrant(options, payload, { fetchImpl = fetch, signal, now = Date.now } = {}) {
  let response;
  try {
    response = await fetchImpl(new URL(PATHS.refresh, options.apiBaseURL), {
      method: 'POST', redirect: 'error', signal,
      headers: { ...(options.attribution ?? {}), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: CURSOR_CLIENT_ID, refresh_token: payload.refresh }),
    });
  } catch (error) {
    if (signal?.aborted) throw timedOut(signal) ? failure('Cursor token refresh timed out.', 'TIMEOUT') : failure('Cursor token refresh cancelled.', 'ABORTED');
    throw failure('Cursor token refresh failed to reach the server.', 'TRANSPORT', { cause: error });
  }
  const data = await response.json().catch(() => undefined);
  if (signal?.aborted) throw timedOut(signal) ? failure('Cursor token refresh timed out.', 'TIMEOUT') : failure('Cursor token refresh cancelled.', 'ABORTED');
  if (data?.shouldLogout === true || response.status === 401 || response.status === 403) {
    throw failure('Cursor ended this sign-in session. Sign in again in Settings → Cursor.', 'INVALID_CREDENTIAL', { reauth: true });
  }
  if (!response.ok) throw failure(`Cursor token refresh failed (HTTP ${response.status}).`, response.status >= 500 ? 'SERVER' : 'AUTH', { status: response.status });
  if (data?.token_type === 'DPoP') throw failure('Cursor issued a device-bound (DPoP) token this integration cannot use. Sign in again.', 'INVALID_CREDENTIAL', { reauth: true });
  if (typeof data?.access_token !== 'string' || !data.access_token) throw failure('Cursor token refresh returned no access token.', 'AUTH');
  const refresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : payload.refresh;
  const next = grantRecord({ access: data.access_token, refresh, email: payload.email }, now());
  // A refresh for another account must never silently replace the signed-in identity.
  if (payload.subject && next.payload.subject && payload.subject !== next.payload.subject) {
    throw failure('Cursor token refresh returned a different account. Sign in again.', 'INVALID_CREDENTIAL', { reauth: true });
  }
  return next;
}

/** Single-flight access-token provider over the DSH credential record. */
export class TokenSource {
  #inflight = new Map();
  constructor(credentials, key, options, dependencies = {}) {
    this.credentials = credentials; this.key = key; this.options = options;
    this.fetch = dependencies.fetch ?? fetch; this.now = dependencies.now ?? Date.now;
  }
  async read() {
    const record = await this.credentials.readRecord(this.key);
    if (!matchesGrant(record)) {
      throw failure('Sign in to Cursor in Settings → Cursor before selecting a Cursor model.', 'MISSING_CREDENTIAL');
    }
    return record.payload;
  }
  async accessToken(signal) {
    signal?.throwIfAborted();
    const payload = await this.read();
    signal?.throwIfAborted();
    if (payload.access !== this.rejected && payload.expires - this.now() > REFRESH_AHEAD_MS) return { access: payload.access, payload };
    let pending = this.#inflight.get(payload.access);
    if (!pending) {
      pending = this.#refresh(payload).finally(() => this.#inflight.delete(payload.access));
      this.#inflight.set(payload.access, pending);
    }
    const refreshed = await raceAbort(pending, signal);
    return { access: refreshed.access, payload: refreshed };
  }
  /** The service rejected an unexpired access token: refresh it before the next request. */
  onReauth(access) { this.rejected = access; }
  async #refresh(current) {
    let next;
    // Bounded: single-flight callers (model listing, the Settings card) would otherwise wait on a hung refresh forever.
    try { next = await refreshGrant(this.options, current, { fetchImpl: this.fetch, now: this.now, signal: AbortSignal.timeout(this.options.requestTimeoutMs) }); }
    catch (error) {
      if (error.reauth) {
        await this.credentials.modifyRecord(this.key, async latest => (latest?.payload?.access === current.access && latest.payload.refresh === current.refresh ? REAUTH_RECORD : latest));
      }
      throw error;
    }
    let stored;
    await this.credentials.modifyRecord(this.key, async latest => {
      // Rotate only the grant this refresh started from; a concurrent re-login wins.
      stored = latest?.payload?.access === current.access && latest.payload.refresh === current.refresh ? next : latest;
      return stored;
    });
    if (!matchesGrant(stored)) throw failure('Cursor sign-in changed during token refresh.', 'MISSING_CREDENTIAL');
    return stored.payload;
  }
}
