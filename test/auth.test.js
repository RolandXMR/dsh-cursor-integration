import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenSource, browserLogin, buildLoginUrl, generatePkce, isCursorLoginUrl, matchesGrant, pollLogin, refreshGrant } from '../src/auth.js';
import { CURSOR_CLIENT_ID } from '../src/options.js';
import { jwt, options } from './helpers.js';
import { createHash } from 'node:crypto';

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const memoryStore = initial => {
  let record = initial;
  return {
    get record() { return record; },
    readRecord: async () => record,
    modifyRecord: async (_key, mutate) => { const next = await mutate(record); if (next !== undefined) record = next; return record; },
  };
};

test('PKCE challenge is the S256 of the verifier and the login URL targets Cursor', () => {
  const { verifier, challenge } = generatePkce();
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  const url = buildLoginUrl({ challenge, uuid: 'u' });
  assert.ok(isCursorLoginUrl(url));
  assert.equal(new URL(url).searchParams.get('mode'), 'login');
  assert.ok(!isCursorLoginUrl('https://evil.example/loginDeepControl'));
});

test('poll treats 404 as pending and returns tokens', async () => {
  const responses = [json(404), json(404), json(200, { accessToken: 'a', refreshToken: 'r' })];
  const seen = [];
  const tokens = await pollLogin(options, { uuid: 'u1', verifier: 'v1', wait: async () => {}, fetchImpl: async url => { seen.push(String(url)); return responses.shift(); } });
  assert.deepEqual(tokens, { access: 'a', refresh: 'r' });
  assert.match(seen[0], /^https:\/\/api2\.cursor\.sh\/auth\/poll\?uuid=u1&verifier=v1$/u);
});

test('poll times out at the configured deadline', async () => {
  let now = 0;
  await assert.rejects(pollLogin({ ...options, loginTimeoutMs: 5 }, { uuid: 'u', verifier: 'v', now: () => now, wait: async () => { now += 10; }, fetchImpl: async () => json(404) }), { code: 'TIMEOUT' });
});

test('browser login commits a grant record with subject and email, never in config', async () => {
  const access = jwt({ sub: 'auth0|u1', exp: 4_000_000_000 });
  let committed; const notices = [];
  const fetchImpl = async url => (String(url).includes('/auth/poll') ? json(200, { accessToken: access, refreshToken: 'r1' }) : json(200, { authId: 'auth0|u1', email: 'me@example.com' }));
  await browserLogin(options, { signal: new AbortController().signal, notify: notice => notices.push(notice), commit: async record => { committed = record; } },
    { fetch: fetchImpl, openBrowser: () => true, wait: async () => {} });
  assert.ok(isCursorLoginUrl(notices[0].url));
  assert.ok(matchesGrant(committed));
  assert.deepEqual(committed.payload, { version: 1, mode: 'cursor-oauth', access, refresh: 'r1', expires: 4_000_000_000_000, subject: 'auth0|u1', email: 'me@example.com' });
});

test('cancelling during the account lookup keeps the previous grant', async () => {
  const store = memoryStore({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'old', refresh: 'old', expires: 1 } });
  const controller = new AbortController();
  const access = jwt({ sub: 'u2' });
  const fetch = async url => {
    if (url.pathname === '/auth/poll') return json(200, { accessToken: access, refreshToken: 'r2' });
    controller.abort();
    return json(200, { authId: 'u2', email: 'new@example.com' });
  };
  await assert.rejects(browserLogin(options, {
    signal: controller.signal,
    notify() {},
    commit: record => store.modifyRecord('k', () => record),
  }, { fetch, openBrowser: () => false, wait: async () => {} }), { name: 'AbortError' });
  assert.equal(store.record.payload.access, 'old');
});

test('a replacement account can refresh without waiting for the prior account', async () => {
  const grant = (access, refresh) => ({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access, refresh, expires: 0 } });
  const store = memoryStore(grant('old', 'r1'));
  const oldStarted = Promise.withResolvers();
  const oldResponse = Promise.withResolvers();
  const newerAccess = jwt({ sub: 'u2', exp: 4_000_000_000 });
  const seen = [];
  const source = new TokenSource(store, 'k', options, { fetch: async (_url, init) => {
    const refresh = JSON.parse(init.body).refresh_token;
    seen.push(refresh);
    if (refresh === 'r1') { oldStarted.resolve(); return oldResponse.promise; }
    return json(200, { access_token: newerAccess, refresh_token: 'r3' });
  } });
  const old = source.accessToken();
  await oldStarted.promise;
  await store.modifyRecord('k', () => grant('newer', 'r2'));
  try {
    assert.equal((await source.accessToken()).access, newerAccess);
    assert.deepEqual(seen, ['r1', 'r2']);
  } finally {
    oldResponse.resolve(json(200, { access_token: 'stale-result' }));
    await old;
  }
  assert.equal(store.record.payload.access, newerAccess);
});

