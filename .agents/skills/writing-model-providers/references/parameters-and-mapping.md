# writing-model-providers: Parameters, append-only mapping, and opaque replay

Part of [SKILL.md](../SKILL.md).

## Parameter declarations (`ModelInfo.parameters`)

A model declares the parameters it supports in `parameters`; the agent version's `modelParams` / `fallbackParams` are validated against the declarations (strict on save, lenient at runtime), the request carries `req.params`, and the extension maps them to the native request. **Adding a parameter changes only the extension, not the frontend**: the web agent form renders controls straight from the declarations, with the text coming from the `label` / `description` in the declaration.

```ts
interface ModelParameter {
  key: string;                       // a standard knob name, or "<plugin name>.<name>"
  standard?: "effort" | "thinking" | "temperature" | "maxOutputTokens"; // required for standard knobs and equal to key; vendor parameters must not set it
  schema: ParamSchema;               // a restricted JSON Schema subset
  default?: ParamValue;              // must satisfy schema
  label: { zh: string; en: string }; // both required, non-empty
  description?: { zh: string; en: string };
}
```

- **The schema may only be one of these**: `{ type: "string", enum: [...] }`, `{ type: "string", maxLength? }`, `{ type: "boolean" }`, `{ type: "number" | "integer", minimum?, maximum? }`. The kernel validates them itself and does not bring in ajv.
- **Key names**: standard knobs use `effort` / `thinking` / `temperature` / `maxOutputTokens` directly; vendor-specific parameters must be `<plugin name>.<name>`, with the prefix exactly equal to the extension name (`model-fake.style`, `openai-compatible.xxx`). If this is violated the provider is unavailable at load time (`assertValidDeclarations` throws).
- **Standard knob semantics** (uniform across the platform, portable when switching models / fallbacks, rendered specially in the UI):

| Knob | schema | Semantics |
|---|---|---|
| `effort` | `string` enum, a subset of `low|medium|high|xhigh|max` | Thinking depth; the levels are decided by the model |
| `thinking` | `string` enum, a subset of `off|on|summarized` | Thinking mode: `off` disables, `on` enables, `summarized` enables and returns a thinking summary |
| `temperature` | `number` (may have a range) | Sampling temperature |
| `maxOutputTokens` | `integer` (may have a range) | Maximum output tokens; the kernel uses it to override `runtime.maxOutputTokens` (capped at the model limit) |

- **Declare a default only when it matches the provider API's own default**, so that "unset" and "set to the default" behave the same; when the provider default varies by model or can't be looked up, give no default (neither openai's effort nor Qwen's thinking has one). Exception: anthropic's thinking defaults to `summarized` (the provider by default doesn't return thinking text; the platform chooses to return a summary).
- Not every model has every knob: anthropic has no `temperature`; openai declares `thinking` only when the deployment has `reasoningSummary != "off"`. Don't declare or send unsupported parameters.
- The pure functions are in plugin-sdk: `assertValidDeclarations(plugin, decls)` (used in extension self-tests and by the kernel at load time), `validateParams`, `sanitizeParams`. The conformance suite has a `declares valid parameters` case.
- Parameter decisions are recorded in the `model_call` event (`params`, and `droppedParams` when something was dropped), so the request can be reconstructed from the log.

## Provider-side rules (in the plugins repository)

On the isolated tier, reviewed `vendor-region` placements bind their derived origin for that
request only. Bailian workspace hosts need no `permissions.network` entry. Use `redirect: "error"`.
Fixed origins, uncredentialed requests and sockets still need ordinary network approval.

Dialect presets for Chat Completions-compatible services, the native-protocol principle (each provider calls its native API with its own official SDK, never through a compatibility layer, so provider-private capabilities such as thinking signatures, encrypted reasoning items and cache breakpoints survive), the per-provider mapping of each block and the fixtures are author guidance, kept in the plugins repository's skill. The sections below are the parts of the contract the kernel depends on.

## Request mapping is append-only

The kernel guarantees that "the history sent to the model is append-only": the message sequence of an earlier request is a prefix of a later request's (this is also what makes prompt cache hits possible). The extension's mapping must preserve this:

- **Each message's mapping depends only on itself and the request-level settings** (the requested model and its attributes, the request's `tools` and `params`), **and does not look at other messages**: no looking at later messages, no reordering based on later messages, no merging or splitting of messages already sent. Providers write it as a pure function and unit test that "the mapped result of request A is a prefix of the mapped result of request A plus some new messages (request-level settings unchanged)".
  - Cost: when request-level settings change between two requests (for example tools are included from this turn on, or thinking is switched), the serialization of earlier turns changes with them, the provider's prefix cache is invalidated before the change point, and input is billed once more; the history the kernel sees is still append-only, so correctness is unaffected. After M3 brought in tools, watch for this when the tools set changes in the middle of a conversation.
- Mid-conversation `system` messages: if the provider has a native representation that needs no surrounding context, use it (openai converts it in place to a `developer` input item, `midConversationSystem: true`); if the native representation has placement rules and needs to see later messages to decide where to put it, **don't use it**; convert it in place to a user text block `"[system] " + text` and report `midConversationSystem: false`. This is what anthropic does: the placement rules of its native system need lookahead (the position changes when skipped empty turns or failed steps follow), which would rewrite an already sent prefix.
- Provider-private blocks (thinking, reasoning items) are replayed as they are, without rewriting or reordering; ones that can't be replayed (see below) are dropped whole.
- Don't put the history cache breakpoint on "the last block of the last message": on the next turn the breakpoint moves to the new last block, and the bytes of the already sent message change with it. anthropic uses the automatic top-level `cache_control` on the request (the API itself places the breakpoint on the last cacheable block, which takes one breakpoint slot, and is not added when system has already used all 4); openai's cache is automatically prefix-based anyway.
- Parameters the model doesn't support are neither sent nor declared: anthropic declares and sends `thinking` only for models that the Models API reports as supporting adaptive thinking, and takes the `effort` levels from the Models API's per-level `supported`.

## Opaque replay: only replay to the same provider and the same model

`opaque = { provider, model, data }` is provider-private data (Anthropic thinking blocks and their signatures, OpenAI reasoning items containing `encrypted_content`, the output item ids of function_call and message). Rules:

- When producing it, `data` stores the native block as is (it can be put straight back into the next request), `provider` is the extension name, and `model` is **the model id that the next turn will accept it under**:
  - openai uses the **request's** model id (the `model` in the response is a dated snapshot name; labeling by it would never match on the next turn);
  - anthropic uses the response's `model`; when **server-side refusal fallback** (`fallbacks: "default"`) occurs, a `fallback` block appears in the message, and the thinking / tool opaque of the whole message is relabeled with `fallback.to.model` (the model that actually answered), otherwise replaying to the original model on the next turn would be rejected for failing signature validation (R39).
- On replay, put it back as is only when `opaque.provider === this extension && opaque.model === req.model && data != null`; otherwise: a thinking block is dropped whole, and a tool call degrades to a plain call without the private fields (openai drops the output item id). When an agent switches models or goes to a `fallback` model, the history contains blocks from other models; that is normal.
- openai's reasoning models require a replayed reasoning item to **immediately precede the output item it produced**: a text block's opaque stores the message output item's `id` (and `phase`), and when a reasoning item has already been replayed in the same assistant message, the text is replayed as the original message item (`{ type: "message", id, role: "assistant", status, content: [output_text] }`); when no reasoning item was replayed, no id is included (a msg_ id on its own is rejected). The mapping looks only at the message itself and is still append-only. (A provider-side rule; the kernel only carries the opaque data.)
