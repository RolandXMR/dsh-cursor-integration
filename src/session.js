import { create, decodeJsonValue } from './vendor/protobuf.js';
import * as proto from './vendor/cursor-proto.js';
import { failure } from './options.js';
import { AgentRun } from './wire.js';
import { ALLOWED_TOOLS, TOOL_NAMESPACE } from './request.js';

/** How long Cursor may stay quiet on held calls before they are handed to DSH anyway (OMP relay semantics). */
const HANDOFF_QUIET_MS = 1000;

/** Buffered events above which the transport is paused until the consumer catches up. */
export const QUEUE_HIGH_WATER = 1024;
const QUEUE_LOW_WATER = 256;

export class EventQueue {
  #items = []; #waiter; #closed; #paused = false;
  /**
   * @param maxItems - hard cap; reaching it fails the stream (a peer that ignores flow control).
   * @param flow - optional `pause()`/`resume()` transport hooks driven by the high/low water marks.
   */
  constructor(maxItems = 65_536, flow = undefined) { this.maxItems = maxItems; this.flow = flow; }
  push(event) {
    if (this.#closed) return;
    if (this.#items.length >= this.maxItems) { this.close(failure('Cursor event buffer exceeded its limit.', 'INVALID_RESPONSE')); return; }
    this.#items.push(event); this.#waiter?.(); this.#waiter = undefined;
    if (!this.#paused && this.flow && this.#items.length >= QUEUE_HIGH_WATER) { this.#paused = true; this.flow.pause(); }
  }
  get size() { return this.#items.length; }
  #take() {
    const item = this.#items.shift();
    if (this.#paused && this.#items.length <= QUEUE_LOW_WATER) { this.#paused = false; this.flow.resume(); }
    return item;
  }
  async next(signal) {
    signal?.throwIfAborted();
    if (!this.#items.length && !this.#closed) {
      await new Promise((resolve, reject) => {
        const abort = () => { this.#waiter = undefined; reject(failure('Cursor request cancelled.', 'ABORTED')); };
        this.#waiter = () => { signal?.removeEventListener('abort', abort); resolve(); };
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (this.#items.length) return this.#take();
    throw this.#closed;
  }
  close(error = failure('Cursor event stream closed.', 'STREAM_CLOSED')) { this.#closed ??= error; this.#waiter?.(); this.#waiter = undefined; }
}

/** True when a JSON Schema property may hold an object or array (so a JSON-looking string may be structured data). */
function acceptsStructured(property) {
  if (!property || typeof property !== 'object') return true;
  const types = Array.isArray(property.type) ? property.type : property.type === undefined ? [] : [property.type];
  if (types.length) return types.some(type => type === 'object' || type === 'array');
  for (const key of ['anyOf', 'oneOf']) if (Array.isArray(property[key])) return property[key].some(acceptsStructured);
  return true;
}

/**
 * Decode MCP argument values. Cursor may send structured values JSON-encoded as strings; those are parsed back
 * only where the tool's schema allows an object or array, so string content that merely looks like JSON
 * (a `.json` file body, for example) stays a string.
 */
function decodeArgs(raw = {}, schema = undefined) {
  const out = {};
  const properties = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  for (const [key, bytes] of Object.entries(raw)) {
    try {
      const value = decodeJsonValue(bytes);
      if (typeof value === 'string' && /^[[{]/u.test(value.trimStart()) && acceptsStructured(properties[key])) {
        try { out[key] = JSON.parse(value); continue; } catch { /* keep string */ }
      }
      out[key] = value;
    } catch { out[key] = Buffer.from(bytes).toString('utf8'); }
  }
  return out;
}

const NOT_AVAILABLE = 'This tool is not available in DeepSeek Harness. Use the tools in the "dsh" dynamic namespace instead.';

/**
 * One Cursor Agent run serving a DSH session. Translates server frames into a
 * provider-neutral event queue and holds MCP exec frames open until DSH returns
 * the logged tool results (the external-executor relay).
 *
 * Relay bookkeeping follows OMP: a step's calls are handed to DSH once Cursor has
 * listed them (`toolRequestsListed`) and every listed call is either held, served
 * in band, or already answered — or after a quiet period. While handed-off calls
 * wait for DSH, further non-kv frames are queued in a backlog and replayed after
 * `resume()`, so a late call can never overwrite the calls DSH is executing.
 */
export class CursorRun {
  constructor(options, { access, built, model, effort, connect }) {
    this.options = options; this.model = model; this.effort = effort;
    this.blobs = built.blobs; this.rules = built.rules; this.tools = built.tools;
    this.schemas = built.schemas ?? new Map();
    this.queue = new EventQueue(undefined, { pause: () => this.run?.pause(), resume: () => this.run?.resume() });
    this.held = new Map(); this.listed = undefined; this.served = 0; this.answered = 0;
    this.steps = new Set(); this.context = undefined;
    this.handedOff = []; this.backlog = undefined;
    this.closed = false; this.onClosed = undefined;
    this.run = new AgentRun(options, access, {
      allowedTools: ALLOWED_TOOLS, connect,
      onMessage: message => this.#onMessage(message),
      onEnd: error => this.#onEnd(error),
    });
    this.run.write({ case: 'runRequest', value: built.runRequest });
    this.run.startHeartbeat();
    this.#touch();
  }

  #touch() {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => this.close(failure('Cursor stream went silent and was cancelled without retry.', 'TIMEOUT')), this.parked ? this.options.parkedTimeoutMs : this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  park() { this.parked = true; this.#touch(); }

  #send(message) { this.run.write(message); }

  #execReply(execMsg, messageCase, value) {
    this.#send({ case: 'execClientMessage', value: create(proto.ExecClientMessageSchema, { id: execMsg.id, execId: execMsg.execId, message: { case: messageCase, value } }) });
  }

  #execThrow(execMsg, error, errorCode) {
    const control = message => this.#send({ case: 'execClientControlMessage', value: create(proto.ExecClientControlMessageSchema, { message }) });
    control({ case: 'throw', value: create(proto.ExecClientThrowSchema, { id: execMsg.id, error, errorCode }) });
    control({ case: 'streamClose', value: create(proto.ExecClientStreamCloseSchema, { id: execMsg.id }) });
  }

  #onMessage(message) {
    if (this.closed) return;
    const kind = message.message.case;
    const value = message.message.value;
    const heartbeat = kind === 'interactionUpdate' && value.message.case === 'heartbeat';
    // Server heartbeats keep an active run alive, but never extend a parked run past parkedTimeoutMs.
    if (!this.parked) this.#touch();
    if (heartbeat) return;
    // Blob traffic is answered at once; everything else waits while DSH executes handed-off calls.
    if (this.backlog && kind !== 'kvServerMessage') {
      if (this.backlog.length >= QUEUE_HIGH_WATER) { this.close(failure('Cursor parked event backlog exceeded its limit.', 'INVALID_RESPONSE')); return; }
      this.backlog.push(message); return;
    }
    this.#dispatch(message);
  }

  #dispatch(message) {
    if (this.closed) return;
    const value = message.message.value;
    switch (message.message.case) {
      case 'interactionUpdate': this.#onInteraction(value); break;
      case 'kvServerMessage': this.#onKv(value); break;
      case 'execServerMessage': this.#onExec(value); break;
      case 'conversationCheckpointUpdate': this.#onCheckpoint(value); break;
      case 'execServerControlMessage':
        if (value.message.case === 'abort') {
          for (const [id, held] of this.held) if (held.execMsg.id === value.message.value.id) this.held.delete(id);
          this.#maybeHandOff();
        }
        break;
      case 'interactionQuery': this.#onQuery(value); break;
      default: break; // Every other frame is informative only; nothing else is trusted as state.
    }
  }

  // Checkpoints keep a token sample only; history is never reused from them (DSH's log is the
  // source of truth), and the pill reads this through `cursorResponseMetrics`.
  #onCheckpoint(state) {
    const used = state?.tokenDetails?.usedTokens;
    const size = state?.tokenDetails?.maxTokens;
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return;
    if (this.context?.used === used && this.context.size === size) return;
    this.context = { used, size };
  }

  #onInteraction(update) {
    const value = update.message.value;
    if (!['heartbeat', 'tokenDelta', 'stepCompleted', 'turnEnded'].includes(update.message.case)) this.stepCompletedLatest = false;
    switch (update.message.case) {
      case 'textDelta': if (value.text) this.queue.push({ type: 'text', text: value.text }); break;
      case 'thinkingDelta': if (value.text) this.queue.push({ type: 'reasoning', text: value.text }); break;
      case 'thinkingCompleted': this.queue.push({ type: 'reasoning-end' }); break;
      case 'toolRequestsListed': this.listed = value.callCount; this.#maybeHandOff(); break;
      case 'toolCallStarted':
        if (value.toolCall?.tool?.case !== 'mcpToolCall') { this.served++; this.#maybeHandOff(); }
        break;
      case 'stepStarted':
        this.steps.add(value.stepId);
        break;
      case 'stepCompleted':
        this.stepCompletedLatest = true;
        this.steps.add(value.stepId);
        break;
      case 'turnEnded': {
        this.turnEnded = true;
        const n = field => {
          const count = value[field];
          if (typeof count !== 'bigint' || count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) return;
          return Number(count);
        };
        const input = n('inputTokens'); const output = n('outputTokens');
        const cacheRead = n('cacheReadTokens'); const cacheWrite = n('cacheWriteTokens'); const reasoning = n('reasoningTokens');
        if (input !== undefined && output !== undefined && Number.isSafeInteger(input + output)
            && (value.cacheReadTokens == null || cacheRead !== undefined)
            && (value.cacheWriteTokens == null || cacheWrite !== undefined)
            && (cacheRead ?? 0) + (cacheWrite ?? 0) <= input) {
          // Cursor's input counter includes cache hits and writes; DSH's `inputTokens` excludes them (OMP `applyTurnEndedUsage`).
          this.queue.push({ type: 'usage', usage: {
            inputTokens: input - (cacheRead ?? 0) - (cacheWrite ?? 0), outputTokens: output,
            ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
            ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
            ...(reasoning !== undefined && reasoning <= output ? { reasoningTokens: reasoning } : {}),
          } });
        }
        break;
      }
      default:
        // Cursor is still streaming the step: it is not waiting on the held calls yet.
        if (this.quietTimer) this.#maybeHandOff();
    }
  }

  #onKv(kv) {
    let message;
    if (kv.message.case === 'getBlobArgs') {
      const data = this.blobs.get(Buffer.from(kv.message.value.blobId).toString('hex'));
      message = { case: 'getBlobResult', value: create(proto.GetBlobResultSchema, data ? { blobData: data } : {}) };
    } else if (kv.message.case === 'setBlobArgs') {
      const { blobId, blobData } = kv.message.value;
      if (this.blobs.size < 50_000) this.blobs.set(Buffer.from(blobId).toString('hex'), blobData);
      message = { case: 'setBlobResult', value: create(proto.SetBlobResultSchema, {}) };
    } else return;
    this.#send({ case: 'kvClientMessage', value: create(proto.KvClientMessageSchema, { id: kv.id, message }) });
  }

  #onExec(execMsg) {
    const message = execMsg.message;
    if (message.case === 'requestContextArgs') {
      const requestContext = create(proto.RequestContextSchema, { rules: this.rules, tools: this.tools });
      this.#execReply(execMsg, 'requestContextResult', create(proto.RequestContextResultSchema, {
        result: { case: 'success', value: create(proto.RequestContextSuccessSchema, { requestContext }) } }));
      return;
    }
    if (message.case === 'mcpArgs') {
      const args = message.value;
      const name = args.toolName || args.name;
      if (args.smartModeApprovalOnly) {
        // Approval is decided by DSH when the call is executed; never pre-approve here.
        this.#execReply(execMsg, 'mcpResult', create(proto.McpResultSchema, { result: { case: 'rejected', value: create(proto.McpRejectedSchema, { reason: 'Approval is handled by DeepSeek Harness when the tool runs.' }) } }));
        return;
      }
      if (!this.toolNames().has(name) || (args.providerIdentifier && args.providerIdentifier !== TOOL_NAMESPACE)) {
        this.#execReply(execMsg, 'mcpResult', create(proto.McpResultSchema, { result: { case: 'toolNotFound', value: create(proto.McpToolNotFoundSchema, { name, availableTools: [...this.toolNames()] }) } }));
        // Answered in band: it still counts toward the listed step.
        this.served++; this.#maybeHandOff();
        return;
      }
      const id = args.toolCallId || `${execMsg.id}:${execMsg.execId}`;
      if (!this.held.has(id)) this.held.set(id, { execMsg, call: { id, name, arguments: decodeArgs(args.args, this.schemas.get(name)) } });
      this.#maybeHandOff();
      return;
    }
    // Native Cursor tools are excluded by `x-cursor-agent-allowed-tools`; fail any that still arrive in band.
    this.#execThrow(execMsg, message.case ? NOT_AVAILABLE : 'Unknown exec message variant', message.case ? 'exec_variant_unsupported' : 'unknown_exec_variant');
  }

  #onQuery(query) {
    const reason = 'Not available in DeepSeek Harness; use the dsh tools.';
    const results = {
      webSearchRequestQuery: () => ({ case: 'webSearchRequestResponse', value: create(proto.WebSearchRequestResponseSchema, { result: { case: 'rejected', value: create(proto.WebSearchRequestResponse_RejectedSchema, { reason }) } }) }),
      exaSearchRequestQuery: () => ({ case: 'exaSearchRequestResponse', value: create(proto.ExaSearchRequestResponseSchema, { result: { case: 'rejected', value: create(proto.ExaSearchRequestResponse_RejectedSchema, { reason }) } }) }),
      exaFetchRequestQuery: () => ({ case: 'exaFetchRequestResponse', value: create(proto.ExaFetchRequestResponseSchema, { result: { case: 'rejected', value: create(proto.ExaFetchRequestResponse_RejectedSchema, { reason }) } }) }),
      webFetchRequestQuery: () => ({ case: 'webFetchRequestResponse', value: create(proto.WebFetchRequestResponseSchema, { result: { case: 'rejected', value: create(proto.WebFetchRequestResponse_RejectedSchema, { reason }) } }) }),
      switchModeRequestQuery: () => ({ case: 'switchModeRequestResponse', value: create(proto.SwitchModeRequestResponseSchema, { result: { case: 'rejected', value: create(proto.SwitchModeRequestResponse_RejectedSchema, { reason }) } }) }),
      askQuestionInteractionQuery: () => ({ case: 'askQuestionInteractionResponse', value: create(proto.AskQuestionInteractionResponseSchema, { result: create(proto.AskQuestionResultSchema, { result: { case: 'rejected', value: create(proto.AskQuestionRejectedSchema, { reason: 'Ask the user in your reply instead.' }) } }) }) }),
      createPlanRequestQuery: () => ({ case: 'createPlanRequestResponse', value: create(proto.CreatePlanRequestResponseSchema, { result: create(proto.CreatePlanResultSchema, { result: { case: 'error', value: create(proto.CreatePlanErrorSchema, { error: reason }) } }) }) }),
    };
    const result = results[query.query.case]?.();
    if (result) this.#send({ case: 'interactionResponse', value: create(proto.InteractionResponseSchema, { id: query.id, result }) });
  }

  toolNames() { return new Set(this.tools.map(tool => tool.toolName || tool.name)); }

  /** OMP `handOffWhenListed`: hand off a fully listed step at once, otherwise after a quiet period. */
  #maybeHandOff() {
    clearTimeout(this.quietTimer); this.quietTimer = undefined;
    if (this.backlog) return; // A handoff is already waiting for DSH.
    if (this.listed !== undefined && this.held.size + this.served + this.answered >= this.listed) {
      if (this.held.size) { this.#handOff(); return; }
      // Cursor served the whole step itself: the next step starts a fresh count.
      this.listed = undefined; this.served = 0; this.answered = 0;
    }
    if (this.held.size) {
      this.quietTimer = setTimeout(() => this.#handOff(), HANDOFF_QUIET_MS);
      this.quietTimer.unref?.();
    }
  }

  #handOff() {
    clearTimeout(this.quietTimer); this.quietTimer = undefined;
    if (!this.held.size || this.closed || this.backlog) return;
    this.handedOff = [...this.held.values()];
    this.backlog = [];
    this.queue.push({ type: 'tool-calls', calls: this.handedOff.map(entry => entry.call) });
  }

  /** Answer every handed-off exec frame with DSH's logged tool results, then continue the same run. */
  resume(resultsById, toMcpResult) {
    if (this.closed) throw failure('The parked Cursor run already closed.', 'STREAM_CLOSED');
    const missing = this.handedOff.find(({ call }) => !resultsById.has(call.id));
    if (missing) throw failure(`Missing DSH tool result for ${missing.call.id}.`, 'INVALID_REPLAY_STATE');
    for (const { execMsg, call } of this.handedOff) this.#execReply(execMsg, 'mcpResult', toMcpResult(resultsById.get(call.id)));
    const stepListed = this.listed !== undefined && this.held.size + this.served + this.answered >= this.listed;
    this.answered = stepListed ? 0 : this.answered + this.held.size;
    if (stepListed) { this.listed = undefined; this.served = 0; }
    this.held.clear(); this.handedOff = []; this.parked = false;
    const backlog = this.backlog ?? [];
    this.backlog = undefined;
    this.#touch();
    for (const message of backlog) this.#onMessage(message);
    // Calls replayed from the backlog may already complete the next step.
    if (this.held.size) this.#maybeHandOff();
  }

  #onEnd(error) {
    this.closed = true;
    clearTimeout(this.idleTimer); clearTimeout(this.quietTimer);
    const pending = this.held.size > 0 || this.handedOff.length > 0;
    // A clean transport end is success only after the turn ended (or its final step completed) with no calls left unanswered.
    if (!error && !pending && (this.turnEnded || this.stepCompletedLatest)) {
      error = Object.assign(failure('Cursor stream ended.', 'STREAM_CLOSED'), { clean: true });
    }
    this.closeError = error ?? failure(pending
      ? 'Cursor ended the stream while tool calls were still unanswered; the request was not retried.'
      : 'Cursor closed the stream before the turn ended; the request was not retried.', 'STREAM_CLOSED');
    this.queue.close(this.closeError);
    this.backlog = undefined; this.held.clear(); this.handedOff = [];
    // Release the conversation blobs; a closed run is never resumed.
    this.blobs = new Map();
    this.onClosed?.();
  }

  close(error) { if (!this.closed) this.run.close(error ?? failure('Cursor run closed.', 'ABORTED')); }
}