test('poll treats 5xx and 429 as transient, and a client error as fatal', async () => {
  const responses = [json(503), json(429), json(200, { accessToken: 'a', refreshToken: 'r' })];
  assert.deepEqual(await pollLogin(options, { uuid: 'u', verifier: 'v', wait: async () => {}, fetchImpl: async () => responses.shift() }), { access: 'a', refresh: 'r' });
  await assert.rejects(pollLogin(options, { uuid: 'u', verifier: 'v', wait: async () => {}, fetchImpl: async () => json(500) }), { code: 'TRANSPORT' });
  await assert.rejects(pollLogin(options, { uuid: 'u', verifier: 'v', wait: async () => {}, fetchImpl: async () => json(400) }), { code: 'AUTH' });
  let pollSignal;
  await pollLogin(options, { uuid: 'u', verifier: 'v', wait: async () => {}, fetchImpl: async (_url, init) => { pollSignal = init.signal; return json(200, { accessToken: 'a' }); } });
  assert.ok(pollSignal instanceof AbortSignal, 'each poll carries its own timeout');
});

test('a hung token refresh times out instead of blocking every caller', async () => {
  const store = memoryStore({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'old', refresh: 'r1', expires: 0 } });
  const hung = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  const source = new TokenSource(store, 'k', { ...options, requestTimeoutMs: 30 }, { fetch: hung });
  await assert.rejects(source.accessToken(), { code: 'TIMEOUT' });
  assert.equal(store.record.payload.mode, 'cursor-oauth', 'a timeout is not a sign-out');
});

test('waiting on a shared refresh removes its abort listener', async () => {
  const store = memoryStore({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'old', refresh: 'r1', expires: 0, subject: 'u1' } });
  const access = jwt({ sub: 'u1', exp: 4_000_000_000 });
  const source = new TokenSource(store, 'k', options, { fetch: async () => json(200, { access_token: access }) });
  const controller = new AbortController();
  let listeners = 0;
  const add = controller.signal.addEventListener.bind(controller.signal); const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => { listeners++; add(...args); };
  controller.signal.removeEventListener = (...args) => { listeners--; remove(...args); };
  await source.accessToken(controller.signal);
  assert.equal(listeners, 0);
});

test('refresh uses the Cursor OAuth token endpoint and keeps the refresh token unless rotated', async () => {
  let request;
  const access = jwt({ sub: 'u1', exp: 4_000_000_000 });
  const next = await refreshGrant(options, { refresh: 'r1', subject: 'u1', email: 'e' }, { fetchImpl: async (url, init) => { request = { url: String(url), body: JSON.parse(init.body) }; return json(200, { access_token: access }); } });
  assert.equal(request.url, 'https://api2.cursor.sh/oauth/token');
  assert.deepEqual(request.body, { grant_type: 'refresh_token', client_id: CURSOR_CLIENT_ID, refresh_token: 'r1' });
  assert.equal(next.payload.refresh, 'r1');
  assert.equal(next.payload.email, 'e');
  await assert.rejects(refreshGrant(options, { refresh: 'r1' }, { fetchImpl: async () => json(200, { shouldLogout: true }) }), { code: 'INVALID_CREDENTIAL' });
  await assert.rejects(refreshGrant(options, { refresh: 'r1', subject: 'u1' }, { fetchImpl: async () => json(200, { access_token: jwt({ sub: 'u2' }) }) }), { code: 'INVALID_CREDENTIAL' });
});

test('token source refreshes once for concurrent callers and stores the rotated grant', async () => {
  const store = memoryStore({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'old', refresh: 'r1', expires: 0, subject: 'u1' } });
  let calls = 0; const access = jwt({ sub: 'u1', exp: 4_000_000_000 });
  const source = new TokenSource(store, 'k', options, { fetch: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return json(200, { access_token: access, refresh_token: 'r2' }); } });
  const [a, b] = await Promise.all([source.accessToken(), source.accessToken()]);
  assert.equal(calls, 1);
  assert.equal(a.access, access); assert.equal(b.access, access);
  assert.equal(store.record.payload.refresh, 'r2');
  assert.equal((await source.accessToken()).access, access);
  assert.equal(calls, 1, 'a fresh token is reused');
});

test('a revoked session marks the grant for re-authorization', async () => {
  const store = memoryStore({ kind: 'grant', payload: { version: 1, mode: 'cursor-oauth', access: 'old', refresh: 'r1', expires: 0 } });
  const source = new TokenSource(store, 'k', options, { fetch: async () => json(401, {}) });
  await assert.rejects(source.accessToken(), { code: 'INVALID_CREDENTIAL' });
  assert.equal(store.record.payload.mode, 'reauth-required');
  await assert.rejects(source.accessToken(), { code: 'MISSING_CREDENTIAL' });
});
