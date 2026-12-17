# Cursor subscription integration for DSH

A DSH model provider that uses your **Cursor subscription**. Sign in with Cursor in your browser, then pick the models your account can use in DSH's normal model selector. Cursor provides the model; **DSH runs every tool**, with its own approvals, sandbox and session log.

Tested with DSH 0.2.2-rc.5. A signed-in session completed a multi-step turn with Gemini 4 Hydrogen and DSH tools, and native Cursor compaction was verified end-to-end (a real `/compact` produced a structured checkpoint; the cap check passed). The account card's billing reads were verified against a live Enterprise account; the rendered card itself remains unverified visually. This integration uses Cursor's **private** agent protocol, which can change without notice.

## How it works

| Piece | Behavior |
|---|---|
| Sign-in | Browser PKCE flow on `cursor.com/loginDeepControl`, polled at `api2.cursor.sh/auth/poll`. Registered as the DSH authorization flow `cursor-integration/cursor`; "Switch account" keeps the current account until the new sign-in completes, so cancelling it changes nothing. |
| Tokens | Stored as a DSH credential record (never configuration, never logged). Refreshed at `/oauth/token` with Cursor's OAuth client id — the same request Cursor Desktop 3.32 sends. Concurrent requests share refresh work for the same grant. Refresh is bounded by `requestTimeoutMs`, and a refresh only replaces the grant it started from. Cursor logout responses or a mismatched account on refresh require sign-in again. A token Cursor rejects before its expiry is refreshed once. Device-bound (DPoP) tokens are refused rather than misused. |
| Models | Account-scoped discovery joining `AvailableModels`, `GetUsableModels` and `GetDefaultModelForCli`. Each model lane (base model × non-reasoning options such as fast / long context × MAX mode) is one DSH model; its reasoning variants become DSH **efforts**. MAX-mode lanes are named like TRAE models with a trailing `Max` suffix (e.g. `GPT-6.1 Sol Max`, `GPT-6.1 Sol (fast) Max`); the MAX context size stays in metadata. A transient failure keeps the same account's last complete catalog; only a 404 falls back to the legacy list. Hidden, Cmd-K-only and data-retention-required models are omitted (privacy mode is always on). |
| Requests | `agent.v1.AgentService/Run` over HTTP/2 (Connect framing). History is rebuilt from the DSH session log every time; Cursor checkpoints are never trusted as history. The latest user message is the run action; developer context moves ahead of it and never opens a Cursor turn of its own. |
| Tools | `x-cursor-agent-allowed-tools: mcp_tool_call,get_mcp_tools_tool_call` disables Cursor's native shell/file/web tools. DSH tools are advertised as MCP tools in the `dsh` namespace. When Cursor calls one, the exec frame is **held**, DSH receives a normal `tool-call` and `finish: tool-calls`, and the next DSH request answers the held frame with the logged result on the same run. A step's calls are handed off together once Cursor has listed them (or after a 1 s quiet period); frames that arrive while DSH is still running handed-off calls wait in a backlog and are processed after the results go back, so each late call waits for its own handoff. Signing out or switching to a different account closes active and parked runs. String arguments that look like JSON are parsed only where the tool's schema allows an object or array. If history, tools, system prompt, model or effort changed, or the run expired, the parked run is closed and a fresh run is rebuilt from the log — no paid prompt is silently replayed. |
| Safety | Bounded frames and buffers, idle/parked timeouts, explicit cancellation, flow control on the event buffer. The provider retry policy retries only Cursor rate limits (rejected before any work); transport, timeout, server and empty-response failures are never resent, since the run may already have used quota. Unknown native exec frames get a typed `throw` + `streamClose`; unknown tools get `toolNotFound`; approval-only probes are rejected (DSH approves when it runs the tool); web-search/plan/question prompts are declined. Usage is forwarded only for fresh one-step runs with valid `turnEnded` counters; multi-step totals are omitted. Cache reads and writes are taken out of `inputTokens` as DSH expects. A run that ends cleanly with tool calls still unanswered is reported as an error, not a stop. |

Not supported: images and files (sent as placeholders), `temperature` / `stop`. `maxTokens` is not sent to Cursor's protocol, which exposes no output cap.

**Compaction runs natively on the selected Cursor model.** DSH's compaction call replays the conversation with its summarization instruction and a requested `maxTokens` (65,536 by default). The bridge makes the summary call tool-free (the DSH tool catalog is dropped; historical tool calls stay in the transcript), appends a "keep the whole output, reasoning included, under N tokens" guideline to DSH's own instruction, and after the run checks Cursor's reported `turnEnded.outputTokens` (which includes reasoning tokens) against the cap. An over-cap or unreported usage total discards the summary with an error instead of landing a truncated checkpoint; DSH then records the failed attempt. An uncapped compaction is still tool-free.

**Timeline reports run natively on the same terms.** DSH's Timeline plugin requests each interval report with a `maxTokens` cap (4,096 by default). The bridge treats that call like compaction: tool-free, with the cap appended as guidance, and the reported output tokens verified after the run. An over-cap or unreported total discards the report with an error; the Timeline plugin tries again on its next interval.

