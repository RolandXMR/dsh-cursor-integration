import { randomUUID } from 'node:crypto';
import { PROVIDER, failure } from './options.js';
import { discoverModels, effortName, resolveRoute } from './models.js';
import { buildRunRequest, compactionRequest, mcpResultFromToolMessage, validateContent } from './request.js';
import { CursorRun } from './session.js';

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

const SAFE_MESSAGES = {
  MISSING_CREDENTIAL: 'Sign in to Cursor in Settings → Cursor before using a Cursor model.',
  INVALID_CREDENTIAL: 'Cursor sign-in expired or was revoked. Sign in again in Settings → Cursor.',
  ABORTED: 'Cursor request cancelled.',
  STREAM_CLOSED: 'Cursor closed the stream before the turn completed; the request was not retried.',
  TRANSPORT: 'Cursor connection failed; the request was not automatically retried.',
};

function finishFor(error, signal) {
  const aborted = signal?.aborted || error?.code === 'ABORTED';
  const code = aborted ? 'ABORTED' : error?.code ?? 'TRANSPORT';
  const message = (aborted ? SAFE_MESSAGES.ABORTED : error?.message) || SAFE_MESSAGES[code] || 'Cursor request failed.';
  return { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: { code, message, ...(error?.status ? { status: error.status } : {}) } } };
}

