import z from '@deepseek-ai/schemastery';
import * as llm from '@deepseek-ai/dsh-llm';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import { createAdapterClass } from './adapter.js';
import { metricsProjection } from './response-metrics.js';
import { TokenSource, browserLogin } from './auth.js';
import { createBoundedAuxiliaryStream } from './auxiliary.js';
import { retryPolicy } from './retry.js';
import { createUiController } from './ui-controller.js';
import { installUiRemote } from './ui-remote.js';
import { DEFAULTS, OWNER, PROVIDER, resolveOptions } from './options.js';

export const name = OWNER;
export const inject = ['llm', 'credentials', 'authorization', 'typert'];
export const Config = z.object({
  apiBaseURL: z.string().default(DEFAULTS.apiBaseURL),
  clientVersion: z.string().default(DEFAULTS.clientVersion),
  openBrowser: z.boolean().default(DEFAULTS.openBrowser),
  requestTimeoutMs: z.number().default(DEFAULTS.requestTimeoutMs),
  loginTimeoutMs: z.number().default(DEFAULTS.loginTimeoutMs),
  idleTimeoutMs: z.number().default(DEFAULTS.idleTimeoutMs),
  parkedTimeoutMs: z.number().default(DEFAULTS.parkedTimeoutMs),
  modelCacheMs: z.number().default(DEFAULTS.modelCacheMs),
  fallbackContextWindow: z.number().default(DEFAULTS.fallbackContextWindow),
  maxFrameBytes: z.number().default(DEFAULTS.maxFrameBytes),
  maxParkedRuns: z.number().default(DEFAULTS.maxParkedRuns),
  auxiliaryProvider: z.string().default(''),
  auxiliaryModel: z.string().default(''),
});

export function apply(ctx, config) {
  ctx.inject(['sessionProjections'], async scoped => { await scoped.sessionProjections.register(metricsProjection); });
  const options = Object.freeze({ ...resolveOptions(config), attribution: llm.attributionHeaders() });
  const key = credentialKey(name, PROVIDER);
  const tokens = new TokenSource(ctx.credentials, key, options);
  const Adapter = createAdapterClass(llm.LlmAdapter);
  const adapter = new Adapter(options, tokens, { boundedAuxiliaryStream: createBoundedAuxiliaryStream(options, ctx.llm), retryPolicy: retryPolicy(llm.resolveRetryPolicy), resolveAttachments: () => ctx.get('attachments') });
  const modelsChanged = () => ctx.emit('llm/models-updated', PROVIDER);
  ctx.effect(() => () => adapter.dispose());
  ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.llm.registerConfigurableProviders([{
    provider: PROVIDER,
    displayName: 'Cursor',
    settingsNs: ctx.fiber.entry?.options.id ?? name,
    settingsPath: [],
    nativeAuth: { env: [], oauth: true },
  }]);
  let lastAccount;
  ctx.on('credentials/record-updated', async changed => {
    if (changed !== key) return;
    // Token rotation keeps the account; only an account change (or sign-out) resets catalog and parked runs.
    const record = await ctx.credentials.readRecord(key).catch(() => undefined);
    const account = record?.payload?.mode === 'cursor-oauth' ? record.payload.subject ?? 'signed-in' : undefined;
    if (account !== lastAccount) { lastAccount = account; adapter.invalidate(); modelsChanged(); }
  });
  ctx.credentials.readRecord(key).then(record => { lastAccount ??= record?.payload?.mode === 'cursor-oauth' ? record.payload.subject ?? 'signed-in' : undefined; }, () => {});
  ctx.inject(['connection'], uiCtx => {
    const controller = createUiController({ authorization: ctx.authorization, credentials: ctx.credentials, key, adapter, onCatalog: modelsChanged });
    uiCtx.effect(() => () => controller.dispose());
    installUiRemote(uiCtx, controller);
  });
  ctx.authorization.registerFlow({
    key,
    label: 'Cursor',
    methods: [{ id: 'browser', label: 'Sign in with Cursor in your browser' }],
    async run(session) {
      // Leave the existing grant in place until the new sign-in commits.
      await browserLogin(options, session);
    },
  });
}
