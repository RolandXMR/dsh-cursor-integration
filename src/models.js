import * as proto from './vendor/cursor-proto.js';
import { PATHS, failure } from './options.js';
import { UNIMPLEMENTED, unary } from './wire.js';

/** Variant parameters that select reasoning depth rather than a distinct model lane (OMP `CURSOR_REASONING_PARAMETER_IDS`). */
const REASONING_PARAMETERS = new Set(['effort', 'reasoning', 'reasoning_effort', 'thinking', 'thinking_effort']);
const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_NAMES = { off: 'Off', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

const slug = value => String(value).toLowerCase().replace(/[^a-z0-9.]+/gu, '-').replace(/^-+|-+$/gu, '');
const text = value => (typeof value === 'string' ? value.trim() : '');
const CURSOR_MULTIMODAL_ID_PATTERN = /claude|gemini|gpt-|codex/iu;
const CURSOR_GROK_4_MULTIMODAL_ID_PATTERN = /^cursor-grok-4(?:[.:_-]|$)/iu;
const CURSOR_COMPOSER_25_MULTIMODAL_ID_PATTERN = /^composer-2[.]5(?:[.:_-]|$)/iu;
const CURSOR_KIMI_K3_MULTIMODAL_ID_PATTERN = /(?:^|[/._-])kimi[-_.]?k3(?:[-_.]|$)/iu;

/** Use Cursor's explicit supportsImages flag when present; otherwise infer only verified multimodal families. */
function cursorModelSupportsImages(id, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  const value = text(id);
  return Boolean(value) && (CURSOR_MULTIMODAL_ID_PATTERN.test(value)
    || CURSOR_GROK_4_MULTIMODAL_ID_PATTERN.test(value)
    || CURSOR_COMPOSER_25_MULTIMODAL_ID_PATTERN.test(value)
    || CURSOR_KIMI_K3_MULTIMODAL_ID_PATTERN.test(value));
}

/** Map one variant's reasoning parameters onto an adapter-owned effort id. */
function variantEffort(parameters) {
  const thinking = parameters.find(parameter => parameter.id === 'thinking')?.value.toLowerCase();
  const raw = parameters.find(parameter => REASONING_PARAMETERS.has(parameter.id) && parameter.id !== 'thinking')?.value;
  if (raw !== undefined) {
    const normalized = raw.toLowerCase().replace(/[_\s]+/gu, '-');
    if (['none', 'off', 'disabled'].includes(normalized)) return 'off';
    return normalized === 'extra-high' ? 'xhigh' : slug(normalized) || undefined;
  }
  if (thinking === 'false' || thinking === 'off' || thinking === 'none') return 'off';
  if (thinking === 'true') return 'on';
  return undefined;
}

function blocked(details, variant) {
  for (const parameter of variant.parameterValues ?? []) {
    const definition = details.parameterDefinitions?.find(candidate => candidate.id === parameter.id);
    const values = [...(definition?.parameterType?.booleanParameter?.values ?? []), ...(definition?.parameterType?.enumParameter?.values ?? [])];
    if (values.find(candidate => candidate.value === parameter.value)?.blockedByAdminAllowlist === true) return true;
  }
  return false;
}

/** Cursor's per-variant `context` parameter selects the capacity a request actually uses (e.g. "272k", "1m"). */
function contextParameterTokens(value) {
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/iu.exec(text(value));
  if (!match) return undefined;
  const unit = match[2].toLowerCase();
  const tokens = Math.round(Number(match[1]) * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1));
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

const effortRank = id => { const index = EFFORT_ORDER.indexOf(id); return index < 0 ? EFFORT_ORDER.length : index; };

/**
 * Collapse Cursor's rich `AvailableModels` roster into DSH models: one DSH model per
 * (base model, non-reasoning parameters, MAX mode) lane, reasoning variants as DSH efforts.
 */
export function richCatalog(available, defaultModel) {
  const models = []; const claimed = new Set();
  for (const details of available.models ?? []) {
    const baseId = text(details.name);
    if (!baseId || details.supportsAgent === false || details.isChatOnly === true) continue;
    // Privacy mode is always on; retention-required models would reject every request.
    if (details.requiresDataRetention === true || details.isHidden === true || details.onlySupportsCmdK === true) continue;
    const baseName = text(details.clientDisplayName) || text(details.serverModelName) || baseId;
    const variants = [];
    const seen = new Set();
    const raw = details.variants?.length ? details.variants : [undefined];
    for (const [index, variant] of raw.entries()) {
      if (variant && blocked(details, variant)) continue;
      const parameters = (variant?.parameterValues ?? []).map(parameter => ({ id: text(parameter.id), value: text(parameter.value) })).filter(parameter => parameter.id);
      const signature = `${JSON.stringify(parameters)}\0${variant?.isMaxMode === true}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      const suffix = parameters.map(parameter => `${parameter.id}=${parameter.value}`).join(',');
      variants.push({
        parameters, variant, effort: variantEffort(parameters),
        detailsId: text(variant?.legacySlug) || text(variant?.variantStringRepresentation) || (suffix ? `${baseId}@${suffix}` : (variant ? `${baseId}@variant-${index + 1}` : baseId)),
      });
    }
    if (!variants.length) continue;
    const rank = entry => (entry.variant?.isDefaultNonMaxConfig ? 0 : entry.variant?.isDefaultMaxConfig ? 1 : 2);
    const defaults = new Map();
    for (const entry of variants.toSorted((a, b) => rank(a) - rank(b))) {
      for (const parameter of entry.parameters) if (!REASONING_PARAMETERS.has(parameter.id) && !defaults.has(parameter.id)) defaults.set(parameter.id, parameter.value);
    }
    const lanes = new Map();
    for (const entry of variants) {
      const dimensions = entry.parameters.filter(parameter => !REASONING_PARAMETERS.has(parameter.id));
      const key = JSON.stringify([dimensions, entry.variant?.isMaxMode === true]);
      if (!lanes.has(key)) lanes.set(key, { dimensions, maxMode: entry.variant?.isMaxMode === true, entries: [] });
      lanes.get(key).entries.push(entry);
    }
    const onlyMax = [...lanes.values()].every(lane => lane.maxMode);
    const supportsImages = cursorModelSupportsImages(baseId, details.supportsImages);
    for (const lane of lanes.values()) {
      const suffixes = [];
      const labels = [];
      for (const parameter of lane.dimensions) {
        // Boolean lanes are named by their `true` side regardless of variant order (OMP `cursorLaneId`).
        if (parameter.value === 'false') continue;
        if (parameter.value === 'true') { suffixes.push(slug(parameter.id)); labels.push(slug(parameter.id).replace(/-/gu, ' ')); continue; }
        if (parameter.value === defaults.get(parameter.id)) continue;
        const suffix = parameter.id === 'context' ? slug(parameter.value) : `${slug(parameter.id)}-${slug(parameter.value)}`;
        suffixes.push(suffix);
        // MAX lanes are named like TRAE's "<model> Max": the MAX context size stays in metadata, not the name.
        if (!(lane.maxMode && parameter.id === 'context')) labels.push(suffix.replace(/-/gu, ' '));
      }
      if (lane.maxMode && !onlyMax) suffixes.push('max-mode');
      const parts = [baseId, ...suffixes.filter(Boolean)];
      let id = parts.join('-');
      for (let n = 2; claimed.has(id); n++) id = `${parts.join('-')}-${n}`;
      claimed.add(id);
      const baseLabel = labels.length ? `${baseName} (${labels.join(', ')})` : baseName;
      const routes = {}; const efforts = [];
      for (const entry of lane.entries) {
        const effort = entry.effort ?? '';
        if (routes[effort]) continue;
        routes[effort] = { modelId: baseId, detailsId: entry.detailsId, parameters: entry.parameters, maxMode: lane.maxMode };
        if (effort) efforts.push(effort);
      }
      efforts.sort((a, b) => effortRank(a) - effortRank(b));
      const preferred = lane.entries.find(entry => (lane.maxMode ? entry.variant?.isDefaultMaxConfig : entry.variant?.isDefaultNonMaxConfig)) ?? lane.entries[0];
      // A model-level limit can describe MAX capacity even for a non-MAX lane; the lane's explicit
      // context parameter is what the request sends, so it wins over the model-level fields.
      const laneContext = contextParameterTokens(lane.dimensions.find(parameter => parameter.id === 'context')?.value);
      const context = laneContext ?? (lane.maxMode ? details.contextTokenLimitForMaxMode ?? details.contextTokenLimit : details.contextTokenLimit);
      const defaultSlug = text(defaultModel?.modelId);
      models.push({
        id, name: lane.maxMode ? `${baseLabel} Max` : baseLabel,
        ...(text(details.tagline) ? { description: text(details.tagline).slice(0, 300) } : {}),
        supportsImages,
        ...(Number.isSafeInteger(context) && context > 0 ? { contextWindow: context } : {}),
        efforts, ...(preferred?.effort && efforts.includes(preferred.effort) ? { defaultEffort: preferred.effort } : {}),
        routes, isDefault: Boolean(defaultSlug) && lane.entries.some(entry => entry.detailsId === defaultSlug || baseId === defaultSlug) && lane.maxMode === Boolean(defaultModel?.maxMode),
      });
    }
  }
  return models;
}

/** `GetUsableModels` fallback: account-usable slugs without parameter axes. */
export function legacyCatalog(usable, defaultModel) {
  const models = []; const seen = new Set();
  for (const details of usable?.models ?? []) {
    const id = text(details.modelId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id, name: text(details.displayName) || text(details.displayModelId) || id, efforts: [],
      supportsImages: cursorModelSupportsImages(id, details.supportsImages),
      routes: { '': { modelId: id, detailsId: id, parameters: [], maxMode: details.maxMode === true } },
      isDefault: text(defaultModel?.modelId) === id,
    });
  }
  return models;
}

function sortCatalog(models) {
  return models.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Join Cursor's three account-scoped model RPCs (OMP discovery semantics):
 * - `AvailableModels` is authoritative; only a 404 (unimplemented) or an empty roster falls back to the legacy list.
 * - A transient `AvailableModels` failure returns `null`, so a complete cached catalog is not replaced by a partial one.
 */
export async function discoverModels(options, accessToken, { fetchImpl = fetch, signal } = {}) {
  const call = (path, req, reqSchema, resSchema, timeoutMs) => unary(options, accessToken, path, reqSchema, req, resSchema, { fetchImpl, signal, timeoutMs });
  const [usable, available, defaults] = await Promise.all([
    call(PATHS.usableModels, { customModelIds: [] }, proto.GetUsableModelsRequestSchema, proto.GetUsableModelsResponseSchema),
    call(PATHS.availableModels, { includeLongContextModels: true, useModelParameters: true, doNotUseMarkdown: true, useCloudAgentEffortModes: true }, proto.AvailableModelsRequestSchema, proto.AvailableModelsResponseSchema),
    call(PATHS.defaultModel, {}, proto.GetDefaultModelForCliRequestSchema, proto.GetDefaultModelForCliResponseSchema),
  ]);
  const usableValue = usable === UNIMPLEMENTED ? null : usable;
  const defaultModel = defaults && defaults !== UNIMPLEMENTED ? defaults.model : undefined;
  if (usableValue === null && (available === null || available === UNIMPLEMENTED)) return null;
  const legacy = legacyCatalog(usableValue, defaultModel);
  if (available === UNIMPLEMENTED || (available && !available.models?.length)) return sortCatalog(legacy);
  if (available === null) return null;
  const rich = richCatalog(available, defaultModel);
  // Retain usable slugs the rich roster does not describe, so schema drift cannot hide a model.
  const represented = new Set(rich.flatMap(model => [model.id, ...Object.values(model.routes).flatMap(route => [route.modelId, route.detailsId])]));
  for (const model of available.models ?? []) {
    // The authoritative roster may intentionally exclude a hidden or blocked model.
    // Do not reintroduce its base id through the legacy discovery response.
    represented.add(text(model.name));
    for (const alias of [...(model.legacySlugs ?? []), ...(model.idAliases ?? [])]) represented.add(alias);
  }
  return sortCatalog([...rich, ...legacy.filter(model => !represented.has(model.id))]);
}

export function resolveRoute(model, effort) {
  if (!model) throw failure('Unknown Cursor model. Refresh models in Settings → Cursor.', 'UNKNOWN_MODEL');
  if (effort !== undefined && effort !== null && effort !== '') {
    const route = model.routes[effort];
    if (!route) throw failure(`Cursor model ${model.id} does not offer reasoning effort "${effort}".`, 'UNSUPPORTED_REASONING_EFFORT');
    return route;
  }
  return model.routes[model.defaultEffort ?? ''] ?? model.routes[''] ?? Object.values(model.routes)[0];
}

export const effortName = id => EFFORT_NAMES[id] ?? (id === 'on' ? 'On' : id);
