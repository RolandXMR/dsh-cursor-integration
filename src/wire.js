import http2 from 'node:http2';
import { randomUUID } from 'node:crypto';
import { create, fromBinary, toBinary } from './vendor/protobuf.js';
import * as proto from './vendor/cursor-proto.js';
import { PATHS, cursorHeaders, failure } from './options.js';

/** Connect envelope flags. */
const END_STREAM_FLAG = 0x02;
const COMPRESSED_FLAG = 0x01;
const HEADER_BYTES = 5;

export function frame(payload, flags = 0) {
  const out = Buffer.alloc(HEADER_BYTES + payload.length);
  out[0] = flags; out.writeUInt32BE(payload.length, 1); out.set(payload, HEADER_BYTES);
  return out;
}

/**
 * Incremental, bounded Connect frame decoder. Chunks are joined only once a whole
 * frame is buffered, so a large frame arriving in many chunks is copied once.
 */
export class FrameDecoder {
  #chunks = []; #buffered = 0;
  constructor(maxPayloadBytes) { this.maxPayloadBytes = maxPayloadBytes; }
  *push(chunk) {
    if (chunk?.length) { this.#chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)); this.#buffered += chunk.length; }
    while (this.#buffered >= HEADER_BYTES) {
      // Only the 5-byte header is needed to size the frame; join a split header, not the payload.
      if (this.#chunks[0].length < HEADER_BYTES) this.#chunks = [Buffer.concat(this.#chunks, this.#buffered)];
      const length = this.#chunks[0].readUInt32BE(1);
      if (length > this.maxPayloadBytes) throw failure(`Cursor sent a ${length}-byte frame above the configured limit.`, 'INVALID_RESPONSE');
      const total = HEADER_BYTES + length;
      if (this.#buffered < total) return;
      const head = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks, this.#buffered);
      const flags = head[0];
      const payload = head.subarray(HEADER_BYTES, total);
      const rest = head.subarray(total);
      this.#chunks = rest.length ? [rest] : []; this.#buffered = rest.length;
      if (flags & COMPRESSED_FLAG) throw failure('Cursor sent a compressed frame that was not negotiated.', 'INVALID_RESPONSE');
      yield { flags, payload };
    }
  }
}

const CURSOR_ERROR_CODES = new Map([
  ['ERROR_NOT_LOGGED_IN', 'MISSING_CREDENTIAL'], ['ERROR_AGENT_REQUIRES_LOGIN', 'MISSING_CREDENTIAL'],
  ['ERROR_AUTH_TOKEN_NOT_FOUND', 'INVALID_CREDENTIAL'], ['ERROR_AUTH_TOKEN_EXPIRED', 'INVALID_CREDENTIAL'],
  ['ERROR_BAD_API_KEY', 'INVALID_CREDENTIAL'], ['ERROR_UNAUTHORIZED', 'AUTH'], ['ERROR_NOT_HIGH_ENOUGH_PERMISSIONS', 'AUTH'],
  ['ERROR_PRO_USER_ONLY', 'AUTH'], ['ERROR_FREE_USER_USAGE_LIMIT', 'QUOTA'], ['ERROR_PRO_USER_USAGE_LIMIT', 'QUOTA'],
  ['ERROR_RESOURCE_EXHAUSTED', 'RATE_LIMIT'], ['ERROR_FREE_USER_RATE_LIMIT_EXCEEDED', 'RATE_LIMIT'],
  ['ERROR_PRO_USER_RATE_LIMIT_EXCEEDED', 'RATE_LIMIT'], ['ERROR_GENERIC_RATE_LIMIT_EXCEEDED', 'RATE_LIMIT'],
  ['ERROR_BAD_MODEL_NAME', 'UNKNOWN_MODEL'], ['ERROR_MAX_TOKENS', 'CONTEXT_WINDOW_EXCEEDED'],
  ['ERROR_OUTDATED_CLIENT', 'CLIENT_UPGRADE_REQUIRED'], ['ERROR_TIMEOUT', 'TIMEOUT'], ['ERROR_BAD_REQUEST', 'INVALID_REQUEST'],
]);
const CONNECT_CODES = new Map([
  ['unauthenticated', 'INVALID_CREDENTIAL'], ['permission_denied', 'AUTH'], ['resource_exhausted', 'RATE_LIMIT'], ['not_found', 'UNKNOWN_MODEL'],
  ['invalid_argument', 'INVALID_REQUEST'], ['deadline_exceeded', 'TIMEOUT'], ['unavailable', 'SERVER'], ['internal', 'SERVER'],
  ['canceled', 'ABORTED'], ['failed_precondition', 'INVALID_REQUEST'],
]);

const GENERIC_MESSAGES = {
  MISSING_CREDENTIAL: 'Cursor says this sign-in is not valid. Sign in again in Settings → Cursor.',
  INVALID_CREDENTIAL: 'Cursor sign-in expired or was revoked. Sign in again in Settings → Cursor.',
  AUTH: 'Cursor denied this request for the signed-in account.',
  QUOTA: 'Cursor usage limit reached for this account.',
  RATE_LIMIT: 'Cursor rate-limited this request.',
  UNKNOWN_MODEL: 'Cursor does not offer this model to the signed-in account.',
  CLIENT_UPGRADE_REQUIRED: 'Cursor requires a newer client build. Update this plugin.',
};

/** Classify a Connect end-of-stream error trailer without echoing raw server JSON to the model. */
export function classifyEndStream(payload) {
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload).toString('utf8')); } catch { return failure('Cursor closed the stream with an unreadable trailer.', 'INVALID_RESPONSE'); }
  const error = parsed?.error;
  if (!error || typeof error !== 'object') return undefined;
  const raw = JSON.stringify(error);
  const named = [...CURSOR_ERROR_CODES.keys()].find(name => raw.includes(name));
  const serverMessage = typeof error.message === 'string' ? error.message.trim() : '';
  // Some Connect trailers omit Cursor's enum. Require explicit context-limit wording so quota stays quota.
  const overflow = /\bcontext[\s_-](?:window|length)[\s_-](?:is[\s_-])?(?:exceeded|overflow)|\b(?:maximum|max) (?:allowed )?context (?:length|window)|\b(?:input|prompt|request) (?:is )?too (?:long|large) for (?:the |this )?(?:model(?:'s)? )?context\b/iu.test(serverMessage);
  const accountQuota = /\baccount usage limit reached\b|\b(?:monthly|account) (?:spend(?:ing)?|quota) limit (?:reached|exceeded)\b/iu.test(serverMessage);
  const code = named ? CURSOR_ERROR_CODES.get(named)
    : overflow ? 'CONTEXT_WINDOW_EXCEEDED' : accountQuota ? 'QUOTA' : CONNECT_CODES.get(error.code) ?? 'SERVER';
  const generic = !serverMessage || /^(?:error|unknown error|internal error)$/iu.test(serverMessage);
  const message = generic ? GENERIC_MESSAGES[code] ?? 'Cursor ended the request with an error.' : `Cursor: ${serverMessage.slice(0, 500)}`;
  return failure(message, code, { connectCode: error.code, cursorError: named, ...(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'].includes(code) ? { reauth: true } : {}) });
}

/** `Retry-After` in milliseconds, so DSH's retry waits exactly as long as Cursor asked. */
function retryAfterMs(headers) {
  const raw = headers?.['retry-after'];
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.round(seconds * 1000), 600_000);
  const at = Date.parse(String(raw));
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), 600_000) : undefined;
}

function classifyHttpStatus(status, headers) {
  if (status === 401) return failure('Cursor rejected the sign-in. Sign in again in Settings → Cursor.', 'INVALID_CREDENTIAL', { status, reauth: true });
  if (status === 403) return failure('Cursor denied access to this request (HTTP 403). Check your subscription.', 'AUTH', { status });
  if (status === 429) {
    const after = retryAfterMs(headers);
    return failure('Cursor rate-limited this request (HTTP 429).', 'RATE_LIMIT', { status, ...(after === undefined ? {} : { providerRetryAfterMs: after }) });
  }
  if (status === 404) return failure('Cursor does not recognise this request (HTTP 404).', 'UNKNOWN_MODEL', { status });
  if (status >= 500) return failure(`Cursor service error (HTTP ${status}).`, 'SERVER', { status });
  return failure(`Cursor request failed (HTTP ${status}).`, `HTTP_${status}`, { status });
}

function encodeClientMessage(message) {
  return frame(toBinary(proto.AgentClientMessageSchema, create(proto.AgentClientMessageSchema, { message })));
}

/**
 * One bidirectional Cursor Agent Run over HTTP/2. Server frames are delivered to
 * `onMessage`; the transport never retries — a POST that may already have been
 * processed must not be silently repeated.
 */
export class AgentRun {
  #session; #request; #decoder; #heartbeat; #settled = false;
  constructor(options, accessToken, { allowedTools, onMessage, onEnd, connect = http2.connect }) {
    this.onMessage = onMessage; this.onEnd = onEnd;
    this.#decoder = new FrameDecoder(options.maxFrameBytes);
    this.#session = connect(options.apiBaseURL);
    this.#session.on('error', error => this.#end(failure('Cursor connection failed.', 'TRANSPORT', { cause: error })));
    this.#request = this.#session.request({
      ':method': 'POST', ':path': PATHS.run,
      ...cursorHeaders(options, accessToken, 'application/connect+proto'),
      'x-request-id': randomUUID(),
      // Limit Cursor's built-in tool set to MCP calls DSH executes (the external-executor boundary).
      'x-cursor-agent-allowed-tools': allowedTools,
      te: 'trailers',
    });
    this.#request.on('response', headers => {
      const status = Number(headers[':status'] ?? 0);
      if (status !== 200) this.#end(classifyHttpStatus(status, headers));
    });
    this.#request.on('data', chunk => {
      if (this.#settled) return;
      try {
        for (const { flags, payload } of this.#decoder.push(chunk)) {
          if (flags & END_STREAM_FLAG) { this.#end(classifyEndStream(payload)); return; }
          let message;
          try { message = fromBinary(proto.AgentServerMessageSchema, payload); }
          catch (error) { throw failure('Cursor sent an undecodable protocol frame.', 'INVALID_RESPONSE', { cause: error }); }
          this.onMessage(message);
        }
      } catch (error) { this.#end(error.code ? error : failure('Cursor frame handling failed.', 'INVALID_RESPONSE', { cause: error })); }
    });
    this.#request.on('trailers', trailers => {
      const status = trailers['grpc-status'];
      if (!status || status === '0') return;
      if (status === '16') this.#end(failure(GENERIC_MESSAGES.INVALID_CREDENTIAL, 'INVALID_CREDENTIAL', { reauth: true }));
      else this.#end(failure(`Cursor ended the request (gRPC ${status}).`, status === '8' ? 'RATE_LIMIT' : status === '7' ? 'AUTH' : 'SERVER'));
    });
    this.#request.on('end', () => this.#end());
    this.#request.on('error', error => this.#end(failure('Cursor stream failed.', 'TRANSPORT', { cause: error })));
    this.#request.on('close', () => this.#end());
  }
  /** Flow control: stop reading server frames while the consumer is behind. */
  pause() { if (!this.#settled) this.#request.pause?.(); }
  resume() { if (!this.#settled) this.#request.resume?.(); }
  write(message) {
    if (this.#settled) return false;
    return this.#request.write(encodeClientMessage(message));
  }
  startHeartbeat(intervalMs = 5000) {
    this.#heartbeat ??= setInterval(() => {
      if (!this.#request.writableNeedDrain) this.write({ case: 'clientHeartbeat', value: create(proto.ClientHeartbeatSchema, {}) });
    }, intervalMs);
    this.#heartbeat.unref?.();
  }
  #end(error) {
    if (this.#settled) return;
    this.#settled = true;
    clearInterval(this.#heartbeat);
    try { this.#request.close(); } catch { /* already closed */ }
    try { this.#session.close(); } catch { /* already closed */ }
    this.onEnd?.(error);
  }
  close(error) { this.#end(error ?? failure('Cursor run closed.', 'STREAM_CLOSED')); }
}

/**
 * Unary Connect RPC. Resolves the decoded message, `null` on transient failure,
 * or `UNIMPLEMENTED` for HTTP 404; throws for authentication failures.
 */
export const UNIMPLEMENTED = Symbol('unimplemented');
export async function unary(options, accessToken, path, requestSchema, request, responseSchema, { fetchImpl = fetch, timeoutMs = options.requestTimeoutMs, signal } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(new URL(path, options.apiBaseURL), {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { ...cursorHeaders(options, accessToken), accept: 'application/proto', 'x-request-id': randomUUID() },
      body: toBinary(requestSchema, create(requestSchema, request)),
    });
  } catch (error) {
    if (signal?.aborted) throw failure('Cursor request cancelled.', 'ABORTED');
    return null;
  }
  if (response.status === 401 || response.status === 403) throw classifyHttpStatus(response.status);
  if (response.status === 404) return UNIMPLEMENTED;
  if (!response.ok) return null;
  try { return fromBinary(responseSchema, new Uint8Array(await response.arrayBuffer())); } catch { return null; }
}
