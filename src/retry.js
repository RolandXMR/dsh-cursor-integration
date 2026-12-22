/**
 * DSH's default retry policy retries TRANSPORT/TIMEOUT/SERVER/EMPTY_RESPONSE, which could resend a Cursor run
 * that already used quota. Only rate limits are retried, and the backoff is widened from DSH's seconds to
 * the minute-scale window a Cursor rate limit actually clears on (a turn that hit one resumed fine 74s later).
 */
const RETRY_POLICY_CONFIG = Object.freeze({
  mode: 'normal', maxRetries: 2, retryableCodes: Object.freeze(['RATE_LIMIT']),
  backoff: Object.freeze({ initialDelayMs: 15_000, maxDelayMs: 60_000, jitterRatio: 0.2 }),
});

/**
 * Resolve the provider retry policy with DSH's own validator when the runtime exports it.
 * @param resolve - `resolveRetryPolicy` from `@deepseek-ai/dsh-llm`, when available.
 */
export function retryPolicy(resolve) {
  const config = { ...RETRY_POLICY_CONFIG, retryableCodes: [...RETRY_POLICY_CONFIG.retryableCodes], backoff: { ...RETRY_POLICY_CONFIG.backoff } };
  if (typeof resolve === 'function') return resolve(config, 'cursor-integration retryPolicy');
  return Object.freeze({ ...config, retryableCodes: Object.freeze(config.retryableCodes) });
}
