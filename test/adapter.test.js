import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapterClass } from '../src/adapter.js';
import { metricsProjection, splitContextUsage } from '../src/response-metrics.js';
import { CursorRun } from '../src/session.js';
import { decodeJsonValue } from '../src/vendor/protobuf.js';
import { collect, create, fakeCursor, options, proto, tick } from './helpers.js';

const catalog = [{ id: 'gpt-x', name: 'GPT X', efforts: ['low', 'high'], defaultEffort: 'high', isDefault: true,
  routes: { low: { modelId: 'gpt-x', detailsId: 'gpt-x-low', parameters: [{ id: 'reasoning', value: 'low' }], maxMode: false },
    high: { modelId: 'gpt-x', detailsId: 'gpt-x-high', parameters: [{ id: 'reasoning', value: 'high' }], maxMode: false } } }];

function setup(overrides = {}) {
  const cursor = fakeCursor();
  const tokens = { accessToken: async () => ({ access: 'tok', payload: { subject: 'u1' } }) };
  const Adapter = createAdapterClass(class {});
  const adapter = new Adapter(options, tokens, {
    discover: async () => catalog,
    createRun: settings => new CursorRun(options, { ...settings, connect: cursor.connect }),
    ...overrides,
  });
  return { adapter, cursor };
}

const user = (text, id = 'm1') => ({ role: 'user', id, content: [{ type: 'text', text }], source: { kind: 'user' } });
const system = { role: 'system', id: 's0', content: [{ type: 'text', text: 'Be brief.' }], source: { kind: 'system-prompt' } };
const tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];

test('pressure metadata falls back only for catalog models missing their window', async () => {
  const { adapter } = setup({ discover: async () => [...catalog, { ...catalog[0], id: 'wide', contextWindow: 272_000 }] });
  assert.deepEqual((await adapter.resolveModel('cursor', 'gpt-x')).context, { contextWindow: options.fallbackContextWindow });
  assert.deepEqual((await adapter.resolveModel('cursor', 'wide')).context, { contextWindow: 272_000 });
  assert.equal((await adapter.resolveModel('cursor', 'unknown')).context, undefined);
});

test('streams text and reasoning, then usage before finish', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', reasoningEffort: 'low', messages: [system, user('hi')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  assert.equal(run.headers['x-cursor-agent-allowed-tools'], 'mcp_tool_call,get_mcp_tools_tool_call');
  assert.equal(run.headers.authorization, 'Bearer tok');
  assert.equal(run.headers['x-ghost-mode'], 'true');
  const first = await server.waitFor(message => message.message.case === 'runRequest');
  const request = first.message.value;
  assert.equal(request.requestedModel.modelId, 'gpt-x');
  assert.deepEqual(request.requestedModel.parameters.map(({ id, value }) => ({ id, value })), [{ id: 'reasoning', value: 'low' }]);
  assert.equal(request.modelDetails.modelId, 'gpt-x-low');
  assert.equal(request.action.action.case, 'userMessageAction');
  assert.equal(request.action.action.value.userMessage.text, 'hi');
  server.thinking('hmm'); server.text('Hel'); server.text('lo'); server.turnEnded(12n, 3n); server.endOk();
  const chunks = await done;
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish']);
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 12, outputTokens: 3 });
  assert.equal(chunks.at(-3).block.text, 'Hello');
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' });
});

test('withheld Cursor metrics preserve cache-write buckets and reject inconsistent samples', () => {
  const event = (turn, provider = 'cursor') => ({ type: 'assistant/message', data: { message: { source: {
    provider, replayState: { response: { cursorResponseMetrics: { turn } } },
  } } } });
  const state = metricsProjection.apply(metricsProjection.init(), event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 10 }));
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(state), {
    input: 100, output: 5, cacheRead: 40, cacheWrite: 10, knownCacheInput: 100, unknownCacheInput: 0, context: null,
  });
  assert.equal(metricsProjection.apply(state, event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 10 }, 'other')), state);
  assert.equal(metricsProjection.apply(state, event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 70 })), state);
});

test('cursor response metrics track native context, unknown cache input and clear stale context', () => {
  const message = (sample, provider = 'cursor') => ({ type: 'assistant/message', data: {
    message: { source: { provider, ...(sample ? { replayState: { response: { cursorResponseMetrics: sample } } } : {}) } },
  } });
  let state = metricsProjection.apply(metricsProjection.init(), message({
    turn: { input: 100, output: 5, cacheRead: 40, cacheWrite: 10 },
    unknownCacheInput: 30, context: { used: 500, size: 1000 },
  }));
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(state), {
    input: 100, output: 5, cacheRead: 40, cacheWrite: 10, knownCacheInput: 100,
    unknownCacheInput: 30, context: { used: 500, size: 1000 },
  });
  assert.equal(metricsProjection.apply(state, { type: 'compaction/end', data: {} }).context, null);
  assert.equal(metricsProjection.apply(state, { type: 'model/selection', data: {} }).context, null);
  assert.equal(metricsProjection.apply(state, { type: 'request/context', data: { provider: 'trae-cn-enterprise' } }).context, null);
  assert.equal(metricsProjection.apply(state, message({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, 'other')).context, null);
  assert.equal(metricsProjection.apply(state, message(undefined)).input, 100, 'context-only replay state keeps totals');
});
test('a settled attempt keeps the spend DSH cannot record on the attempt itself', () => {
  const attempt = stream => ({ type: 'assistant/attempt', data: { turn: 1, step: 2, stream } });
  const chunk = value => ({ type: 'chunk', time: 1, chunk: value });
  const cursorFinish = sample => chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'x' } },
    replayState: { response: { cursorResponseMetrics: sample } } });
  const state = metricsProjection.apply(metricsProjection.init(), attempt([
    chunk({ type: 'usage', usage: { inputTokens: 18, cacheReadTokens: 118, cacheWriteTokens: 0, outputTokens: 0 } }),
    cursorFinish({ turn: { input: 648, output: 40, cacheRead: 559, cacheWrite: 0 }, context: { used: 136, size: 1000 } }),
  ]));
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(state), {
    input: 784, output: 40, cacheRead: 677, cacheWrite: 0, knownCacheInput: 784, unknownCacheInput: 0,
    context: { used: 136, size: 1000 },
  });
  // A missing cache counter on either half keeps the split unknown instead of claiming zero hits.
  const cacheless = metricsProjection.apply(metricsProjection.init(), attempt([
    chunk({ type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } }),
    cursorFinish({ turn: { input: 5, output: 0, cacheRead: null, cacheWrite: 0 } }),
  ]));
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(cacheless), {
    input: 15, output: 0, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0, unknownCacheInput: 0, context: null,
  });
  // Another provider's attempt carries no cursor metrics; an empty one has nothing to add either.
  assert.equal(metricsProjection.apply(state, attempt([chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'X', message: 'y' } } })])), state);
  assert.equal(metricsProjection.apply(state, attempt([])), state);
});
test('an interrupted Cursor message keeps the withheld half of its turn', () => {
  const state = metricsProjection.apply(metricsProjection.init(), { type: 'assistant/message', data: {
    interrupted: true,
    message: { source: { provider: 'cursor', replayState: { response: { cursorResponseMetrics: {
      turn: { input: 900, output: 12, cacheRead: 0, cacheWrite: 0 }, context: { used: 100, size: 1000 },
    } } } } },
  } });
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(state), {
    input: 900, output: 12, cacheRead: 0, cacheWrite: 0, knownCacheInput: 900, unknownCacheInput: 0,
    context: { used: 100, size: 1000 },
  });
});

