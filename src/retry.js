/**
 * DSH's default retry policy retries TRANSPORT/TIMEOUT/SERVER/EMPTY_RESPONSE, which could resend a Cursor run
 * that already used quota. Only rate limits (rejected before any work) are retried.
 */
export const RETRY_POLICY_CONFIG = Object.freeze({ mode: 'normal', maxRetries: 2, retryableCodes: Object.freeze(['RATE_LIMIT']) });

/**
 * Resolve the provider retry policy with DSH's own validator when the runtime exports it.
 * @param resolve - `resolveRetryPolicy` from `@deepseek-ai/dsh-llm`, when available.
 */
export function retryPolicy(resolve) {
  const config = { ...RETRY_POLICY_CONFIG, retryableCodes: [...RETRY_POLICY_CONFIG.retryableCodes] };
  if (typeof resolve === 'function') return resolve(config, 'cursor-integration retryPolicy');
  return Object.freeze({ ...config, retryableCodes: Object.freeze(config.retryableCodes), initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 });
}