/** Injectable base class and dependencies keep the adapter testable without loading DSH. */
export function createAdapterClass(Base) {
  return class CursorAdapter extends Base {
    constructor(options, tokens, dependencies = {}) {
      super();
      this.options = options; this.tokens = tokens;
      this.discover = dependencies.discover ?? ((access, signal) => discoverModels(options, access, { signal }));
      this.createRun = dependencies.createRun ?? ((settings) => new CursorRun(options, settings));
      this.now = dependencies.now ?? Date.now;
      // Explicit opt-in: bounded title/compaction calls go through DSH's own LLM service.
      this.boundedAuxiliaryStream = dependencies.boundedAuxiliaryStream;
      // Only Cursor rate limits (rejected before any work) are retried; other failures may already have used quota.
      this.retryPolicy = dependencies.retryPolicy;
      this.catalog = []; this.catalogAt = 0; this.catalogSubject = undefined; this.epoch = 0;
      this.parked = new Map(); this.active = new Set(); this.busy = new Set(); this.disposed = false;
    }
    providerInfo(provider) { return { id: provider, name: 'Cursor' }; }
    providerRetryPolicy() { return this.retryPolicy; }

    invalidate() {
      this.epoch++; this.catalog = []; this.catalogAt = 0; this.catalogSubject = undefined;
      const error = failure('Cursor authorization changed.', 'ABORTED');
      for (const run of this.active) run.close(error);
      for (const run of this.parked.values()) run.close(error);
      this.parked.clear();
    }
    dispose() { this.disposed = true; this.invalidate(); }

    async refreshCatalog({ force = false, signal } = {}) {
      if (this.disposed) throw failure('Cursor adapter has been disposed.', 'REGISTRATION_DISPOSED');
      const epoch = this.epoch;
      let { access, payload } = await this.tokens.accessToken(signal);
      const fresh = this.catalog.length && this.catalogSubject === payload.subject && this.now() - this.catalogAt < this.options.modelCacheMs;
      if (fresh && !force) return this.catalog;
      let models;
      try { models = await this.discover(access, signal); }
      catch (error) {
        if (!error?.reauth || !this.tokens.onReauth) throw error;
        // Cursor rejected an unexpired token: refresh it once and repeat the read-only discovery.
        this.tokens.onReauth(access);
        ({ access, payload } = await this.tokens.accessToken(signal));
        models = await this.discover(access, signal);
      }
      if (epoch !== this.epoch) throw failure('Cursor authorization changed during model discovery.', 'MISSING_CREDENTIAL');
      if (models === null) {
        // Transient discovery failure: keep the same account's last complete catalog.
        if (this.catalog.length && this.catalogSubject === payload.subject) return this.catalog;
        throw failure('Cursor model discovery failed. Check the network and refresh models.', 'DISCOVERY_FAILED');
      }
      this.catalog = models; this.catalogAt = this.now(); this.catalogSubject = payload.subject;
      return models;
    }

    async listModels(provider) {
      try { return (await this.refreshCatalog()).map(model => this.#info(provider, model)); }
      catch (error) { if (['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'].includes(error.code)) return []; throw error; }
    }

    #info(provider, model) {
      return { provider, id: model.id, name: model.name, ...(model.description ? { description: model.description } : {}), inputModalities: ['text'],
        ...(model.isDefault ? { badge: { text: { en: 'Default', zh: '默认' }, tone: 'info' } } : {}) };
    }

    async resolveModel(provider, id, signal) {
      let model = this.catalog.find(candidate => candidate.id === id);
      if (!model) { try { model = (await this.refreshCatalog({ signal })).find(candidate => candidate.id === id); } catch { /* resolve without metadata */ } }
      if (!model) return { provider, id, name: id };
      return {
        ...this.#info(provider, model),
        ...(model.contextWindow ? { context: { contextWindow: model.contextWindow } } : {}),
        ...(model.efforts.length ? { reasoning: { efforts: model.efforts.map(effort => ({ id: effort, name: effortName(effort) })), ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) } } : {}),
      };
    }

    async #model(id, signal) {
      let model = this.catalog.find(candidate => candidate.id === id);
      if (!model) model = (await this.refreshCatalog({ force: true, signal })).find(candidate => candidate.id === id);
      if (!model) throw failure(`Cursor model "${id}" is not available to this account. Refresh models in Settings → Cursor.`, 'UNKNOWN_MODEL');
      return model;
    }

    /** Validate that a request only appends DSH's logged results for the calls a parked run handed off. */
    #resumable(run, options) {
      if (options.model !== run.model || (options.reasoningEffort ?? '') !== (run.effort ?? '')) return undefined;
      if (canonical(options.tools ?? []) !== run.toolsKey || canonical(options.system ?? null) !== run.systemKey) return undefined;
      const prefix = options.messages.slice(0, run.prefixLength);
      if (canonical(prefix) !== run.prefixKey) return undefined;
      const [assistant, ...rest] = options.messages.slice(run.prefixLength);
      const calls = (assistant?.content ?? []).filter(block => block.type === 'tool-call');
      if (assistant?.role !== 'assistant' || canonical(calls.map(call => call.id).sort()) !== canonical(run.handedOffIds.toSorted())) return undefined;
      if (rest.length !== calls.length || rest.some(message => message.role !== 'tool')) return undefined;
      const results = new Map(rest.map(message => [message.toolCallId, message]));
      return run.handedOffIds.every(id => results.has(id)) ? results : undefined;
    }

    async *stream(options) {
      const signal = options.signal;
      const auxiliary = ['session-title', 'compaction'].includes(options.purpose);
      const compaction = options.purpose === 'compaction';
      if (auxiliary && options.maxTokens !== undefined && this.boundedAuxiliaryStream) {
        yield* this.boundedAuxiliaryStream(options); return;
      }
      if (compaction && options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) {
        yield finishFor(failure('DSH compaction requested an invalid output-token cap.', 'UNSUPPORTED_OPTION'), signal);
        return;
      }
      for (const control of ['temperature', 'maxTokens', 'stop']) if (options[control] !== undefined) {
        // Native compaction accepts maxTokens as guidance plus a post-run usage check; it is never a wire control.
        if (control === 'maxTokens' && compaction) continue;
        yield finishFor(failure(control === 'maxTokens' && auxiliary
          ? 'Cursor has no verified native output-token cap for titles. Configure auxiliaryProvider/auxiliaryModel, or choose a DSH title provider that supports maxTokens.'
          : `The Cursor bridge does not support the DSH ${control} control.`, 'UNSUPPORTED_OPTION'), signal);
        return;
      }
      const key = options.purpose ? undefined : options.sessionId;
      if (key && this.busy.has(key)) { yield finishFor(failure('Another Cursor request is already running for this session.', 'INVALID_REQUEST')); return; }
      if (key) this.busy.add(key);
      const epoch = this.epoch;
      let run; let parkedAgain = false; let index = 0; let open; let sawOutput = false;
      const close = () => { if (!open) return undefined; const block = open; open = undefined; return { type: 'block-end', index: block.index, block: block.kind === 'text' ? { type: 'text', text: block.text } : { type: 'reasoning', text: block.text } }; };
      const abort = () => run?.close(failure('Cursor request cancelled.', 'ABORTED'));
      try {
        if (this.disposed) throw failure('Cursor adapter has been disposed.', 'REGISTRATION_DISPOSED');
        validateContent(options.messages);
        const parked = key ? this.parked.get(key) : undefined;
        if (parked) {
          this.parked.delete(key); parked.onClosed = undefined;
          if (signal?.aborted) { parked.close(failure('Cursor request cancelled.', 'ABORTED')); throw failure('Cursor request cancelled.', 'ABORTED'); }
          const results = this.#resumable(parked, options);
          if (results && !parked.closed) {
            run = parked;
            run.resume(results, mcpResultFromToolMessage);
          } else parked.close(failure('Parked Cursor run superseded by a rebuilt request.', 'ABORTED'));
        }
        if (!run) {
          const model = await this.#model(options.model, signal);
          const route = resolveRoute(model, options.reasoningEffort);
          const { access } = await this.tokens.accessToken(signal);
          signal?.throwIfAborted();
          if (epoch !== this.epoch || this.disposed) throw failure('Cursor authorization changed before dispatch.', 'REGISTRATION_DISPOSED');
          const dispatch = compaction ? compactionRequest(options) : options;
          const built = buildRunRequest(dispatch, route, { conversationId: randomUUID() });
          run = this.createRun({ access, built, model: options.model, effort: options.reasoningEffort });
          run.onReauth = () => this.tokens.onReauth?.(access);
        }
        this.active.add(run);
        if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
        let usage;
        for (;;) {
          let event;
          try { event = await run.queue.next(); }
          catch (error) {
            const end = close(); if (end) yield end;
            if (error?.clean) {
              if (!sawOutput) throw failure('Cursor completed without visible output.', 'EMPTY_RESPONSE');
              if (compaction && options.maxTokens !== undefined) {
                // Cursor's outputTokens includes reasoning tokens (verified against captured turnEnded frames),
                // so it is comparable to DSH's output cap. Fail closed: never land an unverified/truncated summary.
                const used = usage?.outputTokens;
                if (!Number.isSafeInteger(used) || used < 0) {
                  throw failure('Cursor did not report output tokens, so the compaction output cap could not be verified; the summary was discarded.', 'UNSUPPORTED_OPTION');
                }
                if (used > options.maxTokens) {
                  throw failure(`Cursor compaction produced ${used} output tokens, over the requested cap of ${options.maxTokens}; the summary was discarded, not truncated.`, 'UNSUPPORTED_OPTION');
                }
              }
              if (usage) yield { type: 'usage', usage };
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            throw error;
          }
          if (epoch !== this.epoch) throw failure('Cursor authorization changed.', 'ABORTED');
          if (event.type === 'text' || event.type === 'reasoning') {
            sawOutput = true;
            if (open?.kind !== event.type) { const end = close(); if (end) yield end; open = { kind: event.type, index: index++, text: '' }; yield { type: 'block-start', index: open.index, blockType: event.type }; }
            open.text += event.text;
            yield { type: event.type === 'text' ? 'text-delta' : 'reasoning-delta', index: open.index, text: event.text };
          } else if (event.type === 'reasoning-end') {
            if (open?.kind === 'reasoning') { const end = close(); if (end) yield end; }
          } else if (event.type === 'usage') {
            usage = Object.fromEntries(Object.entries(event.usage).filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
          } else if (event.type === 'tool-calls') {
            const end = close(); if (end) yield end;
            for (const call of event.calls) {
              const argumentsJson = JSON.stringify(call.arguments ?? {});
              const at = index++;
              yield { type: 'block-start', index: at, blockType: 'tool-call' };
              yield { type: 'tool-call-delta', index: at, id: call.id, name: call.name, argumentsDelta: argumentsJson };
              yield { type: 'block-end', index: at, block: { type: 'tool-call', id: call.id, name: call.name, arguments: argumentsJson } };
            }
            if (key && !run.closed) {
              // Park the open run; the next DSH request for this session answers its held MCP frames.
              run.prefixLength = options.messages.length; run.prefixKey = canonical(options.messages);
              run.toolsKey = canonical(options.tools ?? []); run.systemKey = canonical(options.system ?? null);
              run.handedOffIds = event.calls.map(call => call.id);
              for (const [otherKey, other] of this.parked) if (this.parked.size >= this.options.maxParkedRuns) { this.parked.delete(otherKey); other.onClosed = undefined; other.close(); }
              run.park(); this.parked.set(key, run); parkedAgain = true;
              const parkedRun = run;
              // A parked run the server or a timer ends is dropped from the map with its blobs.
              run.onClosed = () => { if (this.parked.get(key) === parkedRun) this.parked.delete(key); };
            } else if (!key) run.close(failure('Cursor tool call without a DSH session cannot be resumed.', 'ABORTED'));
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
        }
      } catch (error) {
        if (!parkedAgain) run?.close(error);
        if (error?.reauth) run?.onReauth?.();
        yield finishFor(error, signal);
      } finally {
        // Also covers a consumer that stops iterating early (iterator.return()) without aborting.
        if (!parkedAgain) run?.close(failure('Cursor request ended before the run finished.', 'ABORTED'));
        this.active.delete(run);
        signal?.removeEventListener('abort', abort);
        if (key) this.busy.delete(key);
      }
    }
  };
}