test('context usage split preserves prompt buckets and the turn total', () => {
  const usage = { inputTokens: 300, outputTokens: 20, cacheReadTokens: 200, cacheWriteTokens: 0 };
  const split = splitContextUsage(usage, { used: 250, size: 1000 });
  assert.deepEqual(split, {
    sample: { inputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 0 },
    withheld: { inputTokens: 150, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 },
  });
  assert.equal(splitContextUsage(usage, { used: 501, size: 1000 }), undefined);
  // Without Cursor's cache counter the sample claims uncached input alone; the sum stays exact.
  assert.deepEqual(splitContextUsage({ inputTokens: 300, outputTokens: 20 }, { used: 250, size: 1000 }), {
    sample: { inputTokens: 250, outputTokens: 0 },
    withheld: { inputTokens: 50, outputTokens: 20, cacheWriteTokens: 0 },
  });
  assert.equal(splitContextUsage({ inputTokens: 300, outputTokens: 20 }, { used: 301, size: 1000 }), undefined);
});

test('answers requestContext with DSH tools and system rules; serves blobs from the request', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [system, user('hi')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  const runRequest = (await server.waitFor(message => message.message.case === 'runRequest')).message.value;
  server.exec(7, { case: 'requestContextArgs', value: create(proto.RequestContextArgsSchema, {}) });
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage')).message.value;
  assert.equal(reply.id, 7);
  const context = reply.message.value.result.value.requestContext;
  assert.deepEqual(context.tools.map(tool => [tool.name, tool.providerIdentifier]), [['read_file', 'dsh']]);
  assert.deepEqual(decodeJsonValue(context.tools[0].inputSchema).required, ['path']);
  assert.match(context.rules[0].content, /Be brief/u);
  assert.match(context.rules.at(-1).content, /CallDynamicTool/u);
  const blobId = runRequest.conversationState.rootPromptMessagesJson[0];
  server.send({ case: 'kvServerMessage', value: create(proto.KvServerMessageSchema, { id: 3, message: { case: 'getBlobArgs', value: create(proto.GetBlobArgsSchema, { blobId }) } }) });
  const kv = (await server.waitFor(message => message.message.case === 'kvClientMessage')).message.value;
  assert.deepEqual(JSON.parse(Buffer.from(kv.message.value.blobData).toString()), { role: 'system', content: 'Be brief.' });
  server.text('ok'); server.turnEnded(); server.endOk();
  assert.equal((await done).at(-1).reason.kind, 'stop');
});

test('hands MCP calls to DSH, parks the run, and resumes it with the logged results', async () => {
  const { adapter, cursor } = setup();
  const messages = [system, user('read it')];
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages, tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('Reading.');
  server.mcp(9, 'call_1', 'read_file', { path: 'a.txt' });
  server.listed(1);
  const chunks = await first;
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' });
  const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block;
  assert.deepEqual({ ...call, arguments: JSON.parse(call.arguments) }, { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } });
  assert.equal(run.closed, undefined, 'run stays open while parked');
  assert.ok(!run.sent.some(message => message.message.case === 'execClientMessage' && message.message.value.id === 9), 'exec frame is held');

  const assistant = { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'Reading.' }, call], source: { kind: 'model', provider: 'cursor', model: 'gpt-x' } };
  const result = { role: 'tool', id: 't1', toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }], isError: false, source: { kind: 'tool' } };
  const second = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [...messages, assistant, result], tools, sessionId: 's' }));
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 9)).message.value;
  assert.equal(reply.execId, 'e9');
  assert.equal(reply.message.case, 'mcpResult');
  assert.equal(reply.message.value.result.value.content[0].content.value.text, 'file body');
  server.text('Done.'); server.turnEnded(); server.endOk();
  const tail = await second;
  assert.equal(cursor.runs.length, 1, 'no new request was sent');
  assert.equal(tail.find(chunk => chunk.type === 'text-delta').text, 'Done.');
  assert.equal(tail.at(-1).reason.kind, 'stop');
  assert.equal(tail.some(chunk => chunk.type === 'usage'), false, 'turn totals must not become a last-step context sample');
  assert.deepEqual(tail.at(-1).replayState.response.cursorResponseMetrics.turn, { input: 10, output: 5, cacheRead: null, cacheWrite: 0 });
});

