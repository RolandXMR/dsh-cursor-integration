const metricsKey = 'cursorResponseMetrics';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function metricsReplayState(usage) {
  if (!usage) return;
  const input = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return {
    response: {
      [metricsKey]: { turn: {
        input, output: usage.outputTokens,
        cacheRead: usage.cacheReadTokens ?? null,
        cacheWrite: usage.cacheWriteTokens ?? 0,
      } },
    },
  };
}

const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0 };
const schema = { parse(value) {
  if (![value?.input, value?.output, value?.cacheRead, value?.cacheWrite, value?.knownCacheInput].every(count)
      || value.cacheRead > value.knownCacheInput || value.knownCacheInput > value.input
      || value.cacheRead + value.cacheWrite > value.input) {
    throw new TypeError('Invalid cursor response metrics.');
  }
  return value;
} };

/** Only add totals that were withheld from the host's single-request usage slot. */
export const metricsProjection = {
  key: metricsKey,
  stateVersion: 2,
  stateSchema: schema,
  init: () => empty,
  apply(state, event) {
    if (event.type !== 'assistant/message' || event.data.interrupted) return state;
    const source = event.data.message?.source;
    if (source?.provider !== 'cursor') return state;
    const sample = source.replayState?.response?.[metricsKey];
    const turn = sample?.turn;
    const cacheWrite = turn?.cacheWrite ?? 0;
    if (![turn?.input, turn?.output].every(count)
        || (turn.cacheRead !== null && (!count(turn.cacheRead) || turn.cacheRead > turn.input))
        || !count(cacheWrite) || cacheWrite > turn.input
        || (turn.cacheRead ?? 0) + cacheWrite > turn.input
        || !count(state.input + turn.input + state.output + turn.output)) return state;
    return {
      input: state.input + turn.input,
      output: state.output + turn.output,
      cacheRead: state.cacheRead + (turn.cacheRead ?? 0),
      cacheWrite: state.cacheWrite + cacheWrite,
      knownCacheInput: state.knownCacheInput + (turn.cacheRead === null ? 0 : turn.input),
    };
  },
  wire: { viewSchema: schema, view: state => state, summary: false },
};
