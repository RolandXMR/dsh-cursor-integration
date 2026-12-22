const metricsKey = 'cursorResponseMetrics';

const count = value => Number.isSafeInteger(value) && value >= 0;

/** A provider-reported context sample; anything else is treated as absent. */
function readContext(value) {
  if (count(value?.used) && count(value?.size) && value.size > 0) return { used: value.used, size: value.size };
}

function allocatePromptBuckets(usage, used) {
  const buckets = [
    { total: usage.inputTokens },
    { total: usage.cacheReadTokens ?? 0 },
    { total: usage.cacheWriteTokens ?? 0 },
  ];
  const prompt = buckets.reduce((sum, bucket) => sum + bucket.total, 0);
  if (!count(prompt) || prompt === 0 || !count(used) || used <= 0 || used > prompt) return undefined;
  const exact = buckets.map(bucket => bucket.total * used / prompt);
  const alloc = exact.map((value, index) => Math.min(buckets[index].total, Math.floor(value)));
  let remainder = used - alloc.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({
    index, fraction: value - Math.floor(value), capacity: buckets[index].total - alloc[index],
  })).filter(item => item.capacity > 0).sort((left, right) => right.fraction - left.fraction);
  for (const item of order) {
    if (remainder <= 0) break;
    alloc[item.index] += 1; remainder -= 1;
  }
  if (remainder !== 0) return undefined;
  return { inputTokens: alloc[0], cacheReadTokens: alloc[1], cacheWriteTokens: alloc[2] };
}

/**
 * Split one multi-step Cursor turn into the provider-reported context sample DSH can use to
 * anchor contextPressure and the remainder withheld in cursorResponseMetrics. The sample
 * keeps the turn's cache buckets proportional, so the usage pill still sums to the turn total;
 * when Cursor omits its cache counter the sample claims uncached input alone.
 */
export function splitContextUsage(usage, context) {
  if (!usage || !context) return undefined;
  if (usage.cacheReadTokens === undefined) {
    // Cursor left the cache counter out, so the cache buckets cannot be split honestly.
    // Claim only uncached input for the sample; the withheld remainder still adds up.
    if (!count(usage.inputTokens) || !count(context.used) || context.used <= 0 || context.used > usage.inputTokens) return undefined;
    return {
      sample: { inputTokens: context.used, outputTokens: 0 },
      withheld: { inputTokens: usage.inputTokens - context.used, outputTokens: usage.outputTokens,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0 },
    };
  }
  const buckets = allocatePromptBuckets(usage, context.used);
  if (!buckets) return undefined;
  const sample = { ...buckets, outputTokens: 0 };
  const withheld = {
    inputTokens: usage.inputTokens - buckets.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: (usage.cacheReadTokens ?? 0) - buckets.cacheReadTokens,
    cacheWriteTokens: (usage.cacheWriteTokens ?? 0) - buckets.cacheWriteTokens,
  };
  return { sample, withheld };
}

export function metricsReplayState(usage, context, unknownCacheInput = 0) {
  if (!usage && !context && unknownCacheInput === 0) return;
  const turn = usage ? (() => {
    const input = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    return {
      input, output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens ?? null,
      cacheWrite: usage.cacheWriteTokens ?? 0,
    };
  })() : undefined;
  return {
    response: {
      [metricsKey]: {
        ...(turn ? { turn } : {}),
        ...(context ? { context } : {}),
        ...(unknownCacheInput > 0 ? { unknownCacheInput } : {}),
      },
    },
  };
}

/** Add the sample a settled attempt never recorded to the totals its finish withheld. */
function mergeTurn(withheld, usage) {
  const sampleInput = usage ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0;
  const withheldCache = withheld ? withheld.cacheRead : 0;
  const sampleCache = usage ? usage.cacheReadTokens : 0;
  return {
    input: (withheld?.input ?? 0) + sampleInput,
    output: (withheld?.output ?? 0) + (usage?.outputTokens ?? 0),
    // A cache counter missing on either half makes the split unknown, not zero.
    cacheRead: withheldCache === null || sampleCache === undefined ? null : (withheldCache ?? 0) + sampleCache,
    cacheWrite: (withheld?.cacheWrite ?? 0) + (usage?.cacheWriteTokens ?? 0),
  };
}