test('a compacted history rebuilds a fresh run with logged results and keeps step context out of the action', async () => {
  const { adapter, cursor } = setup();
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'c1', 'read_file', { path: 'x' }); server.listed(1);
  const call = (await first).find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block;
  const checkpoint = { ...user('checkpoint'), source: { kind: 'compact-checkpoint', compactionId: 'c' } };
  const edited = [checkpoint, { role: 'assistant', content: [call], source: { kind: 'model' } },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'r' }], source: { kind: 'tool' } },
    { ...user('clock update'), source: { kind: 'time-context' } }];
  const second = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: edited, tools, sessionId: 's' }));
  while (cursor.runs.length < 2) await tick();
  assert.equal(cursor.runs[0].closed, true, 'stale parked run is closed');
  const server2 = cursor.server(cursor.runs[1]);
  const request = (await server2.waitFor(message => message.message.case === 'runRequest')).message.value;
  assert.equal(request.action.action.case, 'resumeAction', 'history ending in a tool result resumes over rebuilt history');
  assert.equal(request.conversationState.turns.length, 1);
  server2.text('ok'); server2.turnEnded(); server2.endOk();
  assert.equal((await second).at(-1).reason.kind, 'stop');
});

test('rejects native exec frames and unknown tools in band', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.exec(4, { case: 'shellArgs', value: create(proto.ShellArgsSchema, { command: 'rm -rf /' }) });
  const control = (await server.waitFor(message => message.message.case === 'execClientControlMessage')).message.value;
  assert.equal(control.message.case, 'throw');
  assert.equal(control.message.value.id, 4);
  server.mcp(5, 'c9', 'not_a_tool', {});
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 5)).message.value;
  assert.equal(reply.message.value.result.case, 'toolNotFound');
  server.text('fine'); server.turnEnded(); server.endOk();
  assert.equal((await done).at(-1).reason.kind, 'stop');
});

test('maps Connect error trailers and premature ends to DSH failures without retrying', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.endError({ code: 'resource_exhausted', message: 'You have hit your usage limit', details: [{ debug: { error: 'ERROR_PRO_USER_USAGE_LIMIT' } }] });
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'QUOTA');
  assert.equal(cursor.runs.length, 1);

  const early = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q2')], sessionId: 's2' }));
  while (cursor.runs.length < 2) await tick();
  const server2 = cursor.server(cursor.runs[1]);
  await server2.waitFor(message => message.message.case === 'runRequest');
  server2.text('partial'); server2.endOk();
  assert.equal((await early).at(-1).reason.failure.code, 'STREAM_CLOSED');
});

test('aborting closes the stream and reports aborted', async () => {
  const { adapter, cursor } = setup();
  const controller = new AbortController();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's', signal: controller.signal }));
  while (!cursor.runs.length) await tick();
  await cursor.server(cursor.runs[0]).waitFor(message => message.message.case === 'runRequest');
  controller.abort();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'aborted');
  assert.equal(cursor.runs[0].closed, true);
});

test('unsupported options and unknown effort fail before any network request', async () => {
  const { adapter, cursor } = setup();
  const capped = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], maxTokens: 10 }));
  assert.equal(capped.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  const effort = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', reasoningEffort: 'max', messages: [user('q')] }));
  assert.equal(effort.at(-1).reason.failure.code, 'UNSUPPORTED_REASONING_EFFORT');
  assert.equal(cursor.runs.length, 0);
});

