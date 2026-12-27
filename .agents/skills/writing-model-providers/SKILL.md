---
name: writing-model-providers
description: 'Use when changing the kernel side of model-provider@2 or plugins/model-fake: SDK contract, parameter declarations, model list cache, append-only history, opaque replay, media blocks, usage semantics, ModelError ladder, streamIdleTimeoutMs, conformance tests, and model-fake scripts. Provider authoring is in capybara-hq/plugins.'
---

# Model providers: the kernel side of `model-provider@2`

This skill covers what core owns: the contract as the kernel calls it, capability gating, media limits and placeholders, append-only history and opaque replay as the runtime relies on them, retries and fallback, the conformance suite and fake model server in `@capybara-hq/testing`, and `plugins/model-fake` (it stays in core and is published to npm as `@capybara-hq/plugin-model-fake` for the plugins repository's kernel-level tests). For the extension host see `.agents/skills/writing-extensions`.

**Writing a provider extension** (native SDKs, request / stream / error mapping, dialect presets, fixtures, live-API keys, model patches, the new-provider checklist) is in [writing-model-providers in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-model-providers). The official providers are [`anthropic`](https://github.com/capybara-hq/plugins/tree/main/plugins/anthropic) (Messages API), [`openai`](https://github.com/capybara-hq/plugins/tree/main/plugins/openai) (Responses API) and [`openai-compatible`](https://github.com/capybara-hq/plugins/tree/main/plugins/openai-compatible) (Chat Completions + dialect presets; a bootstrap plugin every deployment installs). A change to the contract or to what the kernel sends them must keep them working: run their tests in capybara-hq/plugins against the changed SDK / testing packages.

The kernel signs Ark ListEndpoints requests and never exposes the AK/SK through plugin APIs or injects them into the environment. In-process code is trusted at the process level and shares kernel memory.

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Model providers:** no retries inside the extension; media limits and placeholders are the
  kernel's. A model has a kind (`ModelInfo.kind`, absent = `chat`); only `chat` (`stream`),
  `embedding` (`embed`) and `image_generation` (`generateImage`) are callable, other kinds are
  list-only. Models are enabled by default and disabled on demand by the platform and per org (the
  kernel refuses a disabled model for agents, purposes and `ctx.models`); calls made for an org
  carry `{ orgId, config }`. Extensions embed through `ctx.models.embed` (needs
  `permissions.models`, an org where the extension is enabled; recorded in `model_usage`,
  delivered by `usage.report` with purpose `embedding`; `generateImage` likewise, purpose
  `image`). Capture the price and currency when writing `model_usage` or a conversation
  `usage` event. Historical reports use these snapshots. Missing snapshots mean unknown cost.

## References

| Reference | When to open |
|---|---|
| [references/parameters-and-mapping.md](references/parameters-and-mapping.md) | `ModelInfo.parameters` declarations/knobs, provider-side rules, append-only request mapping, and opaque replay rules |
| [references/media-usage-and-errors.md](references/media-usage-and-errors.md) | Media blocks (`image`/`document`, limits, placeholders, ref resolution), `ModelUsage` semantics, and `ModelError` mapping/degradation ladder |
| [references/testing-and-model-fake.md](references/testing-and-model-fake.md) | `describeModelProviderConformance`, embeddings/image generation cases, `startFakeModelServer`, and `plugins/model-fake` script syntax |

## Isolated model providers

Catalog 18 allows isolated `model-provider@2` revisions. Provide only this point with no
required or optional dependencies. Only setup checks may accompany the provider. The child
refuses tools and hooks. Declare `permissions.credentialPlacements` for brokered credentials.
For a `vendor-region` destination, bind each operation to a reviewed method and path in the
selected profile. The kernel resolves the region and applies credentials outside the child.
Never retry inside the extension.

On both tiers the kernel estimates each embedding input with `estimateTextTokens`. An estimate
above the resolved listing's `embedding.maxInputTokens`, or a missing or invalid limit at
dispatch, returns `invalid_request` before the provider runs.

## Contract: `model-provider@2`

The types are in `@capybara-hq/plugin-sdk` (`packages/plugin-sdk/src/model.ts`). The extension manifest has `provides: [MODEL_PROVIDER_EXTENSION_POINT_V2]` (that is, `model-provider@2`), and `setup` calls `ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider)`:

```ts
interface ModelProvider {
  listModels(): Promise<ModelInfo[]>;
  /** The event sequence must end with exactly one message_complete; on error, throw ModelError. */
  stream(req: ModelRequest, opts: { signal: AbortSignal }): AsyncIterable<ModelStreamEvent>;
}
```

- `ModelRequest`: `model`, `system` (`{ text, cache }[]`, stable content first, a cache breakpoint after blocks with `cache: true`), `messages` (user / assistant / mid-conversation `system`), `tools`, optional `toolChoice` (`"auto"` / `"none"`), `maxOutputTokens`, `params` (the parameters for this call, see the next section; the kernel has already processed them against the model's declarations: undeclared / invalid entries dropped, defaults filled in).
- `toolChoice: "none"`: in the wrap-up call at the step limit the kernel still sends `tools` as usual (some providers require tools to be declared when the history contains tool calls, and it also keeps the cache prefix stable), but the model must not call tools. The extension maps it to the native field (anthropic `tool_choice: {type: "none"}`, OpenAI Responses / Chat Completions `tool_choice: "none"`); `"auto"` / absent is not sent, and it is not sent when `tools` is empty either; a provider that cannot do this must guarantee it produces no `tool_call` (e.g. model-fake). For a model whose `capabilities.tools` is false, the kernel sends neither tools nor `toolChoice`, and writes a reminder telling the model there are no tools this time, so a model that can really call tools must declare `tools: true`.
- `ModelStreamEvent`: `text_delta`, `thinking_delta`, and finally exactly one `message_complete { content, stopReason, usage }`. The deltas concatenated must equal the text in the final `content`. A truncated stream (the provider's end event was not received) must throw (usually `network`); it **must not** send `message_complete` with half the content.
- `ContentBlock`: `text`, `thinking`, `tool_call`, `tool_result`, and `image` / `document`, which appear only in user messages (see "Media blocks"); `text`, `thinking` and `tool_call` may carry `opaque` (see below).
- `ModelInfo`: `contextWindow`, `maxOutputTokens`, `capabilities` (`tools` / `vision` / `reasoning` / `midConversationSystem` / optional `documents`), optional `cache` (the prompt cache declaration `ModelCacheInfo`: `mechanism` explicit / implicit / none, `ttlOptions` in seconds, `defaultTtl` (required and one of `ttlOptions` when they are non-empty), `ttlIsMinimum`, `refreshOnHit` (true only if a hit refreshes every tier the kernel may select: `defaultTtl` or the smallest option of at least 1800 s; false when unconfirmed), `ttlClock`, `minTokens`, `guaranteed`; absent = `none`; checked by `validateModelCache`), optional `streamIdleTimeoutMs`, and required `parameters` (the parameter declarations the model supports; may be an empty array). The kernel caches `listModels`; on failure the kernel skips that provider and logs it, without affecting other providers.
- Kinds and embeddings: `ModelInfo.kind` is optional (absent means `chat`); `publisher`, `description` and `retiresAt` are display only. A model of kind `embedding` carries `embedding: { dimensions, defaultDimensions, maxInputTokens, maxBatch }` and the provider implements the optional `embed(req, opts)` (`EmbedRequest` `{ model, input, dimensions?, inputType? }` -> `{ vectors, usage: { inputTokens } }`, one vector per input in order; check results with `validateEmbedResult`). Only `chat`, `embedding` and `image_generation` are callable; every other kind is list-only (listed, grouped, can be disabled, never resolved). Before any hook or provider call, the kernel refuses (`ModelError("invalid_request")`) an input whose own estimate (`estimateTextTokens`: ASCII ÷ 4, one per other UTF-16 unit) is over `maxInputTokens`, the same on the in-process and isolated tiers; the estimate undercounts dense ASCII, so the provider's own error stays the backstop. The kernel splits batches by `maxBatch`, bounds each `embed` batch by `models.embedTimeoutMs` and `listModels` by `models.listTimeoutMs`, and resolves a model for a call with its expected kind (streaming needs `chat`, embedding needs `embedding`).
- `ModelCallOptions` (`{ orgId?, config? }`) is passed to `listModels`, `stream` and `embed`: `config` is the extension's effective config for that org (platform deployment config with the org's overridable fields applied; deployment fields are overridable unless `platformOnly`), so an org's own key is used for that org's calls, never `ctx.config`. An overridable endpoint field is fetched through `configUrlFetch` (SDK; `plugin-org-url-net` in `capybara-plugin check`), so an org-set URL goes through `ctx.net`. The kernel caches the model list per effective config (an org copy's key includes the org id; orgs following the platform share one list).
- Per-model validation: an entry of `listModels` that fails validation is dropped with a log, the rest of the list stays. Disabling is the kernel's: the platform and org admins disable models; a provider is on in an org only when the org enabled it (its extension switch on, or a required bootstrap plugin), like every other extension; a disabled or unlisted model is `model.unconfigured` / `agent.model_unavailable` for agents and purposes. When an agent's own model no longer resolves, the degradation ladder goes straight to the `fallback` model (no same-model retry; without a fallback the run ends `run.model_unavailable`); titles, sub-agent tiers and `WebFetch` fall back to the conversation's model when the mapped model is gone.
- Always use `isModelError(e)` / `isRetryableKind(kind)` (duck typing) to check errors, never `instanceof ModelError`: an extension may ship with another copy of plugin-sdk.

An extension has no mutable in-process state: caches such as model info go in `ctx.kv` (with a TTL; bump the key's version when the ModelInfo shape changes), and accumulators within one call are request-local variables.

## Only `@2`

`model-provider@2` is the only major (`@1` was removed before 0.1.0): the kernel refuses to load an extension that provides another major (`extensions/resolve.ts`, `EXTENSION_POINTS` majors). Effort is the standard `effort` knob a model declares in `parameters`. The kernel's model list cache key carries the cache format, the extension version and a digest of the deployment config, so after an extension upgrade or a deployment config change every replica validates against the new declarations immediately and never reads a stale list.

## No retries inside the extension

SDK clients always use `maxRetries: 0`. Retrying, waiting, degrading and `step_reset` are all done uniformly in the kernel; retrying again inside the extension stacks waits, bypasses the 10-second cap, and makes the `model_call` events disagree with the actual number of requests. An extension also must not set its own request timeout to cover for idle streams; that is the kernel watchdog's job (see below).

## `streamIdleTimeoutMs`

When more than the threshold passes between two stream events, the kernel's watchdog aborts locally and treats it as `timeout` (retryable). The threshold is `ModelInfo.streamIdleTimeoutMs`, and when it isn't given the kernel config `runtime.streamIdleMs` (default 60000) is used.

- An ordinary chat model can leave it unset and use the kernel default;
- A model whose reasoning / thinking phase may go a long time without events must set it large: anthropic uses 300000 uniformly (5 minutes); openai gets it per model from the deployment config `models[].streamIdleTimeoutMs`;
- Too small treats normal long thinking as hung and retries repeatedly; too large means a real hang takes a long time to reach degradation.
- The transport follows it (#2295): a `ctx.net.fetch` a provider makes inside its stream without its own `opts.idleTimeoutMs` gets that threshold plus 5 s as its body idle bound (`net/idle-bound.ts`: an `AsyncLocalStorage` around each stream step in-process, `ModelLaneCall.idleMs` in the isolated broker), so the watchdog fires first and the error is the watchdog's `timeout`, never undici's 300 s `UND_ERR_BODY_TIMEOUT`.

## Model or gateway patches stay in the extension

Special handling for a particular model or gateway (a parameter that returns 400 on some models, a gateway that does not support a header) goes **only in the matching extension**, keeping the kernel and the SDK contract provider-neutral. Don't add provider-specific branches to the kernel; the rules for writing such a patch (with its removal condition) are in the plugins repository's skill.
