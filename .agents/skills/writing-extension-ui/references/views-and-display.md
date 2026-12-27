# writing-extension-ui: Tier 1 Views and Tool Result Display

Part of [SKILL.md](../SKILL.md).

## Tier 1: `ctx.ui`

```ts
setup(ctx) {
  ctx.ui.view("tasks", async ({ orgId, accountId, conversationId, locale, signal }) =>
    tasksView(conversationId === undefined ? [] : await readTodos(ctx.db, conversationId)),
  );
  ctx.ui.action("tasks", async ({ actionId, payload, answer, signal }) => {
    // ...
    return { toast: { zh: "已清空", en: "Cleared" } }; // or { view: newView }, or {}
  });
}
// when the data changes:
await ctx.ui.invalidate({ orgId, conversationId, contribution: "tasks" }).catch(() => {});
```

- `view` / `action` can be called only in `setup` (sealed when setup ends), and the id must be in `permissions.ui.views`, otherwise `ExtensionPermissionError` is thrown and an out-of-scope audit entry is written; registering the same id twice throws.
- The identities in the arguments (`orgId`, `accountId`, `role`, `conversationId`) are given by the kernel after authentication: a conversation view has already verified that the caller can access this conversation, and the extension never gets the user's session credentials. Slots outside the conversation are not passed `conversationId` (an agent section gets `agentId`, the platform scope has no `orgId`: narrow on `scope`). `locale` is the web app's current language (`zh` / `en`, default `en`), and text in the view is produced according to it.
- **5 second timeout; both `render` and `action` must respond to `signal`**: pass it to queries and external requests (`fetch(url, { signal })`) and give up as soon as it aborts. After a timeout the user sees a failure and may retry, so a write in an `action` in particular must not keep running to completion after the timeout.
- A failure affects only that one tab (it shows the error and "Retry"); the conversation keeps streaming as usual; the kernel logs a warning and writes nothing to the conversation log. Error codes:

  | Code | Status | When |
  |---|---|---|
  | `ui.not_found` | 404 | extension not enabled / not loaded, contribution does not exist, an embed fetched as a view, the view has no action, the conversation is not accessible (someone else's, nonexistent, another org's, id is not a UUID) |
  | `ui.render_failed` | 502 | `render` threw (the extension's exception message is not echoed) |
  | `ui.action_failed` | 502 | `action` threw |
  | `ui.invalid_view` | 502 | the returned view or toast is invalid |
  | `ui.timeout` | 504 | over 5 seconds (`signal` has been aborted) |
  | `validation_failed` | 400 | a conversation view lacks `conversationId`, an org page carries one, the action request body is over the limit |

- Action request body: `actionId` 1-200 characters; `payload` <= `UI_LIMITS.payloadBytes` in UTF-8 bytes of its JSON (a component action: `componentActionPayloadBytes`); the number of keys and the multi-select length of a form `answer` <= `UI_LIMITS.tableRows`, a single text <= `UI_LIMITS.textChars`. When `{ view }` is returned the web app replaces the view directly (the badge is updated together), and for `{ toast }` it shows `toast[locale]`.
- **`invalidate({ orgId?, conversationId?, contribution })`** (`orgId` required, except for a `platform.page` contribution, where it is omitted): `contribution` is an id in the manifest `ui` (view or embed both work), and `conversationId` must be a conversation UUID. With a conversation it is sent to the conversation topic, and the conversation SSE receives `event: ui` `{"plugin","contribution","queries":true}`; without one it is sent to the org topic, and the org-level SSE `GET /api/v1/orgs/:orgId/ui/stream` receives it; for a platform page it goes to the platform topic and `GET /api/v1/admin/ui/stream` receives it. It crosses replicas through the Redis bus, and the extension needs to do nothing. The kernel first checks the target with one query: this extension is enabled in `orgId`, and when a conversation is given it belongs to `orgId`; if not satisfied it is silently dropped (only a debug log, no error). It is only a "go fetch again" hint, and authorization happens when the view is fetched; a refresh failure should not affect business writes, hence `.catch(() => {})`.
- **Web refresh coalescing**: each view has at most one request in flight at a time; refreshes that arrive in flight, however many, produce just one re-fetch after it completes; the old view is kept during the re-fetch, with no flash back to loading; after the event stream reconnects, all views are re-fetched once (frames may have been missed during the disconnection). So you can call invalidate on every write without throttling yourself.

## Tier 1: `UiView` blocks and limits

The types and `validateUiView` are in `packages/plugin-sdk/src/ui.ts`; the kernel validates every `render` / `action` return one by one, and an invalid one is handled as `ui.invalid_view`.

| Block | Fields | How the web app draws it |
|---|---|---|
| `heading` | `text` (non-empty) | small heading |
| `text` | `markdown` | **Shown in M4 as plain text with line breaks** (Ruling A36): Markdown is not rendered, links are not clickable, raw HTML is treated as text. The field is still named `markdown` and validation still requires links to be absolute http(s) addresses (defense in depth); it will be upgraded when a Markdown component exists |
| `checklist` | `items[{ text, status: pending / in_progress / completed }]` | a checklist; the `in_progress` item is highlighted, `completed` is struck through |
| `keyValue` | `items[{ label, value }]` | key-value table |
| `table` | `columns[{ key, label }]`, `rows[Record<key, string>]` | data table. Column keys cannot repeat; a row cannot have undeclared columns, but may omit columns |
| `code` | `language?`, `text` | monospace code block |
| `image` | `url`, `alt` | **Absolute http(s) addresses only** (<= 2000 characters, Ruling A34); a relative address under the extension's own routes is rejected |
| `chart` | `kind: bar / line`, `series[{ label, value }]` | bar chart / line chart; `value` must be a finite number |
| `actions` | `buttons[{ actionId, label, payload?, danger? }]` (non-empty) | a group of buttons, calling back into `ctx.ui.action` |
| `form` | `form: InputForm`, `actionId`, `submitLabel` | reuses the form fields of `AskUserQuestion`; submitting goes through `action` (with `answer`); it does not submit while a required field is empty |

A view may carry a `badge` (<= 32 characters), shown on the tab, such as todo's "2/4".

- **Limits `UI_LIMITS`**: `blocks` 50; `tableRows` 200 (also the cap on the number of keyValue items, table columns, chart points and buttons); `checklistItems` 100; `textChars` 20000 (the total of all text in the whole view; a form counts by JSON length); `payloadBytes` 2000 (the JSON byte count of a single button `payload`; one that cannot be serialized is also an error). Going over makes the whole view invalid, so truncate yourself and give text such as "N more items".
- **`actionId` is unique across the whole view** (buttons and forms counted together); the action callback uses it to tell sources apart.
- **Danger buttons** `danger: true`: the web app first shows `DangerConfirm` and requires the user to type the button text before running. Mark every delete, clear and irreversible operation. Buttons in a view are never primary buttons (the only primary action on a page is "Send").
- **Use `Object.hasOwn(row, key)` for table cells**, not `row[key]` or `key in row`: a column key may be `constructor` or `toString` and would pick up values from the prototype chain. Follow the same rule when you write your own rendering (such as future IM cards).
- Text in a view is for people: produce Chinese or English according to `locale`. It does not enter the model context.

## The display summary for tool results, `ToolResult.display`

A tool (extension tools and builtin tools) can return in its result a sentence meant only for people, and the tool-call line in the conversation stream shows it instead of the raw input JSON:

```ts
return {
  content: [{ type: "text", text: renderTodos(todos) }],
  display: { summary: { zh: `更新任务清单（${n} 项）`, en: `Updated task list (${n} items)` } },
};
```

- Give both Chinese and English, each <= 200 code points (`validateToolDisplay`); an invalid one is dropped by the kernel with a warning logged, and the result is written as usual.
- The summary goes into the log with the `tool_result` event, so reloading the page restores it; it **does not enter the model context**, and neither rebuilding the model request nor generating compaction records uses it, so anything the model needs must be written in `content`.
- Without a summary (connector tools' are never trusted), the web app falls back to "tool name + the first two fields of the input". Details are in `.agents/skills/writing-tools`.