test('model listing and resolution expose account models and efforts', async () => {
  const { adapter } = setup();
  const list = await adapter.listModels('cursor');
  assert.deepEqual(list.map(model => model.id), ['gpt-x']);
  const resolved = await adapter.resolveModel('cursor', 'gpt-x');
  assert.deepEqual(resolved.reasoning, { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' });
  const signedOut = setup({ discover: async () => { throw new Error('unused'); } });
  signedOut.adapter.tokens = { accessToken: async () => { throw Object.assign(new Error('x'), { code: 'MISSING_CREDENTIAL' }); } };
  assert.deepEqual(await signedOut.adapter.listModels('cursor'), []);
});

const imageRef = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 2, height: 2, name: 'shot.png' };
const imageVersion = { data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2, bytes: 3 };
const imageAttachments = { async readImageRequest(ref) { assert.equal(ref.attachmentId, imageRef.attachmentId); return imageVersion; } };
const imageCatalog = [{ ...catalog[0], id: 'gpt-img', name: 'GPT Image', supportsImages: true }];
test('image-capable Cursor models advertise modalities and send selectedImages', async () => {
  const { adapter, cursor } = setup({ discover: async () => imageCatalog, resolveAttachments: () => imageAttachments });
  assert.deepEqual((await adapter.listModels('cursor'))[0].inputModalities, ['text', 'image']);
  assert.deepEqual((await adapter.resolveModel('cursor', 'gpt-img')).inputModalities, ['text', 'image']);
  const messages = [system, { role: 'user', id: 'm1', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: imageRef }], source: { kind: 'user' } }];
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-img', messages, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  const request = (await server.waitFor(message => message.message.case === 'runRequest')).message.value;
  assert.equal(request.action.action.case, 'userMessageAction');
  const userMessage = request.action.action.value.userMessage;
  assert.equal(userMessage.text, 'look');
  assert.equal(userMessage.selectedContext.selectedImages.length, 1);
  const selected = userMessage.selectedContext.selectedImages[0];
  assert.equal(selected.mimeType, 'image/png');
  assert.equal(selected.dataOrBlobId.case, 'data');
  assert.deepEqual([...selected.dataOrBlobId.value], [1, 2, 3]);
  server.text('ok'); server.turnEnded(); server.endOk();
  assert.equal((await done).at(-1).reason.kind, 'stop');
});
test('Cursor image input without the attachment service fails before dispatch', async () => {
  const { adapter, cursor } = setup({ discover: async () => imageCatalog });
  const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-img', messages: [{ role: 'user', content: [{ type: 'image', attachment: imageRef }] }], sessionId: 's' }));
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_CONTENT');
  assert.equal(cursor.runs.length, 0);
});
test('parked Cursor runs answer tool calls with image content', async () => {
  const { adapter, cursor } = setup({ discover: async () => imageCatalog, resolveAttachments: () => imageAttachments });
  const messages = [system, user('read it')];
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-img', messages, tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(9, 'call_1', 'read_file', { path: 'a.txt' }); server.listed(1);
  const chunks = await first; const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block;
  const assistant = { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'Reading.' }, call], source: { kind: 'model', provider: 'cursor', model: 'gpt-img' } };
  const result = { role: 'tool', id: 't1', toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }, { type: 'image', attachment: imageRef }], isError: false, source: { kind: 'tool' } };
  const second = collect(adapter.stream({ provider: 'cursor', model: 'gpt-img', messages: [...messages, assistant, result], tools, sessionId: 's' }));
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 9)).message.value;
  assert.equal(reply.message.case, 'mcpResult');
  assert.equal(reply.message.value.result.case, 'success');
  const content = reply.message.value.result.value.content;
  assert.equal(content.length, 3);
  assert.equal(content[0].content.value.text, 'file body');
  assert.match(content[1].content.value.text, /Image shot[.]png/u);
  assert.equal(content[2].content.case, 'image');
  assert.deepEqual([...content[2].content.value.data], [1, 2, 3]);
  server.text('Done.'); server.turnEnded(); server.endOk();
  await second;
});
test('Cursor image request budget reports offloadImages before network dispatch', async () => {
  const { adapter, cursor } = setup({ discover: async () => imageCatalog, resolveAttachments: () => imageAttachments });
  const content = Array.from({ length: 51 }, () => ({ type: 'image', attachment: imageRef }));
  const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-img', messages: [{ role: 'user', content }], sessionId: 's' }));
  assert.equal(chunks.at(-1).reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED');
  assert.equal(chunks.at(-1).reason.failure.offloadImages, 10);
  assert.equal(cursor.runs.length, 0);
});
test('keeps the last good catalog on a transient discovery failure', async () => {
  let calls = 0;
  const { adapter } = setup({ discover: async () => (++calls === 1 ? catalog : null) });
  await adapter.refreshCatalog();
  assert.equal((await adapter.refreshCatalog({ force: true })).length, 1);
  assert.equal(calls, 2);
});

const toolCallBlocks = chunks => chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').map(chunk => chunk.block);
const assistantWith = calls => ({ role: 'assistant', content: calls, source: { kind: 'model', provider: 'cursor', model: 'gpt-x' } });
const toolResult = (id, text) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }], isError: false, source: { kind: 'tool' } });
const execReplies = run => run.sent.filter(message => message.message.case === 'execClientMessage').map(message => message.message.value.id);

test('a step Cursor served itself resets the relay count, and a late call waits for the resumed run', async () => {
  const { adapter, cursor } = setup();
  const messages = [user('go')];
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages, tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0]; const server = cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  // Step 1: one call Cursor serves itself (for example its MCP catalog lookup).
  server.listed(1);
  server.interaction('toolCallStarted', create(proto.ToolCallStartedUpdateSchema, { callId: 'x', toolCall: create(proto.ToolCallSchema, { tool: { case: 'readToolCall', value: create(proto.ReadToolCallSchema, {}) } }) }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, {}));
  // Step 2: two DSH calls listed, but only A has streamed when the quiet period ends.
  server.listed(2);
  server.mcp(1, 'A', 'read_file', { path: 'a' });
  const c1 = await first;
  assert.deepEqual(toolCallBlocks(c1).map(call => call.id), ['A'], 'stale step-1 counts do not leak into step 2');
  server.mcp(2, 'B', 'read_file', { path: 'b' }); // arrives while parked
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.deepEqual(execReplies(run), [], 'nothing is answered while DSH runs A');
  const history = [...messages, assistantWith(toolCallBlocks(c1)), toolResult('A', 'ra')];
  const c2 = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: history, tools, sessionId: 's' }));
  assert.deepEqual(execReplies(run), [1], 'A is answered on the same run');
  assert.deepEqual(toolCallBlocks(c2).map(call => call.id), ['B'], 'the backlogged call is handed off after resume');
  assert.equal(c2.at(-1).reason.kind, 'tool-calls');
  const c3 = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [...history, assistantWith(toolCallBlocks(c2)), toolResult('B', 'rb')], tools, sessionId: 's' }));
  await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 2);
  server.text('both read'); server.turnEnded(); server.endOk();
  assert.equal((await c3).at(-1).reason.kind, 'stop');
  assert.equal(cursor.runs.length, 1);
});

