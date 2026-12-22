import { EventEmitter } from 'node:events';
import { create, fromBinary, toBinary, encodeJsonValue } from '../src/vendor/protobuf.js';
import * as proto from '../src/vendor/cursor-proto.js';
import { FrameDecoder, frame } from '../src/wire.js';
import { resolveOptions } from '../src/options.js';

export { create, proto, encodeJsonValue };
export const options = resolveOptions({ idleTimeoutMs: 5000, parkedTimeoutMs: 5000 });

export function jwt(payload) {
  return `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
}

/** A scripted HTTP/2 peer: tests push server messages and read decoded client messages. */
export function fakeCursor() {
  const runs = [];
  const connect = () => {
    const session = new EventEmitter();
    session.close = () => {};
    session.request = headers => {
      const stream = new EventEmitter();
      const decoder = new FrameDecoder(1 << 24);
      const run = { headers, stream, sent: [], waiters: [] };
      stream.write = buffer => {
        for (const { payload } of decoder.push(buffer)) {
          const message = fromBinary(proto.AgentClientMessageSchema, payload);
          run.sent.push(message);
          for (const waiter of run.waiters.splice(0)) waiter();
        }
        return true;
      };
      stream.close = () => { if (!run.closed) { run.closed = true; stream.emit('close'); } };
      runs.push(run);
      queueMicrotask(() => stream.emit('response', { ':status': 200 }));
      return stream;
    };
    return session;
  };
  const server = run => ({
    send(message) { run.stream.emit('data', frame(toBinary(proto.AgentServerMessageSchema, create(proto.AgentServerMessageSchema, { message })))); },
    interaction(kind, value) { this.send({ case: 'interactionUpdate', value: create(proto.InteractionUpdateSchema, { message: { case: kind, value } }) }); },
    text(text) { this.interaction('textDelta', create(proto.TextDeltaUpdateSchema, { text })); },
    thinking(text) { this.interaction('thinkingDelta', create(proto.ThinkingDeltaUpdateSchema, { text })); },
    turnEnded(inputTokens = 10n, outputTokens = 5n) { this.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens, outputTokens })); },
    checkpoint(usedTokens, maxTokens) {
      this.send({ case: 'conversationCheckpointUpdate', value: create(proto.ConversationStateStructureSchema, {
        tokenDetails: create(proto.ConversationTokenDetailsSchema, { usedTokens, maxTokens }),
      }) });
    },
    exec(id, message) { this.send({ case: 'execServerMessage', value: create(proto.ExecServerMessageSchema, { id, execId: `e${id}`, message }) }); },
    mcp(id, toolCallId, name, args) {
      const encoded = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, encodeJsonValue(value)]));
      this.exec(id, { case: 'mcpArgs', value: create(proto.McpArgsSchema, { name, toolName: name, toolCallId, providerIdentifier: 'dsh', args: encoded }) });
    },
    listed(callCount) { this.interaction('toolRequestsListed', create(proto.ToolRequestsListedUpdateSchema, { callCount })); },
    endOk() { run.stream.emit('data', frame(Buffer.from('{}'), 0x02)); run.stream.emit('end'); },
    endError(error) { run.stream.emit('data', frame(Buffer.from(JSON.stringify({ error })), 0x02)); },
    async waitFor(predicate) {
      for (;;) { const hit = run.sent.find(predicate); if (hit) return hit; await new Promise(resolve => run.waiters.push(resolve)); }
    },
  });
  return { connect, runs, server };
}

export async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

export const tick = () => new Promise(resolve => setImmediate(resolve));