**Session titles still need a bounded provider.** Title calls require a hard `maxTokens` cap that Cursor cannot verify, so they are rejected with guidance unless you configure `auxiliaryProvider` and `auxiliaryModel` (both must be set, and neither may route back to Cursor). When configured, bounded title, compaction and Timeline calls go through DSH's own LLM service with the cap preserved. Account changes and disposal cancel outstanding auxiliary calls.

## Install (local checkout)

1. In DSH: **Plugins → Add plugin**, choose this directory.
2. Open **Settings → Cursor** (or the Cursor card under **Settings → Models**) and click **Sign in**.
3. Select a Cursor model in the model picker.

The older `dsh-cursor-subscription` package uses a different provider id (`cursor-subscription`) and can stay installed, but disabling it avoids two Cursor entries.

## Configuration

All fields are optional: `apiBaseURL` (Cursor HTTPS origin only), `clientVersion` (the agent CLI build announced to Cursor), `openBrowser`, `requestTimeoutMs`, `loginTimeoutMs`, `idleTimeoutMs`, `parkedTimeoutMs`, `modelCacheMs`, `maxFrameBytes`, `maxParkedRuns`, `fallbackContextWindow`, `auxiliaryProvider`, `auxiliaryModel`.

DSH uses Cursor's reported context capacity for auto-compact. When a discovered route has no capacity, `fallbackContextWindow` supplies a 96,000-token budget by default. This budget is configurable. Parked tool streams have a 660-second deadline by default, leaving time for result delivery after DSH's 600-second job wait.

**Token accounting.** Cursor's `turnEnded` counters describe the entire native turn. They are forwarded to DSH only for a fresh one-step run with valid input, output and cache buckets. Resumed tool turns and internally multi-step runs omit this usage sample, so DSH estimates the current context instead of treating cumulative input as a single prompt. Their tokens are therefore absent from DSH's usage totals; the independent account Spent report still shows Cursor's reported charges. Native summary/report cap verification continues to use the turn's reported output. Existing session logs are not rewritten.

**Review regression, 2026-12-17.** Tests reproduce the inflated cumulative baseline against installed DSH 0.3.0-rc.3, then verify estimated pressure remains below the 234,464-token threshold for a 300,000-token route and qualifies for compaction above it. The summary transaction is stubbed in this threshold test; native summary behavior is tested separately with scripted protocol peers. Compacted chat histories rebuild a fresh Cursor run from the DSH log. System instructions are no longer duplicated inside the root rules blob. Hidden or blocked base models cannot reappear through legacy discovery. Temporary `resource_exhausted` errors are rate limits; explicit account-usage errors remain quota failures. A limit after visible output or a resumed step does not trigger automatic retry. Output and parked-event buffers are bounded, and settings discard previous-account billing results after a switch. This review does not reload the live plugin or run paid inference.

## Development

```sh
npm test            # offline protocol, auth, catalog and adapter tests
npm run check       # syntax, manifest, locales, icon, Host/Client Remote contract
npm run vendor -- /path/to/oh-my-pi   # regenerate src/vendor from the pinned OMP commit
```

`src/vendor/` is generated from [oh-my-pi](https://github.com/can1357/oh-my-pi) commit `3165828793938ffd451ca9fc0270677cd53c138c` (MIT, see `src/vendor/LICENSE-oh-my-pi`): its zero-dependency protobuf codec and the Cursor agent protocol schema, with TypeScript types stripped. The auth, discovery, external-executor relay and history-rebuild logic is a Node ESM port of OMP's Cursor provider, adapted to DSH's `LlmAdapter` stream contract. Constants (`client_id`, refresh endpoint, allowed-tools header) were cross-checked against the installed Cursor Desktop 3.32.25.

The account card follows the structure of [dsh-trae-integration](https://github.com/RolandXMR/dsh-trae-integration): a plugin-owned Typert Remote service that accepts the legacy browser Peer and the private Desktop-authenticated Peer introduced in `0.3.0-rc.3`. Other owner/API Peers and direct Host calls remain rejected; no sign-in tool is exposed to the model.

The card also shows billing for the current cycle, exactly as Cursor reports it. The Host makes two read-only dashboard RPCs under the same bearer grant as the model catalog: `GetCurrentBillingCycle` for the cycle and `GetDailySpendByCategory` for the dollars charged per model. Each model lane lists the dollars charged this cycle (**Spent**), and the card shows the cycle total against the account's effective spend limit. **Account** and **Spent** appear as two labelled blocks (`Spent: $432.54 / $1,000.00 (43%)`; the cycle reset date is the block's tooltip), using the same block style as the TRAE card. Nothing is derived: Cursor publishes no per-model price list, so there is no price column. The report does not say whether a request ran in MAX mode, so a model's spend appears on its standard lane. The report is cached for `modelCacheMs`.

## Notes

- Cursor's announcement that its desktop app is now Grok Build states existing agent sessions and third-party models keep working; this plugin targets the Cursor account APIs that the current Cursor Desktop still uses.
- Using a subscription through a third-party client may be subject to Cursor's terms; review them for your account.
- The icon is original artwork (a cube outline with a pointer), not the Cursor logo. Cursor is a trademark of its owner; this independent integration is not endorsed by Cursor.