test('frames after a second handoff stay queued until its tool results arrive', async () => {
  const { adapter, cursor } = setup();
  const request = { provider: 'cursor', model: 'gpt-x', tools, sessionId: 's' };
  const messages = [user('go')];
  const first = collect(adapter.stream({ ...request, messages }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0];
  const server = cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.listed(1);
  server.mcp(1, 'A', 'read_file', { path: 'a' });
  const a = toolCallBlocks(await first);
  server.listed(1);
  server.mcp(2, 'B', 'read_file', { path: 'b' });
  server.listed(1);
  server.mcp(3, 'C', 'read_file', { path: 'c' });
  const history = [...messages, assistantWith(a), toolResult('A', 'ra')];
  const b = toolCallBlocks(await collect(adapter.stream({ ...request, messages: history })));
  assert.deepEqual(b.map(call => call.id), ['B']);
  const resumed = [...history, assistantWith(b), toolResult('B', 'rb')];
  const c = toolCallBlocks(await collect(adapter.stream({ ...request, messages: resumed })));
  assert.deepEqual(c.map(call => call.id), ['C']);
  assert.deepEqual(execReplies(run), [1, 2]);
  adapter.dispose();
});

test('changing authorization closes a live Cursor run', async () => {
  const { adapter, cursor } = setup();
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const run = cursor.runs[0];
  await cursor.server(run).waitFor(message => message.message.case === 'runRequest');
  adapter.invalidate();
  assert.equal((await first).at(-1).reason.failure.code, 'ABORTED');
  assert.equal(adapter.active.size, 0);
});

test('calls listed together are handed off together', async () => {
  const { adapter, cursor } = setup();
  const first = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'A', 'read_file', { path: 'a' }); server.mcp(2, 'B', 'read_file', { path: 'b' }); server.listed(2);
  assert.deepEqual(toolCallBlocks(await first).map(call => call.id), ['A', 'B']);
  adapter.dispose();
});

test('a consumer that stops early closes the run', async () => {
  const { adapter, cursor } = setup();
  const iterator = adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' });
  const pending = iterator.next();
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('partial');
  await pending;
  await iterator.return();
  assert.equal(cursor.runs[0].closed, true);
  assert.equal(adapter.busy.size, 0);
});

test('an already-cancelled resume closes the parked run without answering it', async () => {
  const { adapter, cursor } = setup();
  const messages = [user('go')];
  const first = await (async () => {
    const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages, tools, sessionId: 's' }));
    while (!cursor.runs.length) await tick();
    const server = cursor.server(cursor.runs[0]);
    await server.waitFor(message => message.message.case === 'runRequest');
    server.mcp(1, 'A', 'read_file', { path: 'a' }); server.listed(1);
    return done;
  })();
  const controller = new AbortController(); controller.abort();
  const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [...messages, assistantWith(toolCallBlocks(first)), toolResult('A', 'ra')], tools, sessionId: 's', signal: controller.signal }));
  assert.equal(chunks.at(-1).reason.kind, 'aborted');
  assert.deepEqual(execReplies(cursor.runs[0]), []);
  assert.equal(cursor.runs[0].closed, true);
  assert.equal(adapter.parked.size, 0);
});

test('a disconnected parked run rebuilds from the logged tool result', async () => {
  const { adapter, cursor } = setup();
  const options = { provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' };
  const done = collect(adapter.stream(options));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'A', 'read_file', { path: 'a' }); server.listed(1);
  const calls = toolCallBlocks(await done);
  assert.equal(adapter.parked.size, 1);
  server.endOk();
  assert.equal(adapter.parked.size, 0);

  const history = [...options.messages, assistantWith(calls), toolResult('A', 'logged result')];
  const resumed = collect(adapter.stream({ ...options, messages: history }));
  while (cursor.runs.length < 2) await tick();
  const next = cursor.server(cursor.runs[1]);
  const request = (await next.waitFor(message => message.message.case === 'runRequest')).message.value;
  assert.equal(request.action.action.case, 'resumeAction');
  const resultBlob = request.conversationState.rootPromptMessagesJson.at(-1);
  next.send({ case: 'kvServerMessage', value: create(proto.KvServerMessageSchema, { id: 3, message: { case: 'getBlobArgs', value: create(proto.GetBlobArgsSchema, { blobId: resultBlob }) } }) });
  const kv = (await next.waitFor(message => message.message.case === 'kvClientMessage')).message.value;
  const result = JSON.parse(Buffer.from(kv.message.value.blobData).toString());
  assert.equal(result.content[0].toolCallId, 'A');
  assert.equal(result.content[0].result, 'logged result');
  assert.deepEqual(execReplies(cursor.runs[0]), []);
  next.text('Done.'); next.turnEnded(); next.endOk();
  assert.equal((await resumed).at(-1).reason.kind, 'stop');
});

test('a disconnect before tool handoff preserves the transport failure', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'A', 'read_file', { path: 'a' }); server.listed(1);
  server.endError({ code: 'deadline_exceeded', message: 'Tool connection expired' });
  const chunks = await done;
  assert.deepEqual(toolCallBlocks(chunks), []);
  assert.equal(chunks.at(-1).reason.failure?.code, 'TIMEOUT');
  assert.equal(adapter.parked.size, 0);
});

test('a disconnect during tool handoff prevents a tool-calls finish', async () => {
  const { adapter, cursor } = setup();
  const stream = adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' });
  const first = stream.next();
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'A', 'read_file', { path: 'a' }); server.listed(1);
  assert.equal((await first).value.type, 'block-start');
  assert.equal((await stream.next()).value.type, 'tool-call-delta');
  assert.equal((await stream.next()).value.type, 'block-end');
  server.endOk();
  const chunks = await collect(stream);
  assert.equal(chunks.at(-1).reason.failure?.code, 'STREAM_CLOSED');
  assert.equal(adapter.parked.size, 0);
});

test('a clean end with tool calls still unanswered is an error, not a stop', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('x'); server.listed(2); server.mcp(1, 'A', 'read_file', { path: 'a' }); server.turnEnded(); server.endOk();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'STREAM_CLOSED');
});

test('JSON-looking string arguments stay strings where the schema says string', async () => {
  const writeTools = [{ name: 'write_file', description: 'w', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, options: { type: 'object' } } } }];
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('go')], tools: writeTools, sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.mcp(1, 'W', 'write_file', { path: 'a.json', content: '{"k": 1}', options: '{"mode":"w"}' }); server.listed(1);
  const [call] = toolCallBlocks(await done);
  assert.deepEqual(JSON.parse(call.arguments), { path: 'a.json', content: '{"k": 1}', options: { mode: 'w' } });
  adapter.dispose();
});

