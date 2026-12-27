---
name: writing-tools
description: 'Use when changing the kernel tool pipeline or builtin tools (packages/kernel/src/tools), or the tool contract for extensions and connectors: ctx.tools.register, tool keys and descriptions, annotations and policy, command review, ToolError, archiving, InputRequired, ToolSearch, drift, sandbox, skills, sub-agents, web, Platform tool, and hooks.'
---

# Writing tools

This skill covers what core owns: the tool pipeline, policy and approval, archiving, `ToolSearch`, drift review and resume, the kernel builtin tools (`AskUserQuestion`, `ReadToolOutput`, `ToolSearch`, `Bash` / `Read` / `Write` / `Edit` / `Glob` / `Grep` / `Deliver` / `FetchAttachment`, `Skill`, `Agent` / `SendMessage` / `SubagentHandback`, `WebSearch` / `WebFetch`, `GenerateImage`, `CurrentTime`), hooks around a tool call, and the tool contract as extensions and connectors implement it; tested on the `fake-tools-ui` and `fake-connector` extensions of `@capybara-hq/testing` with model-fake. The description and error rules below apply to builtin tools too (the tool design check of `pnpm check` covers `packages/kernel/src/tools/builtins` and the fake extensions). **Writing a plugin's own tools** is in [writing-tools in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-tools), where `capybara-plugin check` runs the same tool design check.

For the extension host (manifest, config, ctx, the multi-replica prohibitions, dual-replica tests) see `.agents/skills/writing-extensions`. Implementations:

- Kernel builtin tools: `packages/kernel/src/tools/builtins` (`AskUserQuestion`, `ReadToolOutput`, `ToolSearch`; the sandbox tools `Bash` / `Read` / `Write` / `Edit` / `Glob` / `Grep` / `Deliver` / `FetchAttachment`
  are in `builtins/sandbox/`; the skill tool `Skill`). See "Kernel builtin tools: sandbox and skills" below.
- `CurrentTime` (`builtins/current-time.ts`, on by default, allow): the local date-time, weekday, zone and UTC
  instant; without `timeZone` the conversation's run context zone (`conversationTimeZone`: latest
  `run_context`, else the org default, else UTC). The clock is the `RUN_CONTEXT_CLOCK` seam. The run
  context carries only the date, so this is how the model learns the time of day.
