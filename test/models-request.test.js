import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverModels, legacyCatalog, resolveRoute, richCatalog } from '../src/models.js';
import { buildRunRequest, mcpResultFromToolMessage, normalizeCallId, orderedHistory } from '../src/request.js';
import { FrameDecoder, classifyEndStream, frame } from '../src/wire.js';
import { create, fromBinary, toBinary } from '../src/vendor/protobuf.js';
import * as proto from '../src/vendor/cursor-proto.js';
import { options } from './helpers.js';

const variant = (values, extra = {}) => ({ parameterValues: Object.entries(values).map(([id, value]) => ({ id, value })), ...extra });

test('rich catalog collapses reasoning variants into efforts and keeps lanes separate', () => {
  const models = richCatalog({ models: [
    { name: 'gpt-5', clientDisplayName: 'GPT-5', supportsAgent: true, contextTokenLimit: 272000, contextTokenLimitForMaxMode: 1000000, parameterDefinitions: [], variants: [
      variant({ reasoning: 'low' }), variant({ reasoning: 'high' }, { isDefaultNonMaxConfig: true, legacySlug: 'gpt-5-high' }),
      variant({ reasoning: 'high', fast: 'true' }), variant({ reasoning: 'high' }, { isMaxMode: true }),
    ] },
    { name: 'secret', isHidden: true, variants: [] },
    { name: 'retained', requiresDataRetention: true, variants: [] },
    { name: 'plain', supportsAgent: true, variants: [] },
  ] }, { modelId: 'gpt-5-high' });
  const byId = Object.fromEntries(models.map(model => [model.id, model]));
  assert.deepEqual(Object.keys(byId).sort(), ['gpt-5', 'gpt-5-fast', 'gpt-5-max-mode', 'plain']);
  assert.deepEqual(byId['gpt-5'].efforts, ['low', 'high']);
  assert.equal(byId['gpt-5'].defaultEffort, 'high');
  assert.equal(byId['gpt-5'].isDefault, true);
  assert.equal(byId['gpt-5'].name, 'GPT-5');
  assert.equal(byId['gpt-5-fast'].name, 'GPT-5 (fast)');
  assert.equal(byId['gpt-5-max-mode'].name, 'GPT-5 Max');
  assert.equal(byId['gpt-5'].contextWindow, 272000);
  assert.equal(byId['gpt-5-max-mode'].contextWindow, 1000000);
  assert.equal(byId['gpt-5-max-mode'].routes.high.maxMode, true);
  assert.deepEqual(resolveRoute(byId['gpt-5'], undefined).detailsId, 'gpt-5-high');
  assert.deepEqual(resolveRoute(byId['gpt-5'], 'low').parameters, [{ id: 'reasoning', value: 'low' }]);
  assert.throws(() => resolveRoute(byId['gpt-5'], 'max'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
  assert.deepEqual(resolveRoute(byId.plain).parameters, []);
});

test('MAX lanes use a TRAE-style Max suffix instead of a max mode label', () => {
  const models = richCatalog({ models: [{
    name: 'gpt-6.1-sol', clientDisplayName: 'GPT-6.1 Sol', supportsAgent: true,
    contextTokenLimit: 272000, contextTokenLimitForMaxMode: 1000000, parameterDefinitions: [], variants: [
      variant({ reasoning: 'medium', context: '272k' }, { isDefaultNonMaxConfig: true }),
      variant({ reasoning: 'medium', context: '272k', fast: 'true' }),
      variant({ reasoning: 'medium', context: '1m' }, { isMaxMode: true }),
      variant({ reasoning: 'medium', context: '1m', fast: 'true' }, { isMaxMode: true }),
    ],
  }] });
  assert.deepEqual(Object.fromEntries(models.map(model => [model.id, model.name])), {
    'gpt-6.1-sol': 'GPT-6.1 Sol',
    'gpt-6.1-sol-fast': 'GPT-6.1 Sol (fast)',
    'gpt-6.1-sol-1m-max-mode': 'GPT-6.1 Sol Max',
    'gpt-6.1-sol-1m-fast-max-mode': 'GPT-6.1 Sol (fast) Max',
  });
});

test('lane context follows the variant context parameter when model-level limits describe MAX capacity', () => {
  const models = richCatalog({ models: [{
    name: 'gpt-5.4', clientDisplayName: 'GPT-5.4', supportsAgent: true,
    contextTokenLimit: 1000000, contextTokenLimitForMaxMode: 1000000, parameterDefinitions: [], variants: [
      variant({ context: '272k', reasoning: 'none' }),
      variant({ context: '272k', reasoning: 'medium' }, { isDefaultNonMaxConfig: true }),
      variant({ context: '1m', reasoning: 'medium' }, { isMaxMode: true, isDefaultMaxConfig: true }),
    ],
  }, {
    name: 'unparsed', clientDisplayName: 'Unparsed', supportsAgent: true,
    contextTokenLimit: 128000, contextTokenLimitForMaxMode: 256000, parameterDefinitions: [], variants: [
      variant({ context: 'large', reasoning: 'high' }, { isDefaultNonMaxConfig: true }),
    ],
  }] });
  const byId = Object.fromEntries(models.map(model => [model.id, model]));
  assert.equal(byId['gpt-5.4'].contextWindow, 272000);
  assert.equal(byId['gpt-5.4-1m-max-mode'].contextWindow, 1000000);
  assert.equal(byId['unparsed'].contextWindow, 128000, 'unparseable lane values fall back to the model-level limit');
});

test('Cursor distinguishes temporary resource limits from explicit account quota', () => {
  const trailer = error => classifyEndStream(Buffer.from(JSON.stringify({ error })));
  assert.equal(trailer({ code: 'resource_exhausted' }).code, 'RATE_LIMIT');
  assert.equal(trailer({ code: 'resource_exhausted', details: [{ error: 'ERROR_RESOURCE_EXHAUSTED' }] }).code, 'RATE_LIMIT');
  assert.equal(trailer({ code: 'resource_exhausted', details: [{ error: 'ERROR_PRO_USER_USAGE_LIMIT' }] }).code, 'QUOTA');
});

test('discovery: AvailableModels authoritative, 404 falls back to usable models, transient failure returns null', async () => {
  const encode = (schema, value) => toBinary(schema, create(schema, value));
  const responder = map => async url => {
    const path = new URL(url).pathname; const entry = map[path];
    if (typeof entry === 'number') return { status: entry, ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
    return { status: 200, ok: true, arrayBuffer: async () => entry.buffer.slice(entry.byteOffset, entry.byteOffset + entry.byteLength) };
  };
  const usable = encode(proto.GetUsableModelsResponseSchema, { models: [create(proto.ModelDetailsSchema, { modelId: 'claude-4', displayName: 'Claude 4' }), create(proto.ModelDetailsSchema, { modelId: 'gpt-5-high' })] });
  const defaults = encode(proto.GetDefaultModelForCliResponseSchema, { model: create(proto.ModelDetailsSchema, { modelId: 'claude-4' }) });
  const available = encode(proto.AvailableModelsResponseSchema, { models: [create(proto.AvailableModelsResponse_ModelDetailsSchema, {
    name: 'gpt-5', supportsAgent: true, legacySlugs: ['gpt-5-high'], variants: [create(proto.AvailableModelsResponse_ModelVariantConfigSchema, { parameterValues: [create(proto.ModelParameterValueSchema, { id: 'reasoning', value: 'high' })] })],
  })] });
  const paths = { usable: '/agent.v1.AgentService/GetUsableModels', available: '/aiserver.v1.AiService/AvailableModels', defaults: '/agent.v1.AgentService/GetDefaultModelForCli' };
  const rich = await discoverModels(options, 't', { fetchImpl: responder({ [paths.usable]: usable, [paths.available]: available, [paths.defaults]: defaults }) });
  assert.deepEqual(rich.map(model => model.id), ['claude-4', 'gpt-5'], 'usable-only slug retained, represented slug folded, default first');
  const hidden = encode(proto.AvailableModelsResponseSchema, { models: [create(proto.AvailableModelsResponse_ModelDetailsSchema, { name: 'claude-4', isHidden: true })] });
  const filtered = await discoverModels(options, 't', { fetchImpl: responder({ [paths.usable]: usable, [paths.available]: hidden, [paths.defaults]: defaults }) });
  assert.equal(filtered.some(model => model.id === 'claude-4'), false, 'legacy discovery cannot resurrect an explicitly hidden base model');
  const legacy = await discoverModels(options, 't', { fetchImpl: responder({ [paths.usable]: usable, [paths.available]: 404, [paths.defaults]: defaults }) });
  assert.deepEqual(legacy.map(model => model.id), ['claude-4', 'gpt-5-high']);
  assert.equal(await discoverModels(options, 't', { fetchImpl: responder({ [paths.usable]: usable, [paths.available]: 503, [paths.defaults]: defaults }) }), null);
  await assert.rejects(discoverModels(options, 't', { fetchImpl: responder({ [paths.usable]: 401, [paths.available]: 401, [paths.defaults]: 401 }) }), { code: 'INVALID_CREDENTIAL' });
  assert.deepEqual(legacyCatalog(undefined), []);
});

test('run request carries the prompt as the action and history as Cursor turns and root prompt blobs', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'calling' }, { type: 'tool-call', id: 'c|1', name: 'grep', arguments: '{"q":"x"}' }] },
    { role: 'tool', toolCallId: 'c|1', content: [{ type: 'text', text: 'hit' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'found' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
    { role: 'developer', content: [{ type: 'text', text: 'ctx' }], source: { kind: 'runtime' } },
  ];
  const route = { modelId: 'm', detailsId: 'm-high', parameters: [{ id: 'reasoning', value: 'high' }], maxMode: false };
  const { runRequest, blobs, rules } = buildRunRequest({ messages, tools: [{ name: 'grep', description: 'search', parameters: { type: 'object' } }] }, route, { conversationId: 'conv' });
  const wire = fromBinary(proto.AgentRunRequestSchema, toBinary(proto.AgentRunRequestSchema, runRequest));
  assert.equal(wire.conversationId, 'conv');
  assert.equal(wire.action.action.value.userMessage.text, 'second');
  assert.equal(wire.conversationState.turns.length, 1, 'developer context never opens a Cursor turn');
  const root = wire.conversationState.rootPromptMessagesJson.map(id => JSON.parse(Buffer.from(blobs.get(Buffer.from(id).toString('hex'))).toString()));
  assert.deepEqual(root[0], { role: 'system', content: 'SYS' });
  assert.equal(JSON.stringify(root).split('SYS').length - 1, 1, 'system instructions are sent once');
  assert.match(root[1].content, /^<rules>/u);
  const call = root.find(entry => entry.role === 'assistant' && entry.content.some(part => part.type === 'tool-call')).content.find(part => part.type === 'tool-call');
  assert.ok(JSON.stringify(root).includes('ctx'), 'developer context still reaches the root prompt');
  assert.match(normalizeCallId('c|1'), /^c_1_[0-9a-f]{16}$/u);
  assert.deepEqual(call, { type: 'tool-call', toolCallId: normalizeCallId('c|1'), toolName: 'CallDynamicTool', args: { namespace: 'dsh', toolName: 'grep', arguments: { q: 'x' } } });
  assert.equal(root.find(entry => entry.role === 'tool').content[0].result, 'hit');
  assert.ok(!JSON.stringify(root).includes('"reasoning"'), 'foreign reasoning is not replayed');
  assert.equal(rules.length, 2);
  assert.deepEqual(orderedHistory(messages).prompt.content[0].text, 'second');
});

test('model image capability honors explicit flags and verified Cursor families', () => {
  const models = richCatalog({ models: [
    { name: 'gpt-5', clientDisplayName: 'GPT-5', supportsAgent: true, variants: [] },
    { name: 'claude-4', supportsAgent: true, supportsImages: false, variants: [] },
    { name: 'custom-vision', supportsAgent: true, supportsImages: true, variants: [] },
    { name: 'kimi-k3-high', supportsAgent: true, variants: [] },
    { name: 'cursor-grok-4.5', supportsAgent: true, variants: [] },
    { name: 'composer-2.5', supportsAgent: true, variants: [] },
    { name: 'composer-2.50', supportsAgent: true, variants: [] },
    { name: 'cursor-grok-5', supportsAgent: true, variants: [] },
    { name: 'k3-256k', supportsAgent: true, variants: [] },
    { name: 'plain', supportsAgent: true, variants: [] },
  ] });
  const byId = Object.fromEntries(models.map(model => [model.id, model]));
  assert.equal(byId['gpt-5'].supportsImages, true);
  assert.equal(byId['claude-4'].supportsImages, false);
  assert.equal(byId['custom-vision'].supportsImages, true);
  for (const id of ['kimi-k3-high', 'cursor-grok-4.5', 'composer-2.5']) assert.equal(byId[id].supportsImages, true, id);
  for (const id of ['composer-2.50', 'cursor-grok-5', 'k3-256k', 'plain']) assert.equal(byId[id].supportsImages, false, id);
  const legacy = legacyCatalog({ models: [{ modelId: 'claude-4' }, { modelId: 'composer-3' }] });
  assert.deepEqual(legacy.map(model => [model.id, model.supportsImages]), [['claude-4', true], ['composer-3', false]]);
});
test('run request carries image attachments in action, root history and turns', () => {
  const imageRef = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 2, height: 2, name: 'shot.png' };
  const version = { data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2, bytes: 3 };
  const images = new Map([[imageRef.attachmentId, version]]);
  const route = { modelId: 'gpt-img', detailsId: 'gpt-img', parameters: [], maxMode: false };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'image', attachment: imageRef }] },
    { role: 'assistant', content: [{ type: 'text', text: 'seen' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }, { type: 'image', attachment: imageRef }] },
  ];
  const { runRequest, blobs } = buildRunRequest({ messages }, route, { conversationId: 'conv', images });
  const wire = fromBinary(proto.AgentRunRequestSchema, toBinary(proto.AgentRunRequestSchema, runRequest));
  const userMessage = wire.action.action.value.userMessage;
  assert.equal(userMessage.text, 'next');
  assert.equal(userMessage.selectedContext.selectedImages.length, 1);
  const selected = userMessage.selectedContext.selectedImages[0];
  assert.equal(selected.mimeType, 'image/png');
  assert.equal(selected.dataOrBlobId.case, 'data');
  assert.deepEqual([...selected.dataOrBlobId.value], [1, 2, 3]);
  const root = wire.conversationState.rootPromptMessagesJson.map(id => JSON.parse(Buffer.from(blobs.get(Buffer.from(id).toString('hex'))).toString()));
  assert.deepEqual(root.find(entry => entry.role === 'user' && Array.isArray(entry.content)).content, [
    { type: 'text', text: 'first' }, { type: 'image', image: 'AQID', mediaType: 'image/png' },
  ]);
  assert.equal(wire.conversationState.turns.length, 1);
  const turn = fromBinary(proto.ConversationTurnStructureSchema, blobs.get(Buffer.from(wire.conversationState.turns[0]).toString('hex')));
  const turnUser = fromBinary(proto.UserMessageSchema, blobs.get(Buffer.from(turn.turn.value.userMessage).toString('hex')));
  assert.equal(turnUser.text, 'first');
  assert.equal(turnUser.selectedContext.selectedImages.length, 1);
  assert.equal(turnUser.selectedContext.selectedImages[0].mimeType, 'image/png');
});
test('image-only user turns and MCP tool result images are encoded', () => {
  const imageRef = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 2, height: 2, name: 'shot.png' };
  const version = { data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2, bytes: 3 };
  const images = new Map([[imageRef.attachmentId, version]]);
  const route = { modelId: 'gpt-img', detailsId: 'gpt-img', parameters: [], maxMode: false };
  const messages = [{ role: 'user', content: [{ type: 'image', attachment: imageRef }] }];
  assert.equal(orderedHistory(messages).prompt.content[0].type, 'image');
  const { runRequest } = buildRunRequest({ messages }, route, { images });
  const wire = fromBinary(proto.AgentRunRequestSchema, toBinary(proto.AgentRunRequestSchema, runRequest));
  assert.equal(wire.action.action.case, 'userMessageAction');
  assert.equal(wire.action.action.value.userMessage.text, '');
  assert.equal(wire.action.action.value.userMessage.selectedContext.selectedImages.length, 1);
  assert.throws(() => buildRunRequest({ messages }, route), { code: 'UNSUPPORTED_CONTENT' });
  const result = mcpResultFromToolMessage({ role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image', attachment: imageRef }], isError: false }, images);
  const decoded = fromBinary(proto.McpResultSchema, toBinary(proto.McpResultSchema, result));
  assert.equal(decoded.result.case, 'success');
  const items = decoded.result.value.content;
  assert.equal(items.length, 3);
  assert.equal(items[0].content.value.text, 'done');
  assert.match(items[1].content.value.text, /Image shot[.]png/u);
  assert.equal(items[2].content.case, 'image');
  assert.deepEqual([...items[2].content.value.data], [1, 2, 3]);
  assert.equal(items[2].content.value.mimeType, 'image/png');
});
test('frame decoder handles split frames and rejects oversize or compressed frames', () => {
  const decoder = new FrameDecoder(1024);
  const bytes = Buffer.concat([frame(Buffer.from('abc')), frame(Buffer.from('de'), 2)]);
  const out = [...decoder.push(bytes.subarray(0, 4)), ...decoder.push(bytes.subarray(4, 9)), ...decoder.push(bytes.subarray(9))];
  assert.deepEqual(out.map(item => [item.flags, Buffer.from(item.payload).toString()]), [[0, 'abc'], [2, 'de']]);
  assert.throws(() => [...new FrameDecoder(2).push(frame(Buffer.from('abc')))], { code: 'INVALID_RESPONSE' });
  assert.throws(() => [...new FrameDecoder(10).push(frame(Buffer.from('a'), 1))], { code: 'INVALID_RESPONSE' });
  assert.equal(classifyEndStream(Buffer.from('{}')), undefined);
  const classify = error => classifyEndStream(Buffer.from(JSON.stringify({ error }))).code;
  assert.equal(classify({ code: 'invalid_argument', message: 'Context window exceeded' }), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(classify({ code: 'internal', message: 'ERROR_MAX_TOKENS' }), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(classify({ code: 'resource_exhausted', message: 'Account usage limit reached' }), 'QUOTA');
  assert.equal(classifyEndStream(Buffer.from(JSON.stringify({ error: { code: 'unauthenticated', message: 'no' } }))).code, 'INVALID_CREDENTIAL');
  assert.equal(classifyEndStream(Buffer.from(JSON.stringify({ error: { code: 'unauthenticated', message: 'no' } }))).reauth, true);
  assert.equal(classifyEndStream(Buffer.from(JSON.stringify({ error: { code: 'permission_denied', message: 'no' } }))).code, 'AUTH');
});
