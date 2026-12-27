# writing-model-providers: Media blocks, usage semantics, and error mapping

Part of [SKILL.md](../SKILL.md).

## Media blocks (`image` / `document`)

User messages can contain `image` (png / jpeg / gif / webp) and `document` (`application/pdf`, `text/plain` / `text/markdown` / `text/csv`), with `source` as `{ kind: "base64", data }`, and an optional attachment name `name`.

- **The gate is in the kernel**: a model receives `image` only if it declares `vision: true`, and `document` only if it declares `documents: true` (when `documents` is true, `text/*` also arrives as document blocks); when unsupported, the kernel substitutes an English text placeholder or inline text, and the extension needn't check capabilities. So **declarations must be accurate**: declare per the official docs or the Models API, and note the source and verification date in a comment. anthropic takes the Models API's `image_input` / `pdf_input`; openai gets it from the deployment config `models[].vision` / `documents` (default false); openai-compatible follows the endpoint model config `vision` / `documents` (default false), and `documents` can be enabled only on dialects whose Chat Completions accepts PDF (`pdfInput`: generic, qwen); deepseek / ark config validation rejects it.
- **The provider's media limits are also enforced by the kernel**, so the extension needn't check again: at most 20 images per request (the newest are kept), PDFs over 100 pages, `text/*` over 50 000 characters (truncated and noted, the same for both sending methods), a single block over `MEDIA_LIMITS` (images 5 MiB, documents 32 MiB, after decoding), or the whole request's media over `attachments.requestMediaBytes`; the kernel replaces these with an English placeholder or truncates. Images are also scaled for the model before they are sent: a PNG / JPEG / WebP over 1 MiB or over 2048 px on an edge goes out fitted to 2048 px, as JPEG (WebP when it has transparent pixels), cached in Redis by attachment id and etag; the stored attachment never changes, and an image block's `mediaType` is the sent copy's (`conversations/model-image.ts`). If the provider still rejects a request with media using `invalid_request` / `context_overflow`, the kernel writes `media_excluded`, and later requests replace those attachments with placeholders; so the extension only needs to map such rejections faithfully to the matching `ModelError`, and must not drop blocks or retry itself.
- **The `vision` purpose** (`ModelCallPurpose` `"vision"`, kind `chat`; kernel `models/purposes.ts`): the model that reads an image for a conversation model without vision, called by `Read`. Its declaration carries `requires: { vision: true }`: a target without `capabilities.vision` is `model.unconfigured` (no fallback; an unmapped purpose gives `Read` its fixed no-vision-model text). The call fires `model.request` with purpose `vision` and its `usage` event carries purpose `vision`; `models.visionTimeoutMs` and `models.visionMaxOutputTokens` bound it.
- **`ref` must not reach the extension**: the event log stores only references, and the kernel resolves them into `base64` when building the request. An extension receiving a `ref` is a kernel bug; throw `ModelError("invalid_request", …)` (not retryable) and don't silently drop it.
- **How references are resolved** (kernel side, the extension needn't do it, but worth knowing when debugging): attachment bytes live in object storage, and a block in the log is only `{ kind: "ref", attachmentId }`. When building the request, the bytes are fetched by reference and checked against the etag recorded at finalize: an attachment that was deleted / expired, an object that's missing, or a size or etag mismatch is a **definite absence** and is replaced by an English placeholder; a transient storage error makes this step retry as a retryable error and does not degrade to a placeholder (Ruling M4, otherwise the same log could not reconstruct the same request). Each `model_call` event's `request.media` records what happened to every attachment (`{ attachmentId, outcome, etag? }`, where outcome is bytes / inline / placeholder_unsupported / omitted / unavailable / too_many_pages / excluded), so the request can be reconstructed from the log.
- **Mapping** looks only at the block itself (still append-only); each official provider's native mapping is listed in the plugins repository's skill.
- **No media blocks in assistant messages**: model output is only text / thinking / tool calls; media blocks in assistant messages are never sent on replay.
- The conformance suite has "user message with image" (run only when the model declares `vision`), "user message with PDF document" and "user message with text document" (run only when it declares `documents`). The samples are generated at runtime by `@capybara-hq/testing` (a 64×64 solid red PNG, a one-page PDF printing a single word); the fixture server recognizes the samples in their native shape and reads the answer from the content (`isPngBase64`, `pdfSampleWord`), so the case fails if the mapping is wrong.

## Usage semantics (`ModelUsage`)

The three kinds of input do not overlap, and the kernel corrects the context estimate and decides when to compact using their **sum**:

- `inputTokens`: **uncached** input (the part that neither hit the cache nor was written to it), not the input total;
- `cacheReadTokens`: input read from the cache; `cacheWriteTokens`: input written to the cache by this call;
- The input total = `inputTokens + cacheReadTokens + cacheWriteTokens`.
- `cacheWriteByTtl` (optional, `{ ttl, tokens }[]`): the writes per lifetime tier from the vendor's per-tier counts; it sums to `cacheWriteTokens` (`validateCacheWriteByTtl`). A request's `cacheTtl` (seconds, one of the model's `ttlOptions`) is mapped to the vendor's field; a model without options ignores it.
- When the provider's input count already includes the cached part, **subtract it first**: openai `inputTokens = input_tokens − cached_tokens − cache_write_tokens` (floor 0); anthropic's `input_tokens` already excludes cache reads and writes, so use it directly.

When the kernel records model usage, it captures current platform rates and currency in the
same write transaction. Conversation `usage` events and `model_usage` snapshots feed reporting.
Missing snapshots mean historical unknown. Providers and `usage.report` subscribers keep the
same usage contract.

## Error mapping

Always throw `ModelError(kind, message, { retryAfterMs?, cause })`. Decide only by the SDK exception class, the HTTP status code and the structured error `type` / `code`, and **never match error message strings**. When `signal` has already aborted, classify as `aborted` whatever the SDK threw.

| kind | Retryable | Typical source |
|---|---|---|
| `rate_limited` | yes | 429; fill `retryAfterMs` when `retry-after-ms` (milliseconds) or `retry-after` (seconds / HTTP date) is present |
| `overloaded` | yes | anthropic 529 / `overloaded_error` |
| `server` | yes | 5xx; `api_error` / `server_error`; an unrecognized error event mid-stream |
| `timeout` | yes | SDK connection timeout, 408, `timeout_error` |
| `network` | yes | connection failure, stream cut off before the end event |
| `auth` | no | 401 / 403; `billing_error`; openai `insufficient_quota` (a 429, but retrying is useless) |
| `invalid_request` | no | other 4xx; **malformed tool arguments** (see below); a 400 for a too-long prompt (anthropic has no dedicated type) |
| `context_overflow` | no | 413 / anthropic `request_too_large`; openai `context_length_exceeded` |
| `aborted` | no | aborted by the caller |

Retryable errors are handled by the kernel's degradation ladder (primary model -> retry the primary model once, waiting `retryAfterMs`, default 1 second, honoured up to 5 minutes or the run's remaining deadline, whichever is shorter, skipping the same-model retry when the wait does not fit -> the agent's `fallback` model); non-retryable errors fail the run directly (error code `model.<kind>`). The cost of misclassifying: labeling a problem with the request itself as retryable wastes retries and switches to the fallback model; labeling a transient failure as non-retryable fails a run that could have succeeded.

**Malformed tool arguments -> `invalid_request`**: throw `invalid_request` when the tool input JSON fails to parse or isn't an object. It is not retryable, so the kernel does not resend the same request or switch to the fallback model for it.