test('usage excludes cached input, as DSH expects', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('ok');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens: 100n, outputTokens: 7n, cacheReadTokens: 60n, cacheWriteTokens: 10n }));
  server.endOk();
  const chunks = await done;
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 30, outputTokens: 7, cacheReadTokens: 60, cacheWriteTokens: 10 });
});

test('a rejected token during discovery forces one refresh and retries', async () => {
  let discoveries = 0; const reauths = [];
  let token = 'stale';
  const tokens = { accessToken: async () => ({ access: token, payload: { subject: 'u1' } }), onReauth: access => { reauths.push(access); token = 'fresh'; } };
  const Adapter = createAdapterClass(class {});
  const adapter = new Adapter(options, tokens, { discover: async access => { discoveries++; if (access === 'stale') throw Object.assign(new Error('401'), { code: 'INVALID_CREDENTIAL', reauth: true }); return catalog; } });
  assert.deepEqual((await adapter.listModels('cursor')).map(model => model.id), ['gpt-x']);
  assert.deepEqual(reauths, ['stale']);
  assert.equal(discoveries, 2);
});

test('the provider retry policy only retries rate limits', async () => {
  const { retryPolicy } = await import('../src/retry.js');
  const fallback = retryPolicy(undefined);
  assert.deepEqual([...fallback.retryableCodes], ['RATE_LIMIT']);
  assert.equal(fallback.maxRetries, 2);
  assert.deepEqual(fallback.backoff, { initialDelayMs: 15_000, maxDelayMs: 60_000, jitterRatio: 0.2 });
  let seen; retryPolicy((config, path) => { seen = { config, path }; return config; });
  // DSH rejects unknown top-level keys: the delays live under `backoff`.
  assert.deepEqual(seen.config, {
    mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT'],
    backoff: { initialDelayMs: 15_000, maxDelayMs: 60_000, jitterRatio: 0.2 },
  });
  const { adapter } = setup({ retryPolicy: fallback });
  assert.equal(adapter.providerRetryPolicy('cursor'), fallback);
});

test('the event queue pauses the transport above the high-water mark and resumes once drained', async () => {
  const { EventQueue, QUEUE_HIGH_WATER } = await import('../src/session.js');
  const calls = [];
  const queue = new EventQueue(undefined, { pause: () => calls.push('pause'), resume: () => calls.push('resume') });
  for (let i = 0; i < QUEUE_HIGH_WATER; i++) queue.push({ type: 'text', text: 'x' });
  assert.deepEqual(calls, ['pause']);
  while (queue.size) await queue.next();
  assert.deepEqual(calls, ['pause', 'resume']);
});

test('frame decoder joins a large split frame only once', async () => {
  const { FrameDecoder, frame } = await import('../src/wire.js');
  const payload = Buffer.alloc(1 << 20, 7);
  const bytes = frame(payload);
  const decoder = new FrameDecoder(1 << 21);
  const realConcat = Buffer.concat; let copied = 0;
  Buffer.concat = (list, total) => { const out = realConcat(list, total); copied += out.length; return out; };
  try {
    const out = [];
    for (let at = 0; at < bytes.length; at += 4096) out.push(...decoder.push(bytes.subarray(at, at + 4096)));
    assert.equal(out.length, 1);
    assert.ok(Buffer.from(out[0].payload).equals(payload));
  } finally { Buffer.concat = realConcat; }
  assert.ok(copied <= bytes.length * 1.01, `copied ${copied} bytes for a ${bytes.length}-byte frame`);
});

const summarizeMessages = () => [system, user('Condense the conversation above.')];

async function startCompaction(overrides = {}) {
  const setupResult = setup();
  const request = { provider: 'cursor', model: 'gpt-x', messages: summarizeMessages(), tools, sessionId: 's', purpose: 'compaction', maxTokens: 100, ...overrides };
  const done = collect(setupResult.adapter.stream(request));
  while (!setupResult.cursor.runs.length) await tick();
  const run = setupResult.cursor.runs[0];
  const server = setupResult.cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  return { ...setupResult, run, server, done };
}

test('DSH compaction runs natively on Cursor, tool-free, with cap guidance and verified usage', async () => {
  const { adapter, run, server, done } = await startCompaction();
  const requestMessage = run.sent.find(message => message.message.case === 'runRequest').message.value;
  const prompt = requestMessage.action.action.value.userMessage.text;
  assert.match(prompt, /Condense the conversation above\./u);
  assert.match(prompt, /under 100 tokens/u);
  server.exec(7, { case: 'requestContextArgs', value: create(proto.RequestContextArgsSchema, {}) });
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 7)).message.value;
  const context = reply.message.value.result.value.requestContext;
  assert.deepEqual(context.tools, []);
  server.text('## Summary');
  server.turnEnded(10n, 100n);
  server.endOk();
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.outputTokens, 100);
  adapter.dispose();
});

test('a compaction over the requested cap fails without truncation', async () => {
  const { server, done } = await startCompaction();
  server.text('a very long summary');
  server.turnEnded(10n, 101n);
  server.endOk();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(finish.reason.failure.message, /101 output tokens, over the requested cap of 100/u);
});

test('a compaction without reported output tokens cannot verify the cap and fails closed', async () => {
  const { server, done } = await startCompaction();
  server.text('summary');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens: 10n }));
  server.endOk();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(finish.reason.failure.message, /could not be verified/u);
});

test('an uncapped compaction stays tool-free and adds no cap guidance', async () => {
  const { adapter, run, server, done } = await startCompaction({ maxTokens: undefined });
  const prompt = run.sent.find(message => message.message.case === 'runRequest').message.value.action.action.value.userMessage.text;
  assert.doesNotMatch(prompt, /tokens/u);
  server.text('summary');
  server.turnEnded();
  server.endOk();
  assert.equal((await done).at(-1).reason.kind, 'stop');
  adapter.dispose();
});