/**
 * Recover one settled attempt. DSH commits an errored or abandoned attempt as `assistant/attempt`,
 * which carries neither `usage` nor `source.replayState` on the record itself, so the only durable
 * copy of what that attempt paid is the frame stream. Only Cursor writes `cursorResponseMetrics`,
 * so that key identifies the attempt as ours.
 */
function attemptSample(event) {
  const stream = Array.isArray(event?.data?.stream) ? event.data.stream : [];
  let usage; let withheld; let context;
  for (const frame of stream) {
    const chunk = frame?.type === 'chunk' ? frame.chunk : undefined;
    if (chunk?.type === 'usage') usage = chunk.usage;
    else if (chunk?.type === 'finish') {
      const replay = chunk.replayState?.response?.[metricsKey];
      if (replay) { withheld = replay.turn; context = replay.context; }
    }
  }
  if (!withheld && !context && !usage) return undefined;
  return { ...(withheld || usage ? { turn: mergeTurn(withheld, usage) } : {}), context };
}

/**
 * `null` means another provider wrote it; `undefined` means a Cursor message with nothing to add.
 * An interrupted message still settles its attempt's withheld totals, and DSH records the sample
 * it reached, so skipping it would drop that half of the turn.
 */
function messageSample(event) {
  if (event.type !== 'assistant/message') return undefined;
  const source = event.data?.message?.source;
  if (source?.provider !== 'cursor') return null;
  return source.replayState?.response?.[metricsKey];
}

const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0, unknownCacheInput: 0, context: null };
const schema = { parse(value) {
  if (![value?.input, value?.output, value?.cacheRead, value?.cacheWrite, value?.knownCacheInput, value?.unknownCacheInput].every(count)
      || value.cacheRead > value.knownCacheInput || value.knownCacheInput > value.input
      || value.cacheRead + value.cacheWrite > value.input
      || (value.context !== null && !readContext(value.context))) {
    throw new TypeError('Invalid cursor response metrics.');
  }
  return value;
} };

/** Only add totals that were withheld from the host's single-request usage slot. */
export const metricsProjection = {
  key: metricsKey,
  stateVersion: 4,
  stateSchema: schema,
  init: () => empty,
  apply(state, event) {
    if (event.type === 'compaction/end' || event.type === 'model/selection'
        || (event.type === 'request/context' && event.data?.provider !== 'cursor')) {
      return state.context ? { ...state, context: null } : state;
    }
    const sample = event.type === 'assistant/attempt' ? attemptSample(event) : messageSample(event);
    if (sample === null) return state.context ? { ...state, context: null } : state;
    if (!sample) return state;
    const turn = sample.turn;
    const unknown = sample?.unknownCacheInput ?? 0;
    if (!count(unknown) || !count(state.unknownCacheInput + unknown)) return state;
    let next = unknown > 0 ? { ...state, unknownCacheInput: state.unknownCacheInput + unknown } : state;
    const cacheWrite = turn?.cacheWrite ?? 0;
    if ([turn?.input, turn?.output].every(count)
        && (turn.cacheRead === null || (count(turn.cacheRead) && turn.cacheRead <= turn.input))
        && count(cacheWrite) && cacheWrite <= turn.input
        && (turn.cacheRead ?? 0) + cacheWrite <= turn.input
        && count(state.input + turn.input + state.output + turn.output)) {
      next = {
        ...next,
        input: state.input + turn.input,
        output: state.output + turn.output,
        cacheRead: state.cacheRead + (turn.cacheRead ?? 0),
        cacheWrite: state.cacheWrite + cacheWrite,
        knownCacheInput: state.knownCacheInput + (turn.cacheRead === null ? 0 : turn.input),
      };
    }
    const context = readContext(sample?.context);
    if (context && (context.used !== state.context?.used || context.size !== state.context?.size)) {
      next = { ...next, context };
    }
    return next;
  },
  wire: { viewSchema: schema, view: state => state, summary: false },
};
