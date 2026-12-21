import { createHash, randomUUID } from 'node:crypto';
import { create, encodeJsonValue, toBinary } from './vendor/protobuf.js';
import * as proto from './vendor/cursor-proto.js';
import { failure } from './options.js';
import { imageBase64, imageHandleText, offloadedImageText, validateImageBlock } from './images.js';

/** MCP provider namespace for DSH tools inside Cursor's dynamic-tool channel. */
export const TOOL_NAMESPACE = 'dsh';
/** Only MCP calls (and Cursor's own MCP catalog lookup) are allowed; DSH executes every tool. */
export const ALLOWED_TOOLS = 'mcp_tool_call,get_mcp_tools_tool_call';
const MAX_TOOL_RULE_CHARS = 1200;

/**
 * Cursor-safe tool-call id. Ids that are already safe pass through; any id that needs rewriting
 * (unsafe characters or over 64 characters) gets a hash suffix, so two distinct ids never collide.
 */
export function normalizeCallId(id) {
  const raw = String(id);
  const safe = raw.replace(/[^a-zA-Z0-9_-]/gu, '_');
  if (safe === raw && raw.length > 0 && raw.length <= 64) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${safe.slice(0, 47) || 'call'}_${hash}`;
}

function storeBlob(blobs, data) {
  const id = createHash('sha256').update(data).digest();
  blobs.set(id.toString('hex'), data);
  return new Uint8Array(id);
}
const storeJson = (blobs, value) => storeBlob(blobs, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));

/** Plain text of a DSH content list. Image blocks become stable handles when no bytes are attached. */
function blocksText(content) {
  const parts = [];
  for (const block of content ?? []) {
    if (block.type === 'text') { if (block.text) parts.push(block.text); }
    else if (block.type === 'image') {
      validateImageBlock(block);
      parts.push(block.offloaded === true ? offloadedImageText(block.attachment) : imageHandleText(block.attachment));
    } else if (block.type === 'file') parts.push(`[File attachment not sent: ${block.attachment?.name ?? block.name ?? 'file'}]`);
  }
  return parts.join('\n');
}

function hasImages(content) {
  return (content ?? []).some(block => block?.type === 'image');
}

function userMessageText(content, images) {
  const parts = [];
  for (const block of content ?? []) {
    if (block.type === 'text') { if (block.text) parts.push(block.text); }
    else if (block.type === 'image') {
      validateImageBlock(block);
      if (block.offloaded === true) parts.push(offloadedImageText(block.attachment));
      else if (!images?.get(block.attachment.attachmentId)) parts.push(imageHandleText(block.attachment));
    } else if (block.type === 'file') parts.push(`[File attachment not sent: ${block.attachment?.name ?? block.name ?? 'file'}]`);
  }
  return parts.join('\n');
}

function assertImagesResolved(messages, images) {
  for (const message of messages) for (const block of message.content ?? []) {
    if (block?.type !== 'image') continue;
    validateImageBlock(block);
    if (block.offloaded !== true && !images?.get(block.attachment.attachmentId)) {
      throw failure('Cursor image attachment data is missing; image input requires the DSH attachment service.', 'UNSUPPORTED_CONTENT');
    }
  }
}

function rootPromptContent(content, images) {
  const parts = [];
  for (const block of content ?? []) {
    if (block.type === 'text') { const value = block.text.trim(); if (value) parts.push({ type: 'text', text: value }); }
    else if (block.type === 'image') {
      validateImageBlock(block);
      if (block.offloaded === true) { parts.push({ type: 'text', text: offloadedImageText(block.attachment) }); continue; }
      const version = images?.get(block.attachment.attachmentId);
      if (!version) { parts.push({ type: 'text', text: imageHandleText(block.attachment) }); continue; }
      parts.push({ type: 'image', image: imageBase64(version), mediaType: version.mediaType });
    } else if (block.type === 'file') {
      parts.push({ type: 'text', text: `[File attachment not sent: ${block.attachment?.name ?? block.name ?? 'file'}]` });
    }
  }
  return parts;
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { const value = JSON.parse(raw || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : { value }; }
  catch { return { _raw: String(raw) }; }
}

function jsonSafe(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => jsonSafe(item, seen) ?? null);
    const out = {};
    for (const [key, item] of Object.entries(value)) { const safe = jsonSafe(item, seen); if (safe !== undefined) out[key] = safe; }
    return out;
  } finally { seen.delete(value); }
}

function systemTexts(options) {
  const texts = [];
  if (typeof options.system === 'string' && options.system.trim()) texts.push(options.system);
  const first = options.messages[0];
  if (first?.role === 'system') { const value = blocksText(first.content); if (value.trim()) texts.push(value); }
  return texts;
}

function toolDefinitions(tools = []) {
  return tools.map(tool => create(proto.McpToolDefinitionSchema, {
    name: tool.name, toolName: tool.name, providerIdentifier: TOOL_NAMESPACE, description: tool.description ?? '',
    inputSchema: encodeJsonValue(jsonSafe(tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} }) ?? {}),
  }));
}

function toolsRule(tools = []) {
  if (!tools.length) return undefined;
  const lines = tools.map(tool => {
    const schema = JSON.stringify(jsonSafe(tool.parameters ?? {}));
    const summary = (tool.description ?? '').split('\n')[0].trim();
    return `- \`${tool.name}\`${summary ? ` — ${summary}` : ''}\n  arguments: ${schema.length > MAX_TOOL_RULE_CHARS ? `${schema.slice(0, MAX_TOOL_RULE_CHARS)}…` : schema}`;
  });
  return [
    `Tools in the \`${TOOL_NAMESPACE}\` dynamic namespace are executed by the DeepSeek Harness host (with its own approvals). Invoke them directly via \`CallDynamicTool\` (\`namespace: "${TOOL_NAMESPACE}"\`, \`toolName\`, \`arguments\`); call \`GetDynamicTools\` only when you need a tool's full documentation.`,
    'Native Cursor file, shell, search and browser tools are unavailable in this session; use these tools instead.',
    'Use the logged results of completed tool calls when continuing from history. Call tools only for work that is still needed.',
    '',
    ...lines,
  ].join('\n');
}