test('invalid compaction caps fail before any network request', async () => {
  const { adapter, cursor } = setup();
  for (const maxTokens of [0, 1.5]) {
    const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('c')], purpose: 'compaction', maxTokens }));
    assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  }
  assert.equal(cursor.runs.length, 0);
});

const reportMessages = () => [system, user('Write a Timeline report for today.')];

async function startReport(overrides = {}) {
  const setupResult = setup();
  const request = { provider: 'cursor', model: 'gpt-x', messages: reportMessages(), tools, sessionId: 's', purpose: 'timeline-report', maxTokens: 4096, reasoningEffort: 'high', ...overrides };
  const done = collect(setupResult.adapter.stream(request));
  while (!setupResult.cursor.runs.length) await tick();
  const run = setupResult.cursor.runs[0];
  const server = setupResult.cursor.server(run);
  await server.waitFor(message => message.message.case === 'runRequest');
  return { ...setupResult, run, server, done };
}

test('DSH Timeline reports run natively on Cursor, tool-free, with cap guidance and verified usage', async () => {
  const { adapter, run, server, done } = await startReport();
  const requestMessage = run.sent.find(message => message.message.case === 'runRequest').message.value;
  const prompt = requestMessage.action.action.value.userMessage.text;
  assert.match(prompt, /Write a Timeline report for today\./u);
  assert.match(prompt, /under 4096 tokens/u);
  assert.equal(requestMessage.requestedModel.modelId, 'gpt-x');
  assert.deepEqual(requestMessage.requestedModel.parameters.map(({ id, value }) => ({ id, value })), [{ id: 'reasoning', value: 'high' }]);
  server.exec(7, { case: 'requestContextArgs', value: create(proto.RequestContextArgsSchema, {}) });
  const reply = (await server.waitFor(message => message.message.case === 'execClientMessage' && message.message.value.id === 7)).message.value;
  assert.deepEqual(reply.message.value.result.value.requestContext.tools, []);
  server.text('## Progress');
  server.turnEnded(2000n, 900n);
  server.endOk();
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.outputTokens, 900);
  adapter.dispose();
});

test('a Timeline report over the requested cap fails without truncation', async () => {
  const { server, done } = await startReport({ maxTokens: 100 });
  server.text('a very long report');
  server.turnEnded(10n, 101n);
  server.endOk();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(finish.reason.failure.message, /Timeline report produced 101 output tokens, over the requested cap of 100; the report was discarded, not truncated/u);
});

test('a Timeline report without reported output tokens cannot verify the cap and fails closed', async () => {
  const { server, done } = await startReport();
  server.text('report');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens: 10n }));
  server.endOk();
  const finish = (await done).at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(finish.reason.failure.message, /Timeline report output cap could not be verified; the report was discarded/u);
});

test('invalid Timeline report caps fail before any network request', async () => {
  const { adapter, cursor } = setup();
  for (const maxTokens of [0, 1.5]) {
    const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('r')], purpose: 'timeline-report', maxTokens }));
    assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  }
  assert.equal(cursor.runs.length, 0);
});

test('session titles still require a bounded auxiliary provider', async () => {
  const { adapter, cursor } = setup();
  const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('t')], purpose: 'session-title', maxTokens: 32 }));
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(chunks.at(-1).reason.failure.message, /titles/u);
  assert.equal(cursor.runs.length, 0);
});

test('a configured bounded auxiliary stream owns capped compaction without touching Cursor', async () => {
  let forwarded;
  const bounded = async function* (input) { forwarded = input; yield { type: 'finish', reason: { kind: 'stop' } }; };
  const { adapter, cursor } = setup({ boundedAuxiliaryStream: bounded });
  const chunks = await collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('c')], purpose: 'compaction', maxTokens: 50 }));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(forwarded.maxTokens, 50);
  assert.equal(cursor.runs.length, 0);
});

test('cappedRequest appends guidance without mutating the logged request', async () => {
  const { cappedRequest } = await import('../src/request.js');
  const messages = [user('instruction')];
  const input = { messages, tools, maxTokens: 128 };
  const shaped = cappedRequest(input);
  assert.equal(shaped.tools, undefined);
  assert.equal(input.tools, tools, 'original tools untouched');
  assert.equal(messages[0].content[0].text, 'instruction', 'original message untouched');
  assert.match(shaped.messages[0].content[0].text, /under 128 tokens/u);
});

test('internally multi-step Cursor turns omit cumulative usage even without a DSH handoff', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 1n }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 2n }));
  server.text('Done'); server.turnEnded(891445n, 37493n); server.endOk();
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics.turn, { input: 891445, output: 37493, cacheRead: null, cacheWrite: 0 });
});

test('stepStarted frames also keep cumulative Cursor usage out of the single-request slot', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 1n }));
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 2n }));
  server.text('Done'); server.turnEnded(500n, 20n); server.endOk();
  const chunks = await done;
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics.turn, { input: 500, output: 20, cacheRead: null, cacheWrite: 0 });
});

test('Cursor checkpoint token details expose native context without double-counting usage', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.checkpoint(321000, 1000000);
  server.text('ok');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, {
    inputTokens: 12n, outputTokens: 3n, cacheReadTokens: 0n, cacheWriteTokens: 0n,
  }));
  server.endOk();
  const chunks = await done;
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 12, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, { context: { used: 321000, size: 1000000 } });
});

test('multi-step Cursor turns record withheld usage and checkpoint context together', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.checkpoint(321000, 1000000);
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 1n }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 1n }));
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 2n }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 2n }));
  server.text('Done'); server.turnEnded(500n, 20n); server.endOk();
  const chunks = await done;
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, {
    turn: { input: 500, output: 20, cacheRead: null, cacheWrite: 0 },
    context: { used: 321000, size: 1000000 },
  });
});

