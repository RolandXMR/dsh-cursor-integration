window.__ModuleLoader__.load({
  id: 'dsh-cursor-integration',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;
    const NS = 'cursorIntegration';
    // BEGIN CURSOR REMOTE CONTRACT — keep byte-identical to the Client factory.
    const REMOTE_NAMESPACE = 'cursorIntegration';
    const UI_METHODS = ['status', 'start', 'cancel', 'refresh', 'signOut'];
    const MAX_CENTS = 1_000_000_000_000;
    function parseAttemptId(value) {
      if (typeof value !== 'string' || !value || value.length > 128) throw new TypeError('Invalid Cursor attempt ID.');
      return value;
    }
    function parseUiModel(value) {
      const text = (item, max) => typeof item === 'string' && item.length > 0 && item.length <= max;
      if (!value || typeof value !== 'object' || Array.isArray(value) || !text(value.id, 256) || !text(value.name, 256)) throw new TypeError('Invalid Cursor model.');
      const model = { id: value.id, name: value.name, isDefault: value.isDefault === true, efforts: [] };
      if (value.contextWindow !== undefined) {
        if (!Number.isSafeInteger(value.contextWindow) || value.contextWindow <= 0 || value.contextWindow > 1_000_000_000) throw new TypeError('Invalid Cursor model context.');
        model.contextWindow = value.contextWindow;
      }
      if (value.efforts !== undefined) {
        if (!Array.isArray(value.efforts) || value.efforts.length > 16 || value.efforts.some(effort => !text(effort, 64))) throw new TypeError('Invalid Cursor model efforts.');
        model.efforts = [...value.efforts];
      }
      if (value.defaultEffort !== undefined) {
        if (!model.efforts.includes(value.defaultEffort)) throw new TypeError('Invalid Cursor default effort.');
        model.defaultEffort = value.defaultEffort;
      }
      if (value.supportsImages !== undefined) {
        if (typeof value.supportsImages !== 'boolean') throw new TypeError('Invalid Cursor image input capability.');
        model.supportsImages = value.supportsImages;
      }
      if (value.spentCents !== undefined) {
        if (!Number.isSafeInteger(value.spentCents) || value.spentCents < 0 || value.spentCents > MAX_CENTS) throw new TypeError('Invalid Cursor model spend.');
        model.spentCents = value.spentCents;
      }
      return model;
    }
    function parseUiStatus(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.configured !== 'boolean'
          || !['idle', 'pending', 'authorized', 'cancelled', 'failed'].includes(value.state)
          || !Number.isSafeInteger(value.modelCount) || value.modelCount < 0 || value.modelCount > 256) throw new TypeError('Invalid Cursor account status.');
      const status = { configured: value.configured, state: value.state, modelCount: value.modelCount, models: [] };
      if (value.models !== undefined) {
        if (!Array.isArray(value.models) || value.models.length !== value.modelCount) throw new TypeError('Invalid Cursor model roster.');
        status.models = value.models.map(parseUiModel);
      }
      if (value.usage !== undefined) {
        const usage = value.usage;
        if (!usage || typeof usage !== 'object' || Array.isArray(usage) || !Number.isSafeInteger(usage.spentCents) || usage.spentCents < 0 || usage.spentCents > MAX_CENTS
            || !Number.isSafeInteger(usage.start) || !Number.isSafeInteger(usage.end) || usage.start <= 0 || usage.end <= usage.start
            || (usage.limitCents !== undefined && (!Number.isSafeInteger(usage.limitCents) || usage.limitCents <= 0 || usage.limitCents > MAX_CENTS))
            || (usage.recentDays !== undefined && (!Array.isArray(usage.recentDays) || usage.recentDays.length > 7
              || usage.recentDays.some(day => !day || typeof day !== 'object' || Array.isArray(day) || !Number.isSafeInteger(day.day) || day.day <= 0
                || !Number.isSafeInteger(day.spendCents) || day.spendCents < 0 || day.spendCents > MAX_CENTS)))) throw new TypeError('Invalid Cursor usage.');
        status.usage = { spentCents: usage.spentCents, start: usage.start, end: usage.end,
          ...(usage.limitCents !== undefined ? { limitCents: usage.limitCents } : {}),
          ...(usage.recentDays !== undefined ? { recentDays: usage.recentDays.map(day => ({ day: day.day, spendCents: day.spendCents })) } : {}) };
      }
      if (value.usageUnavailable !== undefined) {
        if (typeof value.usageUnavailable !== 'boolean') throw new TypeError('Invalid Cursor usage status.');
        status.usageUnavailable = value.usageUnavailable;
      }
      if (value.attemptId !== undefined) status.attemptId = parseAttemptId(value.attemptId);
      for (const field of ['error', 'email']) if (value[field] !== undefined) {
        if (typeof value[field] !== 'string' || value[field].length > 2048) throw new TypeError(`Invalid Cursor status ${field}.`);
        status[field] = value[field];
      }
      if (value.notice !== undefined) {
        if (!value.notice || typeof value.notice !== 'object' || typeof value.notice.message !== 'string' || value.notice.message.length > 2048) throw new TypeError('Invalid Cursor notice.');
        status.notice = { message: value.notice.message };
        if (typeof value.notice.url === 'string' && value.notice.url.length <= 4096) {
          const url = new URL(value.notice.url);
          if (url.protocol === 'https:' && url.hostname === 'cursor.com' && !url.username && !url.password) status.notice.url = url.href;
        }
      }
      return status;
    }
    const attemptCodec = { mode: 'strict', typeSymbol: 'CursorUiAttemptId', create: () => ({ parse: parseAttemptId }) };
    const statusCodec = { mode: 'strict', typeSymbol: 'CursorUiStatus', create: () => ({ parse: parseUiStatus }), encode: parseUiStatus, decode: parseUiStatus };
    const UI_REMOTE = {
      package: 'dsh-cursor-integration',
      descriptors: UI_METHODS.map(method => ({
        id: `dsh-cursor-integration#${REMOTE_NAMESPACE}/${method}`,
        service: REMOTE_NAMESPACE, namespace: REMOTE_NAMESPACE, method,
        invocation: { kind: 'direct' },
        parameters: method === 'cancel' ? [{ name: 'attemptId', wire: 'attemptId', source: 'json', codec: attemptCodec }] : [],
        result: statusCodec,
      })),
    };
    // END CURSOR REMOTE CONTRACT
    const dictionaries = {
      en: {
        usageTokenCount: '{count} tok', usageCacheHitValue: 'Cache hit {percent}%', usageTitle: 'Token usage',
        usageCacheHit: 'Cache hit', usageInput: 'Uncached input', usageCacheRead: 'Cached input', usageCacheWrite: 'Cache write',
        usageOutput: 'Output', usageNativeContext: 'Native context',
        nav: 'Cursor', title: 'Cursor', login: 'Sign in', switchAccount: 'Switch account', signOut: 'Sign out', cancel: 'Cancel',
        refresh: 'Refresh', retry: 'Retry', loading: 'Loading…', connected: 'Signed in', disconnected: 'Not signed in',
        pending: 'Waiting for sign-in…', unavailable: 'Account unavailable. Retry to reconnect.', unavailableShort: 'Unavailable',
        forbidden: 'Reopen the authenticated DSH page to use account controls.',
        failed: 'Could not complete the request. Check the network and retry.',
        needsModels: 'No models loaded. Refresh to try again.', cancelled: 'Sign-in cancelled.', open: 'Open sign-in page',
        models: 'Models', context: 'Context', reasoning: 'Reasoning', defaultBadge: 'Default', account: 'Account',
        notReported: 'Not reported', noControl: 'Fixed', cursorContext: 'Context window reported by Cursor',
        cursorReasoning: 'Choose it under Effort in the DSH model picker',
        spent: 'Spent', spentTitle: 'Dollars charged in the current billing cycle', noUsage: 'No usage this cycle',
        resets: 'Resets', usageUnavailable: 'Usage could not be loaded. Try Refresh.', defaultEffort: 'Default effort',
        recentTitle: 'Last 7 days', today: 'Today',
        imageBadge: 'Images', imageInput: 'Input', imageInputSupported: 'Text + images',
        imageInputTitle: 'This model accepts image attachments',
      },
      zh: {
        usageTokenCount: '{count} tok', usageCacheHitValue: '缓存命中 {percent}%', usageTitle: 'Token 用量',
        usageCacheHit: '缓存命中', usageInput: '未缓存输入', usageCacheRead: '缓存读取', usageCacheWrite: '缓存写入',
        usageOutput: '输出', usageNativeContext: '原生上下文',
        nav: 'Cursor', title: 'Cursor', login: '登录', switchAccount: '切换账号', signOut: '退出登录', cancel: '取消',
        refresh: '刷新', retry: '重试', loading: '加载中…', connected: '已登录', disconnected: '未登录',
        pending: '等待登录…', unavailable: '暂时无法读取账号，请重试。', unavailableShort: '不可用',
        forbidden: '请重新打开已认证的 DSH 页面进行账号操作。',
        failed: '请求未完成，请检查网络后重试。',
        needsModels: '尚未加载模型，请刷新重试。', cancelled: '登录已取消。', open: '打开登录页面',
        models: '模型', context: '上下文', reasoning: '推理强度', defaultBadge: '默认', account: '账号',
        notReported: '未提供', noControl: '固定', cursorContext: 'Cursor 返回的上下文窗口',
        cursorReasoning: '可在 DSH 模型选择器的“推理强度”中选择',
        spent: 'Spent', spentTitle: '当前计费周期扣除的美元', noUsage: '本周期无用量',
        resets: '重置时间', usageUnavailable: '暂时无法读取用量，请刷新重试。', defaultEffort: '默认推理强度',
        recentTitle: '近 7 天消费', today: '今天',
        imageBadge: '图片', imageInput: '输入', imageInputSupported: '文本 + 图片',
        imageInputTitle: '该模型支持图片附件',
      },
    };
    const css = `
.cp{--cp-ink:var(--dsw-alias-label-primary,#20242c);--cp-secondary:var(--dsw-alias-label-secondary,#525b68);--cp-muted:var(--dsw-alias-label-tertiary,#737b87);--cp-surface:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));--cp-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(127,127,127,.32)));--cp-good:var(--dsw-alias-state-success-primary,#22c55e);--cp-bad:var(--dsw-alias-state-error-primary,#ec1313);--cp-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));--cp-focus:var(--dsw-alias-state-business-primary,#3b82f6);box-sizing:border-box;max-width:800px;width:100%;min-width:0;padding:20px;border:1px solid var(--cp-border);border-radius:var(--dsw-radius-xl,20px);background:var(--cp-surface);color:var(--cp-ink);font:400 13px/20px var(--dsw-font-family,system-ui,sans-serif);container-type:inline-size}
.cp *,.cp *::before,.cp *::after{box-sizing:border-box}
.cp-head{display:flex;align-items:center;gap:12px;min-width:0;padding-bottom:16px;border-bottom:1px solid var(--cp-border)}
.cp-logo{display:flex;align-items:center;flex:none;color:var(--cp-ink)}
.cp-title{flex:1;min-width:0;margin:0;font-size:16px;line-height:24px;font-weight:600}
.cp-status{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border:1px solid var(--cp-border);border-radius:8px;color:var(--cp-secondary);font-size:12px;line-height:18px;font-weight:500}
.cp-status[data-tone="good"]{--cp-tone:var(--cp-good)}
.cp-status[data-tone="bad"]{--cp-tone:var(--cp-bad)}
.cp-status[data-tone]{color:color-mix(in srgb,var(--cp-tone) 70%,var(--cp-ink));background:color-mix(in srgb,var(--cp-tone) 8%,var(--cp-surface));border-color:color-mix(in srgb,var(--cp-tone) 45%,var(--cp-surface))}
.cp-dot{width:6px;height:6px;flex:none;border-radius:50%;background:currentColor}
.cp-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:16px 0 0}
.cp-fact{position:relative;min-width:0;margin:0;padding:10px 12px;border:1px solid var(--cp-border);border-radius:var(--dsw-radius-md,12px);background:var(--cp-surface)}
.cp-fact dt{margin:0;color:var(--cp-muted);font-size:12px;line-height:18px}
.cp-fact dd{margin:2px 0 0;color:var(--cp-ink);font-size:14px;line-height:20px;font-weight:500;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.cp-note{margin:8px 0 0;color:var(--cp-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.cp-fact[data-pop]{cursor:default;transition:background-color 125ms ease,border-color 125ms ease}
.cp-fact[data-pop]:focus-visible{outline:2px solid var(--cp-focus);outline-offset:2px}
.cp-pop{position:absolute;z-index:20;top:100%;left:-1px;width:calc(100% + 2px);padding-top:6px;opacity:0;visibility:hidden;transform:translateY(-4px);transition:opacity 125ms ease-out,transform 125ms ease-out,visibility 125ms;pointer-events:none}
.cp-pop-in{max-height:min(320px,60vh);overflow-y:auto;padding:10px 12px;border:1px solid var(--cp-border);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-specific-menu,var(--cp-surface));box-shadow:var(--dsh-elevation-prominent,0 8px 24px rgba(0,0,0,.12));color:var(--cp-secondary);font-size:12px;line-height:18px}
.cp-pop-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin:0;color:var(--cp-ink);font-weight:600}
.cp-pop-reset{margin:2px 0 0;color:var(--cp-muted)}
.cp-pop-rows{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 16px;margin:8px 0 0}
.cp-pop-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cp-pop-today{color:var(--cp-muted)}
.cp-pop-value{color:var(--cp-ink);font-variant-numeric:tabular-nums;white-space:nowrap}
@media (hover:hover){.cp-fact[data-pop]:hover{background:var(--cp-hover);border-color:color-mix(in srgb,var(--cp-ink) 38%,var(--cp-surface))}.cp-fact[data-pop]:hover .cp-pop{opacity:1;visibility:visible;transform:none;pointer-events:auto}}
.cp-fact[data-pop]:focus-within .cp-pop{opacity:1;visibility:visible;transform:none;pointer-events:auto}
.cp-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:16px}
.cp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:5px 11px;border:1px solid var(--cp-border);border-radius:8px;background:var(--cp-surface);color:var(--cp-ink);font:500 13px/20px var(--dsw-font-family,system-ui,sans-serif);text-decoration:none;cursor:pointer}
.cp-btn:hover:not(:disabled){background:var(--cp-hover)}
.cp-btn:focus-visible,.cp summary:focus-visible{outline:2px solid var(--cp-focus);outline-offset:2px}
.cp-btn:disabled{opacity:.45;cursor:default}
.cp-btn[data-kind="primary"]{background:var(--cp-ink);color:var(--cp-surface);border-color:var(--cp-ink)}
.cp-btn[data-kind="primary"]:hover:not(:disabled){background:var(--cp-ink);opacity:.85}
.cp-msg{display:flex;align-items:flex-start;gap:8px;margin-top:16px;color:var(--cp-secondary)}
.cp-msg[data-tone="danger"]{color:var(--cp-bad)}
.cp-msg svg{flex:none;margin-top:2px}
.cp-msg p{margin:0;overflow-wrap:anywhere}
.cp-msg-extra{display:block;margin-top:3px;font-size:12px;line-height:18px}
.cp-skeleton{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:16px 0 0}
.cp-skeleton>span:not(.cp-sr){height:62px;border-radius:var(--dsw-radius-md,12px);background:var(--cp-hover)}
.cp-models{margin-top:24px}
.cp-model-heading{display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:13px;line-height:20px;font-weight:600}
.cp-count{font-weight:400;font-size:12px;color:var(--cp-muted);font-variant-numeric:tabular-nums}
.cp-columns,.cp-model-summary{display:grid;grid-template-columns:minmax(0,1fr) 78px 96px 12px;align-items:center;gap:12px}
.cp-columns{padding:0 12px 8px;color:var(--cp-muted);font-size:12px;line-height:18px}
.cp-columns>span:not(:first-child){text-align:right}
.cp-model{margin-top:8px;border:1px solid var(--cp-border);border-radius:var(--dsw-radius-md,12px);background:var(--cp-surface)}
.cp-model:hover,.cp-model[open]{border-color:color-mix(in srgb,var(--cp-ink) 38%,var(--cp-surface))}
.cp-model-summary{padding:11px 12px;list-style:none;cursor:pointer;border-radius:11px}
.cp-model-summary::-webkit-details-marker{display:none}
.cp-model-summary:hover,.cp-model[open]>.cp-model-summary{background:var(--cp-hover)}
.cp-model[open]>.cp-model-summary{border-radius:11px 11px 0 0;border-bottom:1px solid var(--cp-border)}
.cp-model-name{min-width:0;font-weight:500;overflow-wrap:anywhere}
.cp-badge{display:inline-block;margin-left:8px;padding:0 6px;border:1px solid var(--cp-border);border-radius:6px;color:var(--cp-muted);font-size:11px;line-height:16px;font-weight:500;vertical-align:1px}
.cp-model-number{text-align:right;color:var(--cp-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.cp-chevron{display:flex;justify-content:flex-end;color:var(--cp-muted)}
.cp-model[open] .cp-chevron svg{transform:rotate(90deg)}
.cp-model-details{display:grid;grid-template-columns:minmax(96px,auto) minmax(0,1fr);gap:7px 16px;margin:0;padding:12px 12px 16px;font-size:12px;line-height:18px}
.cp-model-details dt{margin:0;color:var(--cp-muted)}
.cp-model-details dd{margin:0;color:var(--cp-secondary);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.cp [data-spin="true"] svg{animation:cp-spin .8s linear infinite}
.cp-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@container (max-width:480px){.cp-facts,.cp-skeleton{grid-template-columns:minmax(0,1fr)}.cp-columns,.cp-model-summary{grid-template-columns:minmax(0,1fr) 52px 72px 10px;gap:6px}.cp-model-summary{padding:10px 8px}.cp-model-number{font-size:11px}.cp-model-details{grid-template-columns:92px minmax(0,1fr)}.cp-title{font-size:15px}}
@keyframes cp-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.cp [data-spin="true"] svg{animation:none}.cp-pop,.cp-fact[data-pop]{transition:none}}
`;
    const ICONS = {
      alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17v.01'],
      info: ['M12 3a9 9 0 100 18 9 9 0 000-18z', 'M12 11v5', 'M12 8v.01'],
      external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5H5V6h5'],
      spinner: ['M12 3a9 9 0 019 9'],
      chevron: ['M9 5l7 7-7 7'],
    };
    function icon(name, size = 16) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        ICONS[name].map(d => h('path', { key: d, d })));
    }
    // Original mark (same geometry as icon.svg): a cube outline with a pointer, adapted to the host theme.
    function logo() {
      return h('svg', { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', focusable: 'false' },
        h('path', { d: 'M12 2.5l8.5 4.9v9.2L12 21.5l-8.5-4.9V7.4z' }),
        h('path', { d: 'M9.2 8.2l6.9 3.6-3 .9-1 3z', fill: 'currentColor' }));
    }
    function formatTokens(value) {
      if (!Number.isSafeInteger(value) || value <= 0) return '—';
      if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
      if (value >= 1_000) return `${Number((value / 1_000).toFixed(0))}K`;
      return String(value);
    }
    const EFFORT_LABELS = { off: 'off', none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
    const effortLabel = effort => EFFORT_LABELS[effort] ?? effort;
    function formatMoney(cents) {
      return `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    function formatSpent(usage) {
      const total = usage.limitCents ? ` / ${formatMoney(usage.limitCents)} (${Math.round(usage.spentCents / usage.limitCents * 100)}%)` : '';
      return `${formatMoney(usage.spentCents)}${total}`;
    }
    function spendBreakdown({ usage, t, formatDate }) {
      const days = usage.recentDays;
      return h(React.Fragment, null,
        h('div', { className: 'cp-pop-head' }, h('span', null, t('recentTitle')),
          h('span', { className: 'cp-pop-value' }, formatMoney(days.reduce((sum, day) => sum + day.spendCents, 0)))),
        h('p', { className: 'cp-pop-reset' }, `${t('resets')} ${formatDate(usage.end, { month: 'short', day: 'numeric' })}`),
        h('div', { className: 'cp-pop-rows' }, days.map((day, index) => h(React.Fragment, { key: day.day },
          h('span', { className: 'cp-pop-name' }, formatDate(day.day, { month: 'short', day: 'numeric', timeZone: 'UTC' }),
            index === 0 ? h('span', { className: 'cp-pop-today' }, ` (${t('today')})`) : null),
          h('span', { className: 'cp-pop-value' }, formatMoney(day.spendCents))))));
    }
    function combineUsageMetrics(standard, extraMetrics) {
      const buckets = {
        uncachedInputTokens: standard?.uncachedInputTokens ?? 0,
        outputTokens: standard?.outputTokens ?? 0,
        cacheReadTokens: standard?.cacheReadTokens ?? 0,
        cacheWriteTokens: standard?.cacheWriteTokens ?? 0,
      };
      let knownCacheInput = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
      let context = null;
      for (const stats of extraMetrics) {
        if (!stats) continue;
        const input = stats.input ?? 0;
        const cacheRead = stats.cacheRead ?? 0;
        const cacheWrite = stats.cacheWrite ?? 0;
        buckets.uncachedInputTokens += Math.max(0, input - cacheRead - cacheWrite);
        buckets.cacheReadTokens += cacheRead;
        buckets.cacheWriteTokens += cacheWrite;
        buckets.outputTokens += stats.output ?? 0;
        knownCacheInput += stats.knownCacheInput ?? 0;
        if (stats.context) context = stats.context;
      }
      const billedInput = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
      const totalTokens = billedInput + buckets.outputTokens;
      return {
        ...buckets, billedInput, totalTokens, knownCacheInput,
        cacheHit: billedInput > 0 && knownCacheInput === billedInput ? buckets.cacheReadTokens / billedInput : null,
        context,
      };
    }
    function formatCompactTokens(value, locale) {
      return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    }
    function formatExactTokens(value, locale) {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
    }
    function formatUsagePercent(value, locale) {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value * 100);
    }
    function ModelList({ models, t }) {
      const field = (label, value, title) => [h('dt', { key: `${label}-label`, title }, label), h('dd', { key: `${label}-value` }, value)];
      const number = (label, value, title) => h('span', { className: 'cp-model-number', title }, h('span', { className: 'cp-sr' }, `${label}: `), value);
      return h('div', { className: 'cp-models' },
        h('h3', { className: 'cp-model-heading' }, t('models'), h('span', { className: 'cp-count' }, models.length)),
        h('div', { className: 'cp-columns', 'aria-hidden': 'true' }, h('span', null, t('models')), h('span', null, t('context')), h('span', { title: t('spentTitle') }, t('spent')), h('span', null)),
        models.map(model => h('details', { className: 'cp-model', key: model.id },
          h('summary', { className: 'cp-model-summary' },
            h('span', { className: 'cp-model-name', title: model.id }, model.name, model.isDefault ? h('span', { className: 'cp-badge' }, t('defaultBadge')) : null, model.supportsImages === true ? h('span', { className: 'cp-badge' }, t('imageBadge')) : null),
            number(t('context'), formatTokens(model.contextWindow), t('cursorContext')),
            number(t('spent'), model.spentCents === undefined ? '—' : formatMoney(model.spentCents), t('spentTitle')),
            h('span', { className: 'cp-chevron' }, icon('chevron', 12))),
          h('dl', { className: 'cp-model-details' },
            field(t('context'), model.contextWindow ? `${model.contextWindow.toLocaleString()} tokens` : t('notReported'), t('cursorContext')),
            field(t('spent'), model.spentCents === undefined ? t('noUsage') : formatMoney(model.spentCents), t('spentTitle')),
            field(t('reasoning'), model.efforts.length ? model.efforts.map(effortLabel).join(' · ') : t('noControl'), t('cursorReasoning')),
            model.defaultEffort ? field(t('defaultEffort'), effortLabel(model.defaultEffort), t('cursorReasoning')) : null,
            model.supportsImages === true ? field(t('imageInput'), t('imageInputSupported'), t('imageInputTitle')) : null))));
    }
    function Panel({ remote, t, formatDate }) {
      const [status, setStatus] = React.useState();
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const mounted = React.useRef(false);
      const current = React.useRef();
      const ownedAttempt = React.useRef();
      const popId = React.useId();
      const call = React.useCallback(async (action, payload = {}) => {
        const result = action === 'cancel' ? await remote.cancel(payload.attemptId) : await remote[action]();
        if (!result.ok) {
          const failure = new Error(t(result.error?.code === 'cursor/forbidden' ? 'forbidden' : 'failed'));
          failure.uiSafe = true; throw failure;
        }
        return result.value;
      }, [remote, t]);
      const feedback = React.useCallback(failure => failure?.uiSafe === true ? failure.message : t('failed'), [t]);
      const update = React.useCallback(value => { current.current = value; if (mounted.current) { setStatus(value); setError(''); } }, []);
      React.useEffect(() => {
        mounted.current = true;
        call('status').then(update, failure => { if (mounted.current) setError(feedback(failure)); });
        return () => {
          mounted.current = false;
          if (current.current?.state === 'pending' && current.current.attemptId === ownedAttempt.current) call('cancel', { attemptId: ownedAttempt.current }).catch(() => {});
        };
      }, [call, update, feedback]);
      React.useEffect(() => {
        if (status?.state !== 'pending') return undefined;
        let disposed = false; let timer;
        const poll = async () => {
          try { const value = await call('status'); if (!disposed) { update(value); if (value.state === 'pending') timer = setTimeout(poll, 1000); } }
          catch (failure) { if (!disposed) setError(feedback(failure)); }
        };
        timer = setTimeout(poll, 1000);
        return () => { disposed = true; clearTimeout(timer); };
      }, [status?.state, pollEpoch, call, update, feedback]);
      const act = async action => {
        setBusy(true); setError('');
        try {
          const value = await call(action, action === 'cancel' ? { attemptId: status.attemptId } : {});
          if (action === 'start') {
            ownedAttempt.current = value.attemptId;
            if (!mounted.current) call('cancel', { attemptId: value.attemptId }).catch(() => {});
          }
          update(value);
          if (action === 'status' && mounted.current) setPollEpoch(value => value + 1);
        } catch (failure) { if (mounted.current) setError(feedback(failure)); }
        finally { if (mounted.current) setBusy(false); }
      };
      const pending = status?.state === 'pending';
      const configured = Boolean(status?.configured);
      const models = configured && !pending ? status.models : [];
      const url = status?.notice?.url;
      const safeUrl = typeof url === 'string' && url.startsWith('https://cursor.com/') ? url : undefined;
      const problem = error || status?.error || '';
      let message;
      if (!status && error) message = { tone: 'danger', icon: 'alert', main: t('unavailable'), extra: error, role: 'alert' };
      else if (problem) message = { tone: 'danger', icon: 'alert', main: problem, role: 'alert' };
      else if (pending && status.notice?.message) message = { icon: 'info', main: status.notice.message };
      else if (configured && !pending && !models.length) message = { icon: 'info', main: t('needsModels') };
      else if (status?.state === 'cancelled') message = { icon: 'info', main: t('cancelled') };
      const tone = !status ? (error ? 'bad' : undefined) : pending ? undefined : configured ? 'good' : 'bad';
      const statusLabel = !status ? t(error ? 'unavailableShort' : 'loading') : pending ? t('pending') : configured ? t('connected') : t('disconnected');
      const facts = [
        ...(configured && status?.email ? [{ key: 'account', label: t('account'), value: status.email }] : []),
        ...(configured && !pending && status?.usage ? [{ key: 'spent', label: t('spent'), value: formatSpent(status.usage),
          pop: status.usage.recentDays?.length ? spendBreakdown({ usage: status.usage, t, formatDate }) : undefined,
          title: `${t('resets')} ${formatDate(status.usage.end, { month: 'short', day: 'numeric' })}` }] : []),
      ];
      return h('section', { className: 'cp', 'aria-label': t('title'), 'aria-busy': busy || (!status && !error) },
        h('style', null, css),
        h('header', { className: 'cp-head' },
          h('span', { className: 'cp-logo', 'aria-hidden': 'true' }, logo()),
          h('h2', { className: 'cp-title' }, t('title')),
          h('span', { className: 'cp-status', 'data-tone': tone, role: 'status', 'aria-live': 'polite' },
            pending ? h('span', { 'data-spin': 'true' }, icon('spinner', 13)) : h('span', { className: 'cp-dot', 'aria-hidden': 'true' }), statusLabel)),
        facts.length ? h('dl', { className: 'cp-facts' }, facts.map(fact => h('div', { className: 'cp-fact', key: fact.key, 'data-pop': fact.pop ? '' : undefined,
          tabIndex: fact.pop ? 0 : undefined, 'aria-describedby': fact.pop ? popId : undefined, title: fact.pop ? undefined : fact.title },
          h('dt', null, fact.label), h('dd', null, fact.value,
            fact.pop ? h('div', { className: 'cp-pop', role: 'tooltip', id: popId }, h('div', { className: 'cp-pop-in' }, fact.pop)) : null)))) : null,
        configured && !pending && status?.usageUnavailable ? h('p', { className: 'cp-note', role: 'status' }, t('usageUnavailable')) : null,
        !status && !error ? h('div', { className: 'cp-skeleton', role: 'status', 'aria-live': 'polite' }, h('span', { className: 'cp-sr' }, t('loading')), h('span', null), h('span', null)) : null,
        message ? h('div', { className: 'cp-msg', 'data-tone': message.tone, role: message.role || 'status', 'aria-live': 'polite' },
          icon(message.icon, 16), h('p', null, message.main, message.extra ? h('span', { className: 'cp-msg-extra' }, message.extra) : null)) : null,
        h('div', { className: 'cp-actions' },
          !pending ? h('button', { type: 'button', className: 'cp-btn', 'data-kind': configured ? undefined : 'primary', disabled: busy || !status, onClick: () => act('start') }, t(configured ? 'switchAccount' : 'login')) : null,
          pending ? h('button', { type: 'button', className: 'cp-btn', disabled: busy, onClick: () => act('cancel') }, t('cancel')) : null,
          pending && safeUrl ? h('a', { className: 'cp-btn', href: safeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('open'), icon('external', 13)) : null,
          configured && !pending ? h('button', { type: 'button', className: 'cp-btn', disabled: busy, onClick: () => act('refresh') }, t('refresh')) : null,
          configured && !pending ? h('button', { type: 'button', className: 'cp-btn', disabled: busy, onClick: () => act('signOut') }, t('signOut')) : null,
          !status && error ? h('button', { type: 'button', className: 'cp-btn', disabled: busy, onClick: () => act('status') }, t('retry')) : null),
        models.length ? h(ModelList, { models, t }) : null);
    }
    return {
      inject: ['slots', 'locale', 'remote'],
      async apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries));
        const t = ctx.locale.bind(NS);
        const locale = () => ctx.locale.getSnapshot?.().active;
        const usageCss = [
          '.rm-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}',
          '.rm-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap}',
          '.rm-pill svg{width:14px;height:14px;flex:none}',
          'button.rm-pill{cursor:pointer}',
          'button.rm-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
          '@media (hover:hover){button.rm-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
          '.rm-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
          '.rm-sep{color:var(--dsw-alias-separator-primary);margin:0 6px}',
          '.rm-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:anchor(left);right:12px;position-try-fallbacks:--dsh-rm-stat-window,--dsh-rm-stat-opposite,--dsh-rm-stat-wide-opposite,--dsh-rm-stat-tall,--dsh-rm-stat-viewport;align-self:end;justify-self:start;height:fit-content;min-height:0;margin:0}',
          '.rm-title{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}',
          '.rm-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0}',
          '.rm-title-label svg{width:14px;height:14px;flex:none}',
          '.rm-title-value{font-variant-numeric:tabular-nums}',
          '.rm-title-rule{margin-bottom:10px;border-top:0.5px solid var(--dsw-alias-border-l2)}',
          '.rm-details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}',
          '.rm-details dt,.rm-details dd{min-width:0;margin:0}',
          '.rm-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
          '@position-try --dsh-rm-stat-window{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:12px;right:12px;margin:0;align-self:safe end;justify-self:safe end}',
          '@position-try --dsh-rm-stat-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start}',
          '@position-try --dsh-rm-stat-wide-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;left:12px;right:12px;align-self:start;justify-self:safe end}',
          '@position-try --dsh-rm-stat-tall{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:anchor(left);right:12px;margin:0;align-self:safe start;justify-self:start}',
          '@position-try --dsh-rm-stat-viewport{position-area:none;inset:max(12px,var(--dsh-frame-overlay-top,12px)) 12px 12px;margin:0;align-self:safe start;justify-self:safe end}',
        ].join('\n');
        const usageIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
          h('ellipse', { cx: 12, cy: 5.5, rx: 7, ry: 2.5 }),
          h('path', { d: 'M5 5.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6' }),
          h('path', { d: 'M5 11.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6' }));
        const performanceUsage = (() => {
          let mode = 'detailed';
          const listeners = new Set();
          const setMode = value => {
            const next = value === 'compact' ? 'compact' : 'detailed';
            if (next === mode) return;
            mode = next;
            for (const listener of listeners) listener();
          };
          const source = {
            getSnapshot: () => mode,
            subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
          };
          ctx.inject(['configForms'], scope => {
            let form;
            try { form = scope.configForms.get('ui-chat'); } catch { return; }
            const adopt = () => setMode(form.getSnapshot()?.value?.performanceUsage);
            adopt();
            const unsubscribe = form.subscribe(adopt);
            scope.effect(() => unsubscribe);
          });
          return source;
        })();
        function UnifiedUsagePill({ useProjection, usePerformanceUsage, t }) {
          const mode = usePerformanceUsage(value => value);
          const standard = useProjection('tokenUsage');
          const trae = useProjection('traeResponseMetrics');
          const cursor = useProjection('cursorResponseMetrics');
          const usage = combineUsageMetrics(standard, [trae, cursor]);
          const [open, setOpen] = React.useState(false);
          const rootRef = React.useRef(null);
          const panelRef = React.useRef(null);
          const anchorName = '--dsh-rm-stat-' + React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
          React.useEffect(() => {
            if (!open) return undefined;
            const onKeyDown = event => { if (event.key === 'Escape') setOpen(false); };
            const onClick = event => {
              if (event.target instanceof Node
                  && rootRef.current?.contains(event.target) !== true
                  && panelRef.current?.contains(event.target) !== true) setOpen(false);
            };
            document.addEventListener('keydown', onKeyDown);
            document.addEventListener('click', onClick, true);
            return () => {
              document.removeEventListener('keydown', onKeyDown);
              document.removeEventListener('click', onClick, true);
            };
          }, [open]);
          if (usage.totalTokens === 0) return null;
          const totalText = t('usageTokenCount', { count: formatCompactTokens(usage.totalTokens, locale()) });
          const cacheHitText = usage.cacheHit === null ? null
            : t('usageCacheHitValue', { percent: formatUsagePercent(usage.cacheHit, locale()) });
          const readingText = cacheHitText === null ? totalText : totalText + ' · ' + cacheHitText;
          const style = h('style', null, usageCss);
          if (mode === 'compact') {
            if (cacheHitText === null) return null;
            return h(React.Fragment, null, style,
              h('span', { className: 'rm-anchor' },
                h('span', { className: 'rm-pill', title: cacheHitText },
                  usageIcon(), h('span', { className: 'rm-label' }, cacheHitText))));
          }
          const exact = value => formatExactTokens(value, locale());
          const reading = cacheHitText === null ? totalText
            : h(React.Fragment, null, totalText, h('span', { className: 'rm-sep', 'aria-hidden': 'true' }, '·'), cacheHitText);
          const rows = [];
          if (cacheHitText !== null) rows.push(h(React.Fragment, { key: 'cache' },
            h('dt', null, t('usageCacheHit')), h('dd', null, formatUsagePercent(usage.cacheHit, locale()) + '%')));
          rows.push(h(React.Fragment, { key: 'input' },
            h('dt', null, t('usageInput')), h('dd', null, exact(usage.uncachedInputTokens))));
          rows.push(h(React.Fragment, { key: 'read' },
            h('dt', null, t('usageCacheRead')), h('dd', null, exact(usage.cacheReadTokens))));
          if (usage.cacheWriteTokens !== 0) rows.push(h(React.Fragment, { key: 'write' },
            h('dt', null, t('usageCacheWrite')), h('dd', null, exact(usage.cacheWriteTokens))));
          rows.push(h(React.Fragment, { key: 'output' },
            h('dt', null, t('usageOutput')), h('dd', null, exact(usage.outputTokens))));
          if (usage.context) rows.push(h(React.Fragment, { key: 'context' },
            h('dt', null, t('usageNativeContext')),
            h('dd', { title: exact(usage.context.used) + ' / ' + exact(usage.context.size) },
              formatUsagePercent(usage.context.used / usage.context.size, locale()) + '%')));
          return h(React.Fragment, null, style,
            h('span', { ref: rootRef, className: 'rm-anchor', style: { anchorName } },
              h('button', {
                type: 'button', className: 'rm-pill', 'aria-haspopup': 'dialog', 'aria-expanded': open,
                'aria-label': readingText, title: readingText, onClick: () => setOpen(!open),
              }, usageIcon(), h('span', { className: 'rm-label' }, reading)),
              open && createPortal(
                h('div', { ref: panelRef, className: 'rm-panel', role: 'dialog', 'aria-label': t('usageTitle'), style: { positionAnchor: anchorName } },
                  h('div', { className: 'rm-title' },
                    h('span', { className: 'rm-title-label' }, usageIcon(), t('usageTitle')),
                    h('span', { className: 'rm-title-value' }, exact(usage.totalTokens))),
                  h('div', { className: 'rm-title-rule', 'aria-hidden': 'true' }),
                  h('dl', { className: 'rm-details', 'data-session-stats-usage': '' }, rows)),
                document.body)));
        }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -20, locale: NS, inject: () => ({ hooks: { performanceUsage } }) },
          UnifiedUsagePill,
        ));
        // Dates follow the DSH UI language rather than the browser's.
        const formatDate = (date, options) => {
          try { return new Date(date).toLocaleDateString(ctx.locale.getSnapshot?.().active, options); }
          catch { return new Date(date).toLocaleDateString(undefined, options); }
        };
        await ctx.remote.$mount(UI_REMOTE);
        ctx.inject([`remote.${REMOTE_NAMESPACE}`], uiCtx => {
          const remote = uiCtx.remote[REMOTE_NAMESPACE];
          uiCtx.slots.inject('settings.section', () => uiCtx.slots.register({ name: 'settings.section', id: 'cursor-integration', order: 20, label: () => t('nav'), locale: NS, inject: () => ({ remote, t, formatDate }) }, Panel));
          uiCtx.slots.inject('settings.models.provider-card', () => uiCtx.slots.register({ name: 'settings.models.provider-card', key: 'cursor-integration', locale: NS }, () => h(Panel, { remote, t, formatDate })));
        });
      },
    };
  },
});