function requestRules(options, toolRule = toolsRule(options.tools)) {
  const rule = toolRule;
  return [...systemTexts(options), ...(rule ? [rule] : [])].filter(text => text.trim()).map((content, index) => create(proto.CursorRuleSchema, {
    fullPath: `/dsh/system-prompt/${index}.mdc`, content, source: proto.CursorRuleSource.USER,
    type: create(proto.CursorRuleTypeSchema, { type: { case: 'global', value: create(proto.CursorRuleTypeGlobalSchema, {}) } }),
  }));
}

const isTurnStart = message => message.role === 'user' || message.role === 'developer';
const isStepContext = message => message.role === 'developer' || message.source?.kind === 'time-context';
/** Only task and checkpoint messages open Cursor turns. Step context remains in the root history. */
const opensTurn = message => message.role === 'user' && !isStepContext(message) && blocksText(message.content).trim().length > 0;

/** Index of the user message that becomes the run's action, or -1 for a resume over the whole history. */
function promptIndex(messages) {
  let index = messages.length - 1;
  while (index >= 0 && isStepContext(messages[index])) index--;
  return index >= 0 && opensTurn(messages[index]) ? index : -1;
}

/** Cursor sends the last message as the run's user message; developer context after the prompt moves ahead of it. */
export function orderedHistory(messages) {
  const start = messages[0]?.role === 'system' ? 1 : 0;
  const body = messages.slice(start).filter(message => message.role !== 'system');
  const index = promptIndex(body);
  if (index < 0) return { history: body, prompt: undefined };
  return { history: [...body.slice(0, index), ...body.slice(index + 1)], prompt: body[index] };
}

function mcpResultText(message) {
  return blocksText(message.content) || '(empty result)';
}

function mcpTextItem(text) {
  return create(proto.McpToolResultContentItemSchema, { content: { case: 'text', value: create(proto.McpTextContentSchema, { text }) } });
}

