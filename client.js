window.__ModuleLoader__.load({
  id: 'dsh-cursor-integration',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'cursorIntegration';
    // BEGIN CURSOR REMOTE CONTRACT — keep byte-identical to the Client factory.
    const REMOTE_NAMESPACE = 'cursorIntegration';
    const UI_METHODS = ['status', 'start', 'cancel', 'refresh', 'signOut'];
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
        nav: 'Cursor', title: 'Cursor', login: 'Sign in', switchAccount: 'Switch account', signOut: 'Sign out', cancel: 'Cancel',
        refresh: 'Refresh', retry: 'Retry', loading: 'Loading…', connected: 'Signed in', disconnected: 'Not signed in',
        pending: 'Waiting for sign-in…', unavailable: 'Account unavailable. Retry to reconnect.', unavailableShort: 'Unavailable',
        forbidden: 'Reopen the authenticated DSH page to use account controls.',
        failed: 'Could not complete the request. Check the network and retry.',
        needsModels: 'No models loaded. Refresh to try again.', cancelled: 'Sign-in cancelled.', open: 'Open sign-in page',
        intro: 'Uses your Cursor subscription. Models come from your account; DSH runs every tool with its own approvals.',
        models: 'Models', context: 'Context', reasoning: 'Reasoning', defaultBadge: 'Default', account: 'Account',
        notReported: 'Not reported', noControl: 'Fixed', cursorContext: 'Context window reported by Cursor',
        cursorReasoning: 'Choose it under Effort in the DSH model picker',
      },
      zh: {
        nav: 'Cursor', title: 'Cursor', login: '登录', switchAccount: '切换账号', signOut: '退出登录', cancel: '取消',
        refresh: '刷新', retry: '重试', loading: '加载中…', connected: '已登录', disconnected: '未登录',
        pending: '等待登录…', unavailable: '暂时无法读取账号，请重试。', unavailableShort: '不可用',
        forbidden: '请重新打开已认证的 DSH 页面进行账号操作。',
        failed: '请求未完成，请检查网络后重试。',
        needsModels: '尚未加载模型，请刷新重试。', cancelled: '登录已取消。', open: '打开登录页面',
        intro: '使用你的 Cursor 订阅。模型来自你的账号；所有工具由 DSH 执行并遵循 DSH 的审批。',
        models: '模型', context: '上下文', reasoning: '推理强度', defaultBadge: '默认', account: '账号',
        notReported: '未提供', noControl: '固定', cursorContext: 'Cursor 返回的上下文窗口',
        cursorReasoning: '可在 DSH 模型选择器的“推理强度”中选择',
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
.cp-intro{margin:12px 0 0;color:var(--cp-secondary)}
.cp-account{margin:6px 0 0;color:var(--cp-muted);font-size:12px;line-height:18px;overflow-wrap:anywhere}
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
.cp-skeleton{display:grid;gap:10px;margin-top:20px}
.cp-skeleton>span:not(.cp-sr){height:32px;border-radius:6px;background:var(--cp-hover)}
.cp-models{margin-top:24px}
.cp-model-heading{display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:13px;line-height:20px;font-weight:600}
.cp-count{font-weight:400;font-size:12px;color:var(--cp-muted);font-variant-numeric:tabular-nums}
.cp-columns,.cp-model-row{display:grid;grid-template-columns:minmax(0,1fr) 78px minmax(0,150px);align-items:center;gap:12px}
.cp-columns{padding:0 12px 8px;color:var(--cp-muted);font-size:12px;line-height:18px}
.cp-columns>span:not(:first-child){text-align:right}
.cp-model-row{margin-top:8px;padding:10px 12px;border:1px solid var(--cp-border);border-radius:var(--dsw-radius-md,12px)}
.cp-model-name{min-width:0;font-weight:500;overflow-wrap:anywhere}
.cp-badge{display:inline-block;margin-left:8px;padding:0 6px;border:1px solid var(--cp-border);border-radius:6px;color:var(--cp-muted);font-size:11px;line-height:16px;font-weight:500;vertical-align:1px}
.cp-model-number{text-align:right;color:var(--cp-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.cp-model-efforts{text-align:right;color:var(--cp-muted);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.cp [data-spin="true"] svg{animation:cp-spin .8s linear infinite}
.cp-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@container (max-width:420px){.cp-columns,.cp-model-row{grid-template-columns:minmax(0,1fr) 56px}.cp-columns>span:last-child,.cp-model-efforts{display:none}.cp-title{font-size:15px}}
@keyframes cp-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.cp [data-spin="true"] svg{animation:none}}
`;
    const ICONS = {
      alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17v.01'],
      info: ['M12 3a9 9 0 100 18 9 9 0 000-18z', 'M12 11v5', 'M12 8v.01'],
      external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5H5V6h5'],
      spinner: ['M12 3a9 9 0 019 9'],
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
    function ModelList({ models, t }) {
      return h('div', { className: 'cp-models' },
        h('h3', { className: 'cp-model-heading' }, t('models'), h('span', { className: 'cp-count' }, models.length)),
        h('div', { className: 'cp-columns', 'aria-hidden': 'true' }, h('span', null), h('span', null, t('context')), h('span', null, t('reasoning'))),
        models.map(model => h('div', { className: 'cp-model-row', key: model.id, title: model.id },
          h('span', { className: 'cp-model-name' }, model.name, model.isDefault ? h('span', { className: 'cp-badge' }, t('defaultBadge')) : null),
          h('span', { className: 'cp-model-number', title: t('cursorContext') }, h('span', { className: 'cp-sr' }, `${t('context')}: `), formatTokens(model.contextWindow)),
          h('span', { className: 'cp-model-efforts', title: t('cursorReasoning') }, h('span', { className: 'cp-sr' }, `${t('reasoning')}: `),
            model.efforts.length ? model.efforts.map(effort => EFFORT_LABELS[effort] ?? effort).join(' · ') : t('noControl')))));
    }
    function Panel({ remote, t }) {
      const [status, setStatus] = React.useState();
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const mounted = React.useRef(false);
      const current = React.useRef();
      const ownedAttempt = React.useRef();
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
      return h('section', { className: 'cp', 'aria-label': t('title'), 'aria-busy': busy || (!status && !error) },
        h('style', null, css),
        h('header', { className: 'cp-head' },
          h('span', { className: 'cp-logo', 'aria-hidden': 'true' }, logo()),
          h('h2', { className: 'cp-title' }, t('title')),
          h('span', { className: 'cp-status', 'data-tone': tone, role: 'status', 'aria-live': 'polite' },
            pending ? h('span', { 'data-spin': 'true' }, icon('spinner', 13)) : h('span', { className: 'cp-dot', 'aria-hidden': 'true' }), statusLabel)),
        h('p', { className: 'cp-intro' }, t('intro')),
        configured && status?.email ? h('p', { className: 'cp-account' }, `${t('account')}: ${status.email}`) : null,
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
        await ctx.remote.$mount(UI_REMOTE);
        ctx.inject([`remote.${REMOTE_NAMESPACE}`], uiCtx => {
          const remote = uiCtx.remote[REMOTE_NAMESPACE];
          uiCtx.slots.inject('settings.section', () => uiCtx.slots.register({ name: 'settings.section', id: 'cursor-integration', order: 20, label: () => t('nav'), locale: NS, inject: () => ({ remote, t }) }, Panel));
          uiCtx.slots.inject('settings.models.provider-card', () => uiCtx.slots.register({ name: 'settings.models.provider-card', key: 'cursor-integration', locale: NS }, () => h(Panel, { remote, t })));
        });
      },
    };
  },
});