- Extension tools: the core fake `fake-tools-ui` (tool `write`, model-visible `fake-tools-ui__write`, default allow); the official [`todo`](https://github.com/capybara-hq/plugins/tree/main/plugins/todo) plugin in capybara-hq/plugins (one `write` tool, writes the whole list into the extension's schema, default allow) is the reference for plugin authors and the source of the examples below.
- Connectors: see `.agents/skills/writing-connectors`.

All tool execution goes through the kernel pipeline `packages/kernel/src/tools/pipeline.ts`: resolve `{"$output": id}` references -> ajv validates the arguments -> policy decision (allow / ask / deny) -> **command review** (auto mode: `Bash` / `Write` / `Edit` against the conversation's device) -> write `tool_call_started` -> execute (timeout + abort) -> render the result -> spill oversized results -> write `tool_result`. An extension only "does the work and returns the result"; approval, the command review, timeouts, archiving, audit and redaction are the kernel's job, and **must not be reimplemented in the extension**.

## Three tool sources and keys

The tool name (key) the model sees must match `^[a-zA-Z0-9_-]{1,64}$`:

| Source | key | Naming rule |
|---|---|---|
| builtin | the name itself: `AskUserQuestion`, `ReadToolOutput`, `ToolSearch`, `Bash`, `Skill` | Claude Code's PascalCase names, **no dots** (Ruling M12) |
| extension | `plugin__<plugin>__<tool>`, e.g. `plugin__todo__write` | `spec.name` matches `^[a-zA-Z0-9_-]{1,40}$` (`EXTENSION_TOOL_NAME`); the whole key must fit 64 characters (`plugin-tool-key-length` of `capybara-plugin check` computes it) |
| connector | `mcp__<connectorSlug>__<tool>`, e.g. `mcp__docs__search` | slug `^[a-z][a-z0-9_]{0,23}$`, no consecutive / trailing underscores; the tool name is decided by the remote |

A key that is too long or contains illegal characters is **neither truncated nor guessed**: saving an agent reports `validation_failed`; a connector tool is disabled at install / refresh with the reason written in `issues`. Name tools with lowercase + underscore verb phrases (`write`, `search`, `delete_doc`), and don't write the extension name into the tool name again (the key already carries the prefix).

An agent definition selects tools by reference: `{kind:"builtin",name}`, `{kind:"plugin",plugin,name}` (stored refs keep the field names `kind:"plugin"` / `plugin`; the value is the extension name), `{kind:"connector",connectorId,tools:"all"|string[]}`. At runtime they are resolved live on every step (`ToolRegistry.forAgent`); unavailable tools (extension not enabled, connector disabled / deleted, tool pending review, etc.) are skipped and an English `reminder` is written (`The following tools are unavailable in this run: <key> (<reason>), …`); if the model still calls one it gets `Tool "<key>" is unavailable: <reason>.`, and the run does not fail.

## Extension tools: `ctx.tools.register`

The example is the official `todo` plugin:

```ts
import { defineExtension, ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";

const SPEC: ToolSpec = {
  name: "write",
  description:
    "Create and update the task list for the current conversation. Use it for work with three or " +
    "more steps … Do not use it for a single trivial task.",
  inputSchema: { type: "object", properties: { /* … */ }, required: ["todos"], additionalProperties: false },
  defaultPolicy: "allow",
};

export default defineExtension({
  name: "todo",
  // …
  setup(ctx) {
    ctx.tools.register(SPEC, async (input, call) => {
      // call: { orgId, accountId, ownerAccountId, role, source, agentId, conversationId, callId, idempotencyKey, signal, resume? }
      // …validate, write ctx.db…
      return { content: [{ type: "text", text: "Todo list updated (3 items): …" }] };
    });
  },
});
```

- **Source and identity in the handler.** `ToolSpec.sources` limits a tool to conversation sources (`ConversationSource`; absent = all): in any other source the tool is hidden from the model and listed as unavailable with the reason `Not available in <source> conversations` (`tools/registry.ts`). The handler's `ToolCallContext` carries `source`, `ownerAccountId` (the conversation's owner, `conversations.account_id`), `accountId` (the account that triggered this run: in a group or channel conversation it can differ from the owner) and `role` (the trigger account's org role, `guest` without membership). **Per-member data must be keyed by `ownerAccountId`, and the handler must refuse when it differs from `accountId`**: otherwise a participant could read or write the owner's data.
- **Register only during `setup`**; calling it afterwards throws; names must be unique within an extension; `validateToolSpec` validates at registration (name, non-empty description, inputSchema is an object, `defaultPolicy` may only be `allow` / `ask`).
- **An extension tool is available only in orgs that have enabled the extension** (Ruling A5; model providers follow the same opt-in): an org admin needs `PUT /api/v1/orgs/:orgId/extensions/<plugin> {"enabled": true}`. When not enabled, an agent can still save the reference (only that the extension is registered is checked), and at runtime it is treated as "unavailable" (see above). Connectors are deployment-level and need no per-org enabling. Two more org reasons make an extension tool unavailable: "Plugin <p> needs configuration in this organization" (the org's effective config is invalid) and "Tool <key> is turned off in this organization" (an org admin switched it off: `GET …/orgs/:orgId/extensions/:extension/tools`, `PUT …/tools/:tool`, previewed with the org's agents that selected it and confirmed with a hash, audit `extension.tool_switched`, 404 `extension.tool_not_found`; the agent editor marks it `switchedOff`). The pipeline also refuses a call to a turned-off tool (backstop), and a tool call carries the effective `config` in its context.
- State in the handler follows the multi-replica discipline: persistent data goes in `ctx.db` (todo upserts one row per `conversationId`), not in a module-level Map.
- The handler **must respond to `call.signal`** (the signal merging the call's time limit and the run abort; the limit is `tools.timeoutMs`, or the tool's own `ToolSpec.timeoutMs` cut to `tools.maxTimeoutMs`): pass it to `fetch` / database queries and so on. The kernel races the handler, so a timeout result is returned on time even if you don't respond, but your side effects may still be running.
- Arguments have already been validated against `inputSchema` with ajv (2020-12) before the call; when invalid, the model gets all error paths + the full inputSchema and the handler is not called. In the handler, parse once more with zod to get types, and throw `ToolError` on a parse failure (see below).

## Descriptions and error text (model-visible, always English)

`pnpm check` (`check:tool-design`, `packages/plugin-tools/src/check/tool-design.ts`) checks statically:

| Rule id | Requirement |
|---|---|
| `tool-description` | The `spec.description` of `ctx.tools.register(spec, …)` and of builtin `BuiltinTool` literals is a string literal (may be joined with `+`, may reference a const in the same file), ≥ 20 characters, with no Chinese |
| `tool-error-actionable` | The msg of `new ToolError(msg)` is a literal / template (or a constant or function return value in the same file) and contains one of the suggestion verbs `use` / `call` / `retry` / `check` / `ask` / `pass` / `provide` |

Writing requirements beyond the checks:

- **A description covers three things**: what it does, when to use it, and when not to; for side effects, state them (e.g. "Each call replaces the whole list"). Give every inputSchema field a `description`, and give examples.
- **Errors give facts and a next step**: say what went wrong and what the model should do next (retry with different arguments, call another tool first, ask the user to handle it). Examples: `Invalid todos: pass an array of items with content, status and activeForm, where status is pending, in_progress or completed.`; `Authentication failed for this app; ask the user to reconnect it.`
- Don't echo credentials, internal paths or stack traces in errors; no fuzzy matching ("did you mean to call X").
- Text shown in the UI (form titles, field labels) may be given bilingually as `{ zh, en }` and goes through i18n; text for the model is English only.

## References

Read the reference file matching the area you are changing:

| Reference | When to open |
|---|---|
| [references/policy-and-command-review.md](references/policy-and-command-review.md) | Tool annotations, `defaultPolicy` / `policy_source`, org tool policy, and the auto-mode command review stage |
| [references/results-display-and-resume.md](references/results-display-and-resume.md) | Display metadata (`title`, `keyArgs`, kinds, views), `ToolError` kinds, output archiving (`ReadToolOutput`), and `InputRequired` / resume |
| [references/discovery-drift-and-hooks.md](references/discovery-drift-and-hooks.md) | `ToolSearch` on-demand loading, tool definition drift review, and extension hooks around tool calls |
| [references/builtin-sandbox-and-skills.md](references/builtin-sandbox-and-skills.md) | Sandbox builtins (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Deliver`, `FetchAttachment`), org security rules, and `Skill` catalog/write policy |
| [references/builtin-agents-web-and-media.md](references/builtin-agents-web-and-media.md) | `GenerateImage`, web builtins (`WebSearch`, `WebFetch`), and sub-agent builtins (`Agent`, `SendMessage`, `SubagentHandback`) |
| [references/builtin-platform.md](references/builtin-platform.md) | `Platform` builtin tool, platform operations registry, exclusions, and handoffs |

## Connectors

A connector (`connector@1`) connects a remote service as a connector; the tools are decided by the remote, and the policy, approval, output archiving, drift and `ToolSearch` above all apply as usual. The contract, session lifecycle, auth injection, the circuit breaker semantics of `ToolError`, `connectorData` routing, `inspect`, elicitation and test fixtures are all in **`.agents/skills/writing-connectors`**. The official connector extensions (`connector-mcp`, `connector-openapi`) live in capybara-hq/plugins.

Key points: only `ToolError` with `kind: "unavailable"` counts toward the connector circuit breaker (see above); OAuth is entirely in the kernel, and a connector only does `auth()` / `onUnauthorized()`; the kernel redacts connector tool results and errors using the credentials injected for this call.

## Testing

- Extension tool handlers are unit-tested in their plugin (constructing a `ToolCallContext`); see the plugins repository's skill. In core, the extension-tool path through the kernel runs on `fake-tools-ui`.
- Connector test fixtures (`startFakeMcpServer` / `startFakeOpenApiServer` / `startFakeOAuthServer`) are in `.agents/skills/writing-connectors`; drift detection is in `packages/kernel/test/tools/drift.test.ts`, and `ToolSearch` in `packages/kernel/test/tools/tool-search*.test.ts`.
- Kernel end-to-end: model-fake's `tool:<key>:<json>` directive makes the model call a given tool (such as `tool:fake-tools-ui__write:{"items":[]}`), see `packages/kernel/test/tools/mcp-e2e.test.ts` and the dual-replica acceptance `packages/kernel/test/tools/m3-segment1.dual.test.ts` (approval across replicas, approval timeout, result unknown after killing the worker, before and after extension enabling).
- Sandbox and skill tools: the real kernel + model-fake + the fake sandbox extension (`packages/kernel/test/fixtures/plugins/device-fake`) + SeaweedFS,
  see `packages/kernel/test/tools/sandbox/sandbox-tools.test.ts`, `packages/kernel/test/skills/skills-runtime.test.ts`,
  `skill-write.test.ts`; dual-replica acceptance `packages/kernel/test/sandbox/sandbox-artifacts.dual.test.ts` and
  `packages/kernel/test/skills/m5-segment3.dual.test.ts` (skill change approved across replicas, scripts into the sandbox).