function mcpSuccess(textValue) {
  return create(proto.McpSuccessSchema, { content: [mcpTextItem(textValue)], isError: false });
}

function mcpContentItems(message, images) {
  const items = [];
  for (const block of message.content ?? []) {
    if (block?.type === 'text') { if (block.text) items.push(mcpTextItem(block.text)); }
    else if (block?.type === 'image') {
      validateImageBlock(block);
      if (block.offloaded === true) { items.push(mcpTextItem(offloadedImageText(block.attachment))); continue; }
      const version = images?.get(block.attachment.attachmentId);
      if (!version) throw failure('Cursor image attachment data is missing for a tool result.', 'UNSUPPORTED_CONTENT');
      items.push(mcpTextItem(imageHandleText(block.attachment)));
      items.push(create(proto.McpToolResultContentItemSchema, { content: { case: 'image', value: create(proto.McpImageContentSchema, { data: version.data, mimeType: version.mediaType }) } }));
    } else if (block?.type === 'file') {
      items.push(mcpTextItem(`[File attachment not sent: ${block.attachment?.name ?? block.name ?? 'file'}]`));
    }
  }
  if (!items.length) items.push(mcpTextItem('(empty result)'));
  return items;
}

/** Typed MCP exec reply for a logged DSH tool result. */
export function mcpResultFromToolMessage(message, images) {
  const value = mcpResultText(message);
  if (message.isError) return create(proto.McpResultSchema, { result: { case: 'error', value: create(proto.McpErrorSchema, { error: value }) } });
  const success = (message.content ?? []).some(block => block?.type === 'image')
    ? create(proto.McpSuccessSchema, { content: mcpContentItems(message, images), isError: false })
    : mcpSuccess(value);
  return create(proto.McpResultSchema, { result: { case: 'success', value: success } });
}

function rootPromptEntries(history, blobs, images) {
  const issued = new Set();
  const entries = [];
  for (const message of history) {
    if (isTurnStart(message)) {
      if (!hasImages(message.content)) {
        const value = blocksText(message.content).trim();
        if (value) entries.push(storeJson(blobs, { role: 'user', content: [{ type: 'text', text: value }] }));
      } else {
        const content = rootPromptContent(message.content, images);
        if (content.length) entries.push(storeJson(blobs, { role: 'user', content }));
      }
    } else if (message.role === 'assistant') {
      const content = [];
      for (const block of message.content ?? []) {
        if (block.type === 'text' && block.text) content.push({ type: 'text', text: block.text });
        else if (block.type === 'tool-call') {
          issued.add(block.id);
          content.push({ type: 'tool-call', toolCallId: normalizeCallId(block.id), toolName: 'CallDynamicTool',
            args: { namespace: TOOL_NAMESPACE, toolName: block.name, arguments: jsonSafe(parseArguments(block.arguments)) ?? {} } });
        }
      }
      if (content.length) entries.push(storeJson(blobs, { role: 'assistant', content }));
    } else if (message.role === 'tool') {
      if (!issued.has(message.toolCallId)) {
        entries.push(storeJson(blobs, { role: 'assistant', content: [{ type: 'text', text: `${message.isError ? '[Tool Error]' : '[Tool Result]'}\n${mcpResultText(message)}` }] }));
        continue;
      }
      entries.push(storeJson(blobs, { role: 'tool', id: normalizeCallId(message.toolCallId), content: [{
        type: 'tool-result', toolName: 'CallDynamicTool', toolCallId: normalizeCallId(message.toolCallId),
        result: mcpResultText(message), ...(message.isError ? { isError: true } : {}),
      }] }));
    }
  }
  return entries;
}