test('Cursor checkpoint context anchors a multi-step turn while the remainder stays withheld', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.checkpoint(250, 1000);
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 1n }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 1n }));
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 2n }));
  server.interaction('stepCompleted', create(proto.StepCompletedUpdateSchema, { stepId: 2n }));
  server.text('Done');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, {
    inputTokens: 500n, outputTokens: 20n, cacheReadTokens: 200n, cacheWriteTokens: 0n,
  }));
  server.endOk();
  const chunks = await done;
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, {
    inputTokens: 150, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 0,
  });
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, {
    turn: { input: 250, output: 20, cacheRead: 100, cacheWrite: 0 },
    context: { used: 250, size: 1000 },
  });
});

test('a failed multi-step run keeps the checkpoint prompt sample it already measured', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.checkpoint(250, 1000);
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 1n }));
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 2n }));
  server.text('Partial');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, {
    inputTokens: 500n, outputTokens: 20n, cacheReadTokens: 200n, cacheWriteTokens: 0n,
  }));
  server.endError({ code: 'internal', message: 'internal error' });
  const chunks = await done;
  const finish = chunks.at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'SERVER');
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, {
    inputTokens: 150, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 0,
  });
  assert.deepEqual(finish.replayState.response.cursorResponseMetrics, {
    turn: { input: 250, output: 20, cacheRead: 100, cacheWrite: 0 },
    context: { used: 250, size: 1000 },
  });
});

test('a failed multi-step run without checkpoint context still withholds the aggregate', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 1n }));
  server.interaction('stepStarted', create(proto.StepStartedUpdateSchema, { stepId: 2n }));
  server.text('Partial'); server.turnEnded(500n, 20n);
  server.endError({ code: 'internal', message: 'internal error' });
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'error');
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), false, 'a whole-turn total must not become one request prompt');
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, {
    turn: { input: 500, output: 20, cacheRead: null, cacheWrite: 0 },
  });
});

test('single-request Cursor turns mark missing cacheReadTokens as unknown for the usage pill', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('ok');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens: 100n, outputTokens: 7n }));
  server.endOk();
  const chunks = await done;
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 100, outputTokens: 7 });
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, { unknownCacheInput: 100 });
});

test('a single-request Cursor turn keeps usage when the stream errors after turnEnded', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('ok'); server.turnEnded(12n, 3n); server.endError({ code: 'internal' });
  const chunks = await done;
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, { inputTokens: 12, outputTokens: 3 });
  assert.equal(chunks.at(-1).reason.kind, 'error');
  // The counter was already forwarded, so only the unknown-cache marker rides on the attempt.
  assert.deepEqual(chunks.at(-1).replayState.response.cursorResponseMetrics, { unknownCacheInput: 12 });
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1);
});

test('invalid Cursor cache totals never fabricate uncached input', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('Done');
  server.interaction('turnEnded', create(proto.TurnEndedUpdateSchema, { inputTokens: 10n, outputTokens: 3n, cacheReadTokens: 20n }));
  server.endOk();
  assert.equal((await done).some(chunk => chunk.type === 'usage'), false);
});

test('Cursor auxiliary calls stop on disposal and reject unknown providers before dispatch', async () => {
  let dispatched = 0;
  const boundedAuxiliaryStream = async function* (request) {
    dispatched++;
    await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    request.signal.throwIfAborted();
  };
  const { adapter, cursor } = setup({ boundedAuxiliaryStream });
  const request = { provider: 'cursor', model: 'gpt-x', messages: [user('report')], purpose: 'timeline-report', maxTokens: 100 };
  const done = collect(adapter.stream(request));
  await tick(); adapter.dispose();
  assert.equal((await done).at(-1).reason.kind, 'aborted');
  assert.equal((await collect(adapter.stream(request))).at(-1).reason.failure.code, 'REGISTRATION_DISPOSED');
  const fresh = setup({ boundedAuxiliaryStream });
  assert.equal((await collect(fresh.adapter.stream({ ...request, provider: 'other' }))).at(-1).reason.failure.code, 'MODEL_UNSUPPORTED');
  assert.equal(dispatched, 1); assert.equal(cursor.runs.length, 0);
});

test('a mid-run Cursor rate limit stays retryable instead of becoming a dead turn', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('Partial'); server.endError({ code: 'resource_exhausted' });
  // The provider retry policy only retries RATE_LIMIT; a rewritten code would strand the turn.
  assert.equal((await done).at(-1).reason.failure.code, 'RATE_LIMIT');
  assert.equal(cursor.runs.length, 1);
});

test('an HTTP 429 carries the Retry-After hint DSH waits on', async () => {
  const { adapter, cursor } = setup();
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  cursor.server(cursor.runs[0]);
  await tick();
  cursor.runs[0].stream.emit('response', { ':status': 429, 'retry-after': '42' });
  const finish = (await done).at(-1);
  assert.equal(finish.reason.failure.code, 'RATE_LIMIT');
  assert.equal(finish.reason.failure.status, 429);
  assert.equal(finish.reason.failure.providerRetryAfterMs, 42_000);
});

test('Cursor bounds accumulated UTF-8 output across individually valid frames', async () => {
  const { adapter, cursor } = setup();
  adapter.options = { ...options, maxFrameBytes: 4 };
  const done = collect(adapter.stream({ provider: 'cursor', model: 'gpt-x', messages: [user('q')], sessionId: 's' }));
  while (!cursor.runs.length) await tick();
  const server = cursor.server(cursor.runs[0]);
  await server.waitFor(message => message.message.case === 'runRequest');
  server.text('🚀'); server.text('x');
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE');
  assert.match(chunks.at(-1).reason.failure.message, /output buffer/);
  assert.equal(cursor.runs[0].closed, true);
});