function toolCallStep(block, result, images) {
  const id = normalizeCallId(block.id);
  const args = {};
  for (const [key, value] of Object.entries(jsonSafe(parseArguments(block.arguments)) ?? {})) args[key] = encodeJsonValue(value);
  const success = result && !result.isError
    ? (result.content ?? []).some(item => item?.type === 'image')
      ? create(proto.McpSuccessSchema, { content: mcpContentItems(result, images), isError: false })
      : mcpSuccess(mcpResultText(result))
    : undefined;
  const mcpResult = result && create(proto.McpToolResultSchema, result.isError
    ? { result: { case: 'error', value: create(proto.McpToolErrorSchema, { error: mcpResultText(result) }) } }
    : { result: { case: 'success', value: success } });
  return create(proto.ConversationStepSchema, { message: { case: 'toolCall', value: create(proto.ToolCallSchema, {
    toolCallId: id,
    tool: { case: 'mcpToolCall', value: create(proto.McpToolCallSchema, {
      args: create(proto.McpArgsSchema, { name: block.name, toolName: block.name, toolCallId: id, providerIdentifier: TOOL_NAMESPACE, args }),
      ...(mcpResult ? { result: mcpResult } : {}),
    }) },
  }) } });
}

function conversationTurns(history, blobs, images) {
  const results = new Map(history.filter(message => message.role === 'tool').map(message => [message.toolCallId, message]));
  const turns = [];
  for (let i = 0; i < history.length;) {
    if (!opensTurn(history[i])) { i++; continue; }
    const text = userMessageText(history[i].content, images).trim();
    if (text.length === 0 && !hasImages(history[i].content)) { i++; continue; }
    const turnIndex = turns.length;
    const content = history[i].content;
    i++;
    const imageSeed = (content ?? []).filter(block => block?.type === 'image')
      .map(block => `${block.attachment?.attachmentId ?? ''}:${block.offloaded === true ? 'off' : 'on'}`).join(',');
    const seed = `u:${turnIndex}:${text}${imageSeed ? `:${imageSeed}` : ''}`;
    const userMessage = createCursorUserMessage(content, text, deterministicId(seed), images);
    const steps = [];
    const push = step => steps.push(storeBlob(blobs, toBinary(proto.ConversationStepSchema, step)));
    for (; i < history.length && !opensTurn(history[i]); i++) {
      const message = history[i];
      if (message.role !== 'assistant') continue;
      for (const block of message.content ?? []) {
        if (block.type === 'text' && block.text) push(create(proto.ConversationStepSchema, { message: { case: 'assistantMessage', value: create(proto.AssistantMessageSchema, { text: block.text }) } }));
        else if (block.type === 'tool-call') push(toolCallStep(block, results.get(block.id), images));
      }
    }
    const turn = create(proto.ConversationTurnStructureSchema, { turn: { case: 'agentConversationTurn', value: create(proto.AgentConversationTurnStructureSchema, {
      userMessage: storeBlob(blobs, toBinary(proto.UserMessageSchema, userMessage)), steps,
    }) } });
    turns.push(storeBlob(blobs, toBinary(proto.ConversationTurnStructureSchema, turn)));
  }
  return turns;
}

function createCursorUserMessage(content, text, messageId, images) {
  const selectedImages = [];
  for (const block of content ?? []) {
    if (block?.type !== 'image') continue;
    validateImageBlock(block);
    if (block.offloaded === true) continue;
    const version = images?.get(block.attachment.attachmentId);
    if (!version) continue;
    selectedImages.push(create(proto.SelectedImageSchema, {
      uuid: randomUUID(),
      mimeType: version.mediaType,
      dimension: create(proto.SelectedImage_DimensionSchema, { width: version.width, height: version.height }),
      dataOrBlobId: { case: 'data', value: version.data },
    }));
  }
  return create(proto.UserMessageSchema, {
    text,
    messageId,
    ...(selectedImages.length ? { selectedContext: create(proto.SelectedContextSchema, { selectedImages }) } : {}),
  });
}

function deterministicId(seed) {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function validateContent(messages) {
  for (const message of messages) for (const block of message.content ?? []) {
    if (!['text', 'reasoning', 'tool-call', 'tool-addition', 'tool-removal', 'image', 'file'].includes(block?.type)) {
      throw failure(`Cursor bridge cannot send ${block?.type} content.`, 'UNSUPPORTED_CONTENT');
    }
    if (block?.type === 'image') validateImageBlock(block);
  }
}

/**
 * Shape DSH's capped native call (compaction, Timeline report) for Cursor. The response must never
 * hand off a tool call, so the DSH tool catalog is dropped (the historical tool calls stay in the
 * replayed transcript). Cursor has no native output cap, so the requested maxTokens is added as
 * guidance to DSH's own final instruction; the adapter verifies the cap against reported usage.
 */
export function cappedRequest(options) {
  const capHint = Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0
    ? ` Keep your whole output, reasoning included, well under ${options.maxTokens} tokens.`
    : '';
  if (!capHint) return { ...options, tools: undefined };
  const messages = options.messages.map((message, index) => {
    if (index !== options.messages.length - 1 || message.role !== 'user' || !Array.isArray(message.content)) return message;
    let lastText = -1;
    message.content.forEach((block, i) => { if (block?.type === 'text' && typeof block.text === 'string') lastText = i; });
    if (lastText < 0) return message;
    return { ...message, content: message.content.map((block, i) => (i === lastText ? { ...block, text: `${block.text}${capHint}` } : block)) };
  });
  return { ...options, tools: undefined, messages };
}

/**
 * Build one `AgentRunRequest` from the logged DSH request. History always comes from DSH's
 * messages (the session log is the source of truth); no Cursor-side checkpoint is reused.
 */
export function buildRunRequest(options, route, { conversationId = randomUUID(), blobs = new Map(), images } = {}) {
  validateContent(options.messages);
  assertImagesResolved(options.messages, images);
  const system = systemTexts(options);
  const systemIds = (system.length ? system : ['You are a helpful assistant.'])
    .map(content => storeJson(blobs, { role: 'system', content }));
  const { history, prompt } = orderedHistory(options.messages);
  const root = [...systemIds, ...rootPromptEntries(history, blobs, images)];
  // With history, the server does not rebuild `<rules>` from requestContext; carry it after the system entries.
  const toolRule = toolsRule(options.tools);
  const rules = requestRules(options, toolRule);
  if (root.length > systemIds.length && toolRule) {
    // System instructions are already present in systemIds; duplicating them here
    // makes the actual context larger than the DSH request being measured.
    root.splice(systemIds.length, 0, storeJson(blobs, { role: 'user', content: `<rules>\n${toolRule}\n</rules>` }));
  }
  const conversationState = create(proto.ConversationStateStructureSchema, { rootPromptMessagesJson: root, turns: conversationTurns(history, blobs, images) });
  const promptText = prompt ? userMessageText(prompt.content, images).trim() : '';
  const promptHasImages = prompt ? (prompt.content ?? []).some(block => block?.type === 'image' && block.offloaded !== true && images?.get(block.attachment.attachmentId)) : false;
  const action = create(proto.ConversationActionSchema, { action: prompt && (promptText || promptHasImages)
    ? { case: 'userMessageAction', value: create(proto.UserMessageActionSchema, { userMessage: createCursorUserMessage(prompt.content, promptText, randomUUID(), images) }) }
    : { case: 'resumeAction', value: create(proto.ResumeActionSchema, {}) } });
  if (!promptText && !promptHasImages && !history.length) throw failure('Cursor request has no user message.', 'INVALID_REQUEST');
  const modelDetails = create(proto.ModelDetailsSchema, { modelId: route.detailsId, displayModelId: route.detailsId, displayName: route.detailsId, ...(route.maxMode ? { maxMode: true } : {}) });
  const requestedModel = create(proto.RequestedModelSchema, { modelId: route.modelId, maxMode: route.maxMode === true,
    parameters: route.parameters.map(parameter => create(proto.RequestedModel_ModelParameterbytesSchema, parameter)) });
  const runRequest = create(proto.AgentRunRequestSchema, { conversationState, action, modelDetails, requestedModel, conversationId });
  const schemas = new Map((options.tools ?? []).map(tool => [tool.name, tool.parameters]));
  return { runRequest, blobs, rules, tools: toolDefinitions(options.tools), schemas };
}
