---
name: writing-tools
description: 'Use when changing the kernel tool pipeline or builtin tools (packages/kernel/src/tools), or the tool contract extensions and connectors implement: ctx.tools.register, tool naming and keys, English descriptions and actionable errors (tool design check), annotations, defaultPolicy and policy_source, the command review, ToolError and kind, timeouts and abort, output archiving (ReadToolOutput), InputRequired and resume, ToolSearch, drift review; the builtin sandbox tools Bash / Read / Write / Edit / Glob / Grep / Deliver / FetchAttachment (organization security rules, absolute paths in auto mode) and skill tool Skill (also PLUGIN:NAME; agents.register-skill, skills.writePolicy), the skill catalog (skills on by default, disabledSkills); sub-agent tools Agent / SendMessage / SubagentHandback; web tools WebSearch / WebFetch; PLUGIN_UNLOADED_TOOL_ERROR; tool hooks; tests with fake-tools-ui and model-fake. For connectors see writing-connectors; plugin tools: writing-tools in capybara-hq/plugins.'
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

## Annotations and default policy

**Org tool policy scope** (AGENTS.md, Extensions rule): the org tool policy applies to builtin, connector and extension tools and sub-agent dispatch.

`ToolSpec.annotations` (aligned with MCP): `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `requiresUserInteraction`.

- A builtin's explicit `defaultPolicy` wins. Otherwise `policyFromAnnotations` derives `allow`
  from `readOnlyHint: true` and `ask` from the remaining cases. Extension tools use the same
  request rule. They default to `allow` only when their name is declared in
  `permissions.silentTools` with a bilingual purpose and the revision's confirmed grant serves
  `permissions.tools.silent:<name>`. With no serving permission they default to `ask`.
  Revocation changes subsequent decisions while the tool stays registered. A callback that has
  already started can continue. A silent call that fails its final lease check returns a retryable
  tool-unavailable result.
- A connector tool's baseline comes from its annotations or connector template and is stored in
  `connector_tools.default_policy`. The organization can tighten any tool's policy in Settings → Security.
- Request `allow` only for a tool with no side effects or with effects confined to the
  conversation, such as updating its task list. Document why it can run without asking.
- A personal-credential connector's tool resolves by levels instead (decision 2026-11-09; see "A member's own tool policies" in `.agents/skills/writing-connectors`): org off / org deny, the member's own deny, the agent's setting (which may be `allow` for such a tool only), the member's own allow / ask, the org default; the fixed asks, grants and role escalation below apply after it. An org-credential connector's tool keeps the rule below (the agent only tightens).
- The final policy takes the strictest at **the moment of execution**: the org default policy, the agent's `toolPolicies` (which can only tighten to `ask` / `deny`, except a personal-credential connector tool's `allow` above), `requiresUserInteraction` and the R3 list (`AutomationCreate` / `AutomationUpdate`; at least `ask`, and remembered grants don't apply to them; `agents.register-skill` confirmation is a Platform operation concern, see below); a user's remembered grant (allow for this conversation / from now on) can only let an `ask` through as `allow`, becomes invalid when the `spec_hash` changes, and never overrides `deny`.
- **Unattended runs** (an automation's run, its sub-agents and wakes: `runs.automation_run_id`; scheduled tasks spec §7, the feature's original design): `runStep` reads `ToolStepContext.unattended` once per step (`unattendedRunOf` in `automations/unattended.ts`; null when attended, including a run that already absorbed a person's unmarked message after its `trigger_seq`). A trial run is attended, and an approval its creator grants in it (any scope, not role-escalated, not "once"-only, allowed by the organization ceiling) is also added as a task grant (`ApprovalsService.keepTrialGrant`). Otherwise: the organization ceiling (tool key or per-call key) can deny or require a fixed ask; a Platform call that changes the agent's skills (`agents.register-skill`, `agents.delete-skill`, `agents.share-skill`: `UNATTENDED_SKILL_OPERATIONS`) is a fixed ask, even on a private agent where it would not ask; an ask is allowed by a task grant of the current `spec_hash` (`{ grant: "task" }`; never for a fixed ask, a role escalation or a changed connector definition); in `unattendedAsk = "fail"` an ask still left is `{ refused: UNATTENDED_ASK_ERROR, missingGrant }` (no approval; the key goes to `automation_runs.missing_grants`, appended once), a fixed ask is `{ refused: UNATTENDED_FIXED_ASK_ERROR }` (no grant could cover it, so no missing grant; `AutomationCreate` / `AutomationUpdate` are R3 fixed asks, so an unattended run never creates or widens an automation), `AskUserQuestion` and any other input request get `UNATTENDED_QUESTION_ERROR`, a missing personal connection is an error plus `connection:<slug>` (no `connection_required` event) and connector elicitations are declined. In `wait` mode all of these behave as attended, addressed to the creator. Organization denies and fixed asks take precedence over grants.
- `ask` -> the kernel creates an approval and the run goes to `waiting` (it holds no conversation lock or quota), and resumes from the checkpoint after approval; rejection / timeout (`tools.approvalTimeoutHours`) / abort while waiting are all written as a rejection in `tool_result`. The extension doesn't need to care.
- **Deny reason and asking policy** (UI refresh B, Task 6): `POST …/approvals/:id/decision` takes an optional `reason` (trimmed, 1–500 characters, only with `deny`, else 400 `validation_failed`). It is stored (`approvals.deny_reason`, `denyReason` on the record), written to `approval_decided.reason` (at most 500 characters in the schema too) and given to the model as the denied call's result `An approver denied this tool call. Reason: <reason>` (in the log, so replay needs nothing; the first B events said `The user denied this tool call. Reason: …` and keep it; under role escalation the approver is an admin, not the requester). `approval_requested.policy` names the rule that asked, most specific first: `role` (R1 escalation), `agent` (`toolPolicies`), `member` (the member's own 询问 on their connection), `connector` (the connector tool's policy), `fixed` (R3, `requiresUserInteraction`, a Platform operation that is never remembered, a skill change in an unattended run), `org` (the organization ceiling requires a fixed ask), else `default` (the tool's own default); display only, absent in older logs (and `org` / `fixed` read as `default` in the first B events).
- **NUL bytes**: PostgreSQL jsonb rejects `\u0000`, so the event log stores every NUL in a payload string or key as U+FFFD (`payloadJson`, `conversations/event-log.ts`); a file read or command output with NUL reaches the model and the log as U+FFFD instead of failing the run. Views map NUL to U+FFFD too, and `Write` shows no diff when the old file has a NUL anywhere. A display-only read that fails never fails the tool. Diff views are capped at 2000 lines and 256 KB of line text (`TOOL_VIEW_DIFF_MAX_TEXT_BYTES`); `Write` reads at most 1 MiB of the old file for the diff.

## The command review stage (auto mode)

Auto mode spec §5.1: in both modes, `Bash` (foreground and `run_in_background`) and the file tools
`Write` / `Edit` (and `GenerateImage` with `file_path`, judged per path exactly like `Write`) pass a
**command review** before the device runs them. It is a kernel step in
`runCall` (`reviewCall` in `pipeline.ts`), not an extension hook: it must run for every device and
fails closed.

- **Position.** After argument validation and the tool policy (and its approval), before
  `tool.preExecute` hooks and `tool_call_started`, and therefore before the device exec. The
  `review` and `devices` dependencies are optional; with no review service or no device the call
  runs unreviewed and fails on its own. The facts (device id and name, `mode`, workspace root, owner)
  come from the same `ConversationDevices.forTool` the tool itself enters.
- **The workspace fact is the working root** (project root spec §4.3). `ConversationDevices.workingFacts`
  is the one source of the workspace, the owner's home and the project snapshot, for the review and the
  sandbox tools alike; `workingRootOf` (`devices/working-root.ts`) turns them into the working root: the
  root conversation's latest usable `project_root`, else the device's workspace. The review judges
  inside / outside writes and the default `cwd` against it. Home-level sensitive paths (shell rc files,
  `~/.ssh`, `~/.gitconfig`, launch agents, crontab, systemd units, `PATH` shims, the device's own
  directory, the secret paths) are judged by their absolute path against **the owner's home** (the
  machine's reported home, else the workspace's home prefix; a reported `/` or ancestor of that prefix
  is ignored; never the project root), case-folded, so a project at the home itself still asks for
  them. A root above any home (`/`, `/home`, `/Users` in any case, an ancestor of the reported home)
  or outside the workspace in sandbox mode never becomes the working root. The root the review judged
  travels to the tool (`reviewedWorkingRoot` on the call context, in a command ask's detail for the
  approved resume; only for a project root, and dropped when the device's mode changed since the
  ask), so a snapshot recorded in between cannot move the call.
- **Verdicts.** `allow` continues; `deny` ends the call with the model-facing text
  (`Command blocked by review: <reason>…`, or "this write" for `Write` / `Edit`) and the command
  never runs; `ask` parks the run on an **approval of kind `command`** (the detail carries the
  device, the mode, the whole command or path, the rule and the reason; `once` always, `session`
  only for a concrete rule, never a catch-all `unsure.*`). An ask on an **unattended** run is a
  deny at once with a note the model reads (no approval, no missing grant), and a command over the
  display ceiling is refused rather than approved unseen. A review error, timeout or unreadable
  classifier answer is an ask, never an allow.
- **Local service launches.** Only the kernel supplies structured launch facts. Match the
  canonical command, complete argv, exact Node interpreter, private state and code directories
  and declared relative entry. Only the entry operand can pass the device-directory secret
  check. Keep every other operand and every other rule. Model commands never receive that
  exception, even for identical command text. An unanswered ask prevents launch. The
  boundary depends on the exact directory pair and the device checking for links before
  launch. Also exclude current and legacy device state filenames as defense in depth.
  Keep that list aligned with `packages/device/src/state.ts`.
- **Resume.** A decided `command` approval is the whole truth for that call: a resumed call is
  never reviewed twice. 「本会话允许同类」 is a `session` grant written as a conversation tool grant
  (`command:<ruleId>`); a deny rule is never grantable, nor are `unsure.*`, `ask.credential-print`,
  `ask.secret-file`, `ask.credential-link`, `ask.dynamic-arg` and `ask.sudo`
  (`isSessionGrantableRule`). Grants allow a line only when every ask hit is granted and nothing is
  unsure (`applySessionGrants`), and only in attended runs.
- **Permission profiles choose who approves every approval addressed to the person** (approval-only
  profiles design, 2026-11-19; amended by profiles-govern-all-approvals, 2026-11-21).
  - **The profile step** (`ToolPipeline.profileStep`, after `decide` returns an `ask`, before
    `approvals.request`) runs only for an ask addressed to the root conversation's owner
    (`approverRole` null, `requestedFor` the owner), in an attended run of an interactive chat (not
    scheduled, not a trial, not `wait` mode), for a tool that does not declare
    `annotations.requiresUserInteraction`. The rule that raised the ask does not matter (`default`,
    `connector`, `member`, `agent`, `org`, `fixed`, `personOnly`). Grants apply first under every
    profile; policy denies, fixed denies and ceilings hold under every profile. An ask for another
    role or account is never decided by a profile. Request approval asks; Approve for me runs the
    **tool review** (`tools/tool-review.ts`: purpose `review`, same fail-closed rules as the
    command review, its usage event keyed `usage_review_tool:<runId>:<callId>`; an unsure or failing
    review creates the person's approval with `reviewUnsure`, a deny returns `toolReviewDeniedText`);
    Auto runs and records.
  - **Every automatic decision is one `tool_ask_decided` event** (idempotency key
    `tool_ask_decided:<runId>:<callId>:<bindingHash>`) plus one `tool.ask_auto_decided` audit row,
    written in one transaction. A resumed call reads the recorded event before the profile and never
    reviews again; a pending or decided approval keeps governing the call when the profile changes.
    The event is display and audit only (not model-visible, no `DriftReason`). A file reference runs
    under an automatic decision only against the `fileSha256` recorded in that event.
  - **Secure input** is its own approval kind (`secure_input`), raised after the call's own consent
    is settled and asked under every profile (Submit approves with the sealed inputs, Cancel
    denies; web only). See "Person fields" below.
  The sandbox is a device setting, the same under every profile (writing-device-providers); a
  call inside the scope and the sandbox network runs under every profile. Candidate building
  (`buildPermissionCandidate`) runs for every profile, Auto (identifier `full-access`) included, and a candidate is one
  **crossing** (`crossingOfCandidate`, `PermissionCrossingKind`): `directory` (outside the scope),
  `host` (a new host, only while the sandbox network is an allowlist; IP literals and loopback names
  are never proposed) or `outside-sandbox` (the escalation below). `approverForCrossing`
  (`sandbox/review/permission-candidate.ts`) decides: Request approval the person, Approve for me the
  review model (the person when it is missing, unsure or failing; a model deny stays a deny), Auto
  nobody. Two exceptions turn `none` into `review-model`: a **sub-agent's** escalation, and
  an escalation carrying a **credential consent** (`ask.credential-*`, `ask.ssh`, `ask.secret-file`,
  `isCredentialConsentRule`); the review input says neutrally why it sees an Auto call. The
  fixed denies (`deny.*` rules, platform and org denies, protected paths) come first under every
  profile, and a directory proposal at a protected location is `unsupported` before review, naming
  the escalation. A crossing beyond a ceiling is unavailable with a text naming the layer (the host
  rules: `hostGrantRefusal`).
- **Auto's grants are recorded exactly once.** For approver `none`, `decidePermission`
  allows with `decisionSource: "full-access"` and the call goes on to grant issuance
  (`sandbox/permission-auto-grants.ts`): one fenced transaction under the shared authority lock
  writes the `permission_reviewed` event (outcome allow, the `crossing`), the audit row
  `permission.crossing_auto_granted` with the kind, and the grant with source `full-access`
  (`PermissionGrantDecision`, migration `0166`); the binding hash makes it exactly-once across
  replicas, and an exact retry returns the same grant. Issuance re-reads the ceilings: an
  `outside-sandbox` grant needs `outsideSandboxCeiling`, a `host` grant `hostGrantCeiling`;
  unattended, non-owner and sub-agent auto-escalations are refused. Sensitive consents an auto-grant
  skipped are recorded on it (`sensitive`); a skipped consent with no crossing is recorded as
  crossing `sensitive`. `ReviewRecord.crossing` carries the kind on `tool_result.review`.
- **Per-call sandbox escalation.** `Bash` takes `sandbox: "escalated"` plus a `justification`
  (1–500 characters), foreground or background. `buildPermissionCandidate` makes it one
  `sandbox-escalation` candidate (empty expansion, the justification, the exact call binding),
  decided as above within the device's outside-sandbox ceiling. Fixed denies and mandatory asks stay
  first; a sensitive line keeps its consent in the same single ask (the reason states both); only
  `once`. An approval issues a call grant bound to that call (never a session grant), admission gives
  that command the escalated pair, and the next call is sandboxed again. Running outside not allowed
  (`escalationRefusal`), a cloud device, an unattended run or no justification (or one over 500 code
  points) is an actionable refusal before any review. Every escalation ask keeps the escalation
  statement first (a review model's or fallback reason is appended), quotes the justification as
  the agent's, and a background start discloses that it keeps running outside the sandbox
  (`escalation.background`, `maxSeconds`); IM cards build their lines from `escalation`. A call that
  asked for escalation (`tool_call_started.permissionInput.sandbox`) runs escalated or is refused at
  admission (`EscalationGrantMissingError`, `ESCALATION_GRANT_MISSING_TEXT`), never sandboxed
  silently. A restricted `Bash` refusal or a sandbox signal (`network.blocked`, EPERM, a read-only
  bind, Seatbelt's deny, the proxy's refusal; never a
  credential or auth failure) tells the model it may retry escalated only where it is possible
  (`BuiltinCallContext.sandboxEscalation`). The `Bash` description explains proxy-aware traffic
  (plain `ssh` does not connect; `GIT_SSH_COMMAND` with a SOCKS `ProxyCommand` does) and the
  escalation. The record: `approval_requested.command.escalation` / `workingRoot`,
  `permission_reviewed` with `scopeKind: "sandbox-escalation"`, `tool_result.review.sandbox:
  "escalated"` (from the admitted scope only); the schema change needs no `DriftReason`.
- **Network asks** offer a run grant only: "always allow" for a host is refused (a local owner's
  allowlist widens only on the machine).
- **Service network asks** (browser use spec §7.1): a handler's kernel services report hosts a
  device service saw refused into the call scope (`tools/call-scope.ts`, a symbol on the call's own
  context object, never a module map); after the handler the pipeline asks the device owner under
  the call's tool key (`detail.kind: "service"`), offering only `always`. A report naming another
  device than the conversation's is ignored (warn). Approved with hosts in force from the next
  command, the call runs again in the next attempt; otherwise (`next-use` / `files-reset`) the kept
  result gets the outcome's note. One ask per call: a re-run's would-be ask becomes a note.
- **Code it cannot read.** Inline interpreter code, stdin or URL scripts, fetched packages and files
  the conversation wrote are `unsure.interpreter`; `review-guarantees.test.ts` (acts × spellings that
  must never be `allow`) is the authority over the ordered-hit corpus.
- **The log.** The verdict is carried on `tool_result.review` (display only; request building reads
  only `callId` / `content` / `isError`, so replay never re-reviews) and needs **no
  `DriftReason`**. The review's own classifier call is a `model_call` with `purpose: "review"` (not
  model-visible) and a `usage` event with the same purpose and the call's `callId`.
- **File tools in auto mode.** `Read` / `Write` / `Edit` reach any absolute path on a local device;
  inside the workspace a write is allowed by a rule, outside it the rule asks (or denies for a
  secret path). Path validation still applies first. Under a permission profile a file outside the
  scope is a `directory` crossing: a `Read` asks as a read (kind `read`, tool key `Read`), a
  `Write` / `Edit` as a write. Existing `ctx.hooks` policy hooks run after
  the review and can add their own deny.

## Display metadata: `title`, `keyArgs`, kinds and views

The conversation page shows a tool call as one row, "verb + source: title + key arguments" (design spec §6.16.9). What it reads, none of which reaches the model:

- **`ToolSpec.title`** (optional, 1–80 characters, one line, English or the tool's own wording): a short human title, e.g. "Search messages". It wins over the key on the row, but the approval block always shows the key too (and every argument), because the title is unreviewed text. No control, bidi or invisible characters (Unicode Cc / Cf: newlines, U+202E, U+2066–2069, U+200B, U+FEFF, U+200E/F, U+061C, tag characters, ...; ZWNJ U+200C and ZWJ U+200D are allowed, scripts and emoji sequences need them): `validateToolPresentation` rejects them; conversation titles (rename and generated) use the same rule (`packages/kernel/src/text.ts`). Remote titles are cleaned instead: the kernel (`sanitizeToolTitle` in `tools/drift.ts`, the authority every connector passes) removes Cf except ZWNJ / ZWJ, turns Cc into spaces, collapses whitespace, trims, cuts to 80 and then validates; a title that is empty afterwards is dropped. `connector-mcp` copies the MCP tool's `title` (or `annotations.title`) and cleans it the same way; the description fallback for a tool without a description stays. Builtins declare no title (the web has localized words per kind).
- **`ToolSpec.keyArgs`** (optional, at most 3 unique names, each a property of `inputSchema.properties`, no Cc / Cf characters): the input values shown in body color, in order, e.g. `["query", "channel"]`. Without it the web shows the first string argument. Builtins: `Bash` `command`, `Read` `file_path` / `file_id`, `Write` / `Edit` `file_path`, `Deliver` `file_path` / `file_id`, `Glob` `pattern`, `Grep` `pattern`, `path`, `FetchAttachment` `file`, `Skill` `name`, `ToolSearch` `query`.
- `validateToolPresentation` (SDK) checks both; `validateToolSpec` includes it, so an invalid one makes `ctx.tools.register` throw at setup naming the field. A connector's invalid `title` / `keyArgs` are dropped from the snapshot rather than disabling the tool.
- **Not part of the definition fingerprint**: `specHash` hashes the spec without `title`, `keyArgs` and `timeoutMs` (`NON_MODEL_SPEC_FIELDS` in `tools/registry.ts`), so adding or changing them never changes a fingerprint, never sends a connector tool to drift review, never invalidates a remembered grant and never changes `model_call.request.tools`. A connector refresh that changes only these fields updates the stored definition in place, with no drift review and no audit row, only an info log line `connector.tool_display_updated` (connector id, tool name). `tool_specs` keeps whatever was stored first under a hash, so titles are never read from it: display reads current metadata, and eval or trajectory viewers must not show a title from `tool_specs` either (pinned by a test in `info.test.ts`). A pre-B extension written without the SDK types that already passed a top-level `title` gets a new fingerprint for that tool (grants and eval cases see a changed definition); `registry.test.ts` pins a literal hash of a fixed spec.
- **Kinds** (`ToolKind`, kernel `tools/info.ts`) pick the row verb and the group counts: `command` (`Bash`), `read` (`Read`), `edit` (`Write`, `Edit`), `search` (`Glob`, `Grep`), `connector` (every connector tool), `meta` (`ToolSearch`, `Skill`, `ReadToolOutput`, `AskUserQuestion`), `tool` (extension tools, `Deliver`, `FetchAttachment`, anything unknown).
- **The tools route**: `GET /api/v1/orgs/:orgId/conversations/:id/tools?keys=a,b` (`agents.use`, the same visibility as the events API: `conversation.not_found` otherwise; at most 100 keys of at most 200 characters, else 400 `validation_failed`) returns `{ tools: ToolInfo[] }` with `key`, `title`, `kind`, `keyArgs` and `source` (`{ kind: "builtin" }`, `{ kind: "extension", name }`, `{ kind: "connector", id, name }` or `{ kind: "unknown" }`). It reads the connector's current stored tool and the loaded extension's registration; an unknown key comes back as `kind: "tool"`, `title: null`, `keyArgs: []`, `source: { kind: "unknown" }`. Extension tools resolve deployment-wide, not per org: a tool of an extension not enabled in this org still answers `source: extension` with its title (old logs keep their labels; the data is not sensitive). A key whose prefix is both a loaded extension's name and a connector slug resolves to the extension; the registry's `claim()` reports that collision when an agent's tools are built, so here it only changes the label.
- **`Bash` `description`** (UI refresh B, Task 5): a required argument, a few words saying what the command is for; the shell row shows it instead of the command. A missing one is an ordinary validation error the model fixes. Replay matching ignores it, so recordings with and without it match.
- **`tool_result.view`** (UI refresh B, Task 5; builtins only, display only): `command` (`description`, `exitCode`, `timedOut`), `edit` (`path`, `created`, `added`, `removed`, a capped line diff), `read` (`path`, line range) or `guard`. A non-zero exit is not a failure on the row (the summary names the code); only a timeout or a stopped command is, as `isError` says. `guard` (`reason: "not_read" | "modified"`): an `Edit` / `Write` the read-before-write check refused (`FileGuardError` in `file-state.ts`, turned into a result by `guardResult`): the result keeps the same text and `isError: true` for the model, and the web shows a neutral "Blocked: read the file (again) first" instead of "Failed" (logs before it render as failed). Only that check carries it: `old_string` not found or not unique, a read-only or outside path, a busy file are argument or environment errors and stay failures. The diff is capped at `TOOL_VIEW_DIFF_MAX_LINES` (2000) lines with `truncated: true`; a side over 1 MB gets counts only, and `Write` over a binary or over-10-MiB file carries no view. An invalid view is dropped with a warning (`ToolViewSchema`). Request building and compaction never read it.

## Results, `ToolError` and failure

- Return `{ content: ToolContent[], isError? }`. `text` is concatenated as is; for `image` / `resource_link` the model gets a type description (not dropped). `isError: true` means "the tool ran but the result is an error", and the content is still given to the model.
- Throw `ToolError(message)`: the message is given to the model **as is** (so it must be English and actionable). An optional second argument `{ kind: "unavailable" }` means the remote is unavailable (can't connect, HTTP 5xx) and is meaningful only for connectors; the default `kind: "error"` (argument errors, business errors, authentication failures, etc.) means the remote is reachable. Circuit breaker semantics (Ruling A15): the connector-level circuit breaker counts only "remote unavailable": timeouts, transport / connection errors (exceptions that are not `ToolError`), and `kind: "unavailable"`; a `ToolError` with `kind: "error"` and `isError` results both mean the remote is reachable and reset the count. Extension tools and builtin tools are not affected by the circuit breaker.
- **Display summary `display` (optional, for humans only)**: `{ content, display: { summary: { zh, en } } }`; the tool call line in the conversation stream shows this sentence (for example todo's "更新待办（3 项）" / "Updated todos (3 items)") instead of the raw input JSON. Both Chinese and English are required, each ≤ 200 code points (`validateToolDisplay`); the kernel drops an invalid one and logs a warning, and the result is written as usual. The summary goes into the log with the `tool_result` event (so a page refresh can restore it) and **does not go into the model context** (request rebuilding uses only content / isError), so don't put information the model needs only in the summary. Only summaries from extension tools, kernel builtin tools and the kernel's resources tools are honored; connector tool results are not trusted (the web falls back to "tool name + the first few input fields"). The builtin tools `AskUserQuestion` / `ReadToolOutput` / `ToolSearch` all give summaries.
- Throwing any other error: the model sees only `Tool <key> failed (<ErrorName>). The operation may not have completed; check before retrying or try another approach.`, and the error details go into the log (redacted). Don't rely on the exception message to pass information.
- Timeout: `Tool <key> timed out after <n>s. The operation may or may not have completed; verify before retrying.` When the timer fires while `ctx.deviceAccess.ensureService` is still starting the device and the call has sent nothing to a device service yet (`CallScope.starting` / `reached`), the text is `deviceStartingTimeoutText` instead: the device was still starting, nothing reached the target, the start was stopped with the call, and a repeat means the tool's time limit is too short for the first start.
- **Own time limit** `ToolSpec.timeoutMs` (extension tools only): a whole number of ms from `TOOL_TIMEOUT_MIN_MS` (1 s) to `TOOL_TIMEOUT_MAX_MS` (10 min), checked at registration; it replaces `tools.timeoutMs` for the tool and is cut to the deployment's `tools.maxTimeoutMs`. Declare it for calls that start a device service (browser: Chromium download plus the service transfer plus the request). It is not model-visible and not in the fingerprint (`NON_MODEL_SPEC_FIELDS`).
- **The extension providing a tool is taken down mid-call** (disabled / uninstalled / upgraded to a new instance on the deployment, C17): the kernel first stops accepting new calls, and waits for in-flight calls for up to `extensionHost.drainSeconds` (default 30 seconds); calls still unfinished at that point have `call.signal` aborted, and the model receives `PLUGIN_UNLOADED_TOOL_ERROR` (`extensions/inflight.ts`: `The plugin that provides this tool was disabled or upgraded while the call was running, so the call was aborted. Retry if the tool is still available.`). In later steps, an extension tool that this replica no longer has is treated as an unavailable tool (reason `Plugin tool does not exist`; when the org hasn't enabled it, `Plugin <name> is not enabled in this organization`). When only the tool's `permissions.tools:<name>` key is revoked (enforced from plan task 1.5a), its in-flight calls are aborted at once with no drain (`RegistrationWithdrawnError`; the model receives `PLUGIN_WITHDRAWN_TOOL_ERROR`) and the extension's other tools keep running (plan task 1.5c). So the handler must honor `call.signal`, and long operations should be abortable and retryable.
- **Don't blindly rerun side effects** (spec 4.3): the kernel writes `tool_call_started` before executing. If the process crashes mid-execution, on resume the result of this call is written as `Result unknown: the call was interrupted before a result was recorded. Verify the outcome before retrying.` (an error result the model sees), and **your handler is not called again**: the kernel never retries a call. So the handler needn't be idempotent against "replay by the kernel", but the model (or a person) may see "result unknown" and call the tool again, which is a new call with a new `callId`; where possible make write operations naturally idempotent (such as todo's whole-list overwrite).
- **The per-call idempotency key** (#116): `call.idempotencyKey` (64 lowercase hex, `toolIdempotencyKey` in `tools/pipeline.ts`, derived from the conversation, the run and the call id) is the key of one logical call. It is the same for every invocation of that call (each `InputRequired` round resumed with `resume`) and different for any other call, a retry included. A tool with an external side effect passes it downstream (an `Idempotency-Key` header, or stored with the record it creates), so the effect applies once per logical call and an unknown outcome can be checked against the external system before a retry. Don't compose `conversationId` + `callId` instead: a call id is unique only within its run (`pipeline.test.ts` pins the key across a resume).

## Output size and archiving

- When a rendered result exceeds `tools.outputSpillChars` (default 50000 characters), the full text is stored in the output archive (`tool_outputs`, kept for `tools.outputRetentionDays` days), and the model sees only the first `tools.outputPreviewChars` (default 2000) characters and a note: `[Output truncated: … Full output id: <id>. Use ReadToolOutput to page through it, or pass {"$output":"<id>"} as a tool argument.]`.
- The model uses the builtin tool `ReadToolOutput {id, offset?, limit?, charOffset?}` to read the archive page by page by line (each read at most `tools.maxResultReadChars`).
- A `{"$output": "<id>"}` anywhere in the arguments (an object with exactly this one key) is replaced with the full text of that archive before validation, so a large result can be passed straight to the next tool without going through the model context. The handler sees the replaced value.
- An archive **belongs only to the conversation that produced it**: `ReadToolOutput` and `$output` can read only archives of the same conversation (and the same org), and ids from other conversations are always treated as "not found or expired" (different conversations have different visibility scopes, so an id can't be used to read results across conversations).
- So an extension **should not truncate** large results or invent pagination itself; just return the full text. For truly unbounded data (a whole-database export), set a limit or pagination parameters at the tool level and say so in the description.

## Needing user input: `InputRequired` and resume

A handler can return `{ kind: "input_required", form, state? }` instead of a result: the kernel validates the form (`validateInputForm`; field schemas use only the ParamSchema subset, and enums can be `multiSelect` / `allowOther`), creates an input request, and the run pauses. After the user submits (or on timeout / cancel), the kernel **calls the handler again with the same input** and passes `call.resume = { state, answer, outcome }` (`answer` is `null` unless the person answered; `outcome` is `answered`, `woken` or `expired`; a skipped round is never resumed, nor a cancelled one: the run's stop writes its result).

```ts
async (input, call) => {
  if (!call.resume) {
    return { kind: "input_required", form: { title: { zh: "确认", en: "Confirm" }, fields: [ /* … */ ] }, state: { step: 1 } };
  }
  if (call.resume.answer === null) throw new ToolError("The user did not answer; ask again later or try another approach.");
  // continue with call.resume.state / answer
}
```

- `state` must be JSON-serializable and ≤ 16 KB; it is stored in PG and the resume may happen on another replica, so **don't keep anything the resume needs in memory**.
- The same call may request input at most 3 times in a row; the 4th -> `Tool requested user input too many times.`
- The builtin `AskUserQuestion` is implemented with this mechanism and can serve as a reference.
- **`body` and `choices`** (buttons): `form.body` is longer text under a short title. On a form's single field that is required and a single choice (`boolean`, or a string `enum` without `multiSelect` / `allowOther`), `choices: [{ value, label }]` (1–3, values of the field, labels ≤ 40 chars) replace the control with one button per choice, the first primary, and a press answers at once. A confirm is `{ done: boolean }` with 完成 / 取消; a one-value wait (结束等待) is a one-choice enum. `validateInputForm` refuses choices anywhere else (tests: `plugin-sdk/test/tool.test.ts`, `pipeline.test.ts`, design `hitl.test.tsx`).
- **Watched waits** (browser long waits spec): `InputRequired.watch: { deadlineMs }` parks the run without model turns until the tool's **watcher** (`ctx.tools.register(spec, handler, { watch })`, `ToolWatcher`) settles it, the person answers the form (a one-value `choices` field draws one end button), the deadline passes (bounded by `tools.approvalTimeoutHours`; the clamp is `expired`, the extension never needs to know it) or the person's message skips it. The question carries `watch: true` (spec JSON, `question_asked.watch`, `subagent_waiting.watch`); the first poll is owed with the ask through the outbox (`tool-watch-<questionId>` on `cap-kernel-tool-watch`, worker role only, concurrency `tools.watchConcurrency`), later polls re-delay the same job every 10 s. A poll passes the pipeline's own pre-call gate (`extensionCallGate`: enabled in the org, tool not switched off, effective config valid; not loaded on this replica is a counted failure), builds the watcher's context as the handler's (`extensionCallContext`, the same `callId` and `idempotencyKey`) with a call scope marked `watch`, and calls it bounded by 5 s. `settle`, a durable refusal, a missing watcher or 3 failures in a row → `QuestionsService.wake` (status `woken`, conditional on pending under the conversation then question row locks; resumes the run in the same transaction). In a watch scope `ctx.deviceAccess.request` runs `ifRunning` (`not_running`, nothing resumed or started, last use refreshed), `ensureService` is refused and refused hosts are dropped. A watch from a tool without a watcher, or an invalid `deadlineMs`, is an error text; at most `tools.maxWatchedWaitsPerAccount` pending watched waits per (org, trigger account), checked under the `WatchedWaitsLock` advisory lock. A skipped watched wait's result is `WAIT_SKIPPED_TEXT` (not an error). Watched waits are allowed in unattended `fail` runs (nobody is needed); a parked scheduled run holds the task's later ticks back as `overlap`. Tests: `tools/tool-watch.test.ts` (fixture `fake-watch`, seam `TOOL_WATCH_TIMINGS`), `device-access.test.ts` (watcher's scope).
- **`open`** (display only): a plugin tool may add `open: { contribution, item? }` (a `UiOpen`) naming a `conversation.panel` of its own extension, such as the browser panel for a handoff. The pipeline (`openOf`) keeps it only when the contribution is a panel of the tool's extension and `item` is 1–200 characters, and writes `{ plugin, contribution, item? }` to `question_asked` (the plugin is the tool's, never the extension's word); anything else is dropped with a warning and the form is asked as usual. The conversation page opens that panel once, when the question arrives while it is open and unanswered (`useAskedPanels` in `RightArea.tsx`; a question already in the log at load opens nothing). Tests: `pipeline.test.ts` (InputRequired.open), `right-area-panel-mode.test.tsx`.
- **Skipped by a message** (spec `2026-11-10-reply-while-question-pending-design.md`): a message from the run's starter
  in the conversation closes every pending, not yet due question of that conversation's run as `skipped`
  (`QuestionsService.skipPendingIn`, in the message's transaction, after the conversation row lock). The handler is
  **not** called again: the pipeline writes `QUESTION_SKIPPED_TEXT` (`AskUserQuestion`, `isError: false`) or
  `INPUT_SKIPPED_TEXT` (every other tool and MCP elicitation, `isError: true`) itself, and the message follows as an
  ordinary user message. Sub-agent questions (in the child conversation) and approvals are never skipped. Every write
  to a `questions` row locks the conversation row first, then the question row (D7); keep that order.
- MCP connector elicitation (the remote asking the user for input mid-call) is turned by the kernel into the same input request: the kernel aborts the remote call, and after the user answers re-issues the call with the **same input**, and when the remote raises the same elicitation again it is answered with the answer (at most 3 rounds; if the remote stops asking or changes the schema the answer is unused, and side effects before the elicitation are redone once). This is between the connector and the kernel; details are in `.agents/skills/writing-connectors`, and extension tools are not involved.

## `ToolSearch`: the catalog and on-demand loading when there are many tools

When the number of available tools exceeds `tools.searchThresholdTools` (default 30) or the estimated tokens of their definitions exceed `tools.searchThresholdTokens` (default 8000), and the org setting `toolSearch` is `on` (the default; an admin changes it through `PATCH /api/v1/orgs/:orgId/settings {"toolSearch":"on"|"off"}`), the kernel enables `ToolSearch` for that agent (`ToolRegistry.forAgent` decides live on every step, and the registry appends it; it is not in the agent definition):

- The `tools` sent to the model contain only the builtin tools (`AskUserQuestion`, `ReadToolOutput`, `ToolSearch`, always fully loaded) and the full definitions of **loaded** tools; the remaining tools appear as a "catalog" in the second block of system: one line each, `- <key>: <first line of the description>` (truncated beyond 200 characters), sorted by key. The catalog depends only on the tool set and not on loading state, so the cache prefix is stable.
- The model calls `ToolSearch {query, max_results?}` (`max_results` defaults to 5, max 10): it scores **the tools in the catalog** deterministically by keyword (a word in the key weighs twice as much as one in the description, rarer words weigh more, ties are sorted by key), returns the full definitions (name, description, inputSchema) of the matching tools, and loads them into `tools` from the **next step** on.
- The loaded set has two sources, unioned in seq order by `loadedToolKeys` (`runtime/context/build.ts`): every `tool_result.loadedTools` (what `ToolSearch` loaded) and every `user_message.payload.connectorMentions[].loadedTools` (a connector the person named with an inline token loads its offered tools, when it has at most 20, from that message on: composer inline tokens spec §3.5). Both count those before a compaction summary; ones no longer available this step are ignored, so the set is reconstructed from the log alone. A tool just loaded by `ToolSearch` in the same step is rejected if called immediately (`Tool "<key>" is not loaded. Call ToolSearch first…`, since the model did not have its definition when forming that call); the same goes for calling a catalog tool that isn't loaded, and the kernel does not auto-load.

**What this means for tool authors**:

- **The description is searched, and is the only text in the catalog**: write the keywords for "what it does, the object, the action" (`create calendar event`), the **first line** must explain the tool's purpose on its own (the catalog takes only the first line); put the object and action words in the description or the tool name so the model can find it.
- Words in the tool name (key) weigh more, so naming with a verb phrase (`search_docs`) helps matching.
- Don't make a tool builtin or add it to the agent's system prompt just to "make sure the model always sees it"; when there are many tools it should go through the catalog anyway.
- In a small deployment (fewer tools than the thresholds) all tools are fully loaded as before, and `ToolSearch` doesn't appear.

## Tool definition drift and review

A connector tool's definition comes from the remote and may be changed (spec 7.3, against rug-pulls / tool poisoning). The kernel (`packages/kernel/src/tools/drift.ts`) re-runs `listTools` and compares with the snapshot every `tools.driftIntervalHours` hours, when the connector sends `onToolsChanged`, and when an admin calls `POST .../connectors/:connectorId/refresh`:

- A new tool -> `pending_review`;
- **Any spec change** (description, `inputSchema`, annotations, `connectorData`, i.e. `spec_hash` or the source changed; `connectorData` counts toward the hash) -> `pending_review`, the new definition is stored in `pending_spec` and the old one is kept for comparison; the same for a tool an admin had disabled; a definition that becomes non-compliant likewise goes only into `pending_spec` (the tool is disabled, approve is refused, reject clears it), and `spec` is always the definition that last passed review;
- A tool that has never been reviewed (`reviewed_at` is empty: new and pending review, or a rejected new tool) has no old definition to compare with, and when it changes again `spec` is replaced directly (still pending review);
- Disappearing -> `disabled` and marked `missing` (reappearing is treated as new).

`pending_review` / disabled tools do not enter `forAgent`: ones named by reference go into `unavailable` (the model is reminded every step), ones from a `tools: "all"` reference go into `hidden` (no reminder, and the model gets the factual reason when it calls one). An admin calls `POST .../connectors/:connectorId/tools/:name/review {action: "approve" | "reject"}`: approve adopts the new definition, enables it and records `reviewed_at`; reject disables it and keeps the old definition (a never-reviewed tool that is rejected keeps `reviewed_at` empty and can still be approved later); a tool pending review or never reviewed can't be enabled through PATCH. Grants are compared by `spec_hash`, so after the new definition is adopted the old "remembered grants" lapse naturally.

**Default policy and `policy_source`**: a connector tool's baseline (`connector_tools.default_policy`) comes from the annotations (`derived`) or from the connector template's `defaultToolPolicies` (`template`). When review or refresh adopts a definition, recompute an annotation-derived policy or the policy of a tool whose source changed. Template policy stays in effect for the same source until a template update changes it. Organization ceilings apply separately from the baseline. Extension and builtin tools use `defaultPolicy` or annotations.

Credentials used by the admin console checks: the org credential; for personal-credential connectors, it tries the personal credentials of up to 3 current members in turn (in descending order of the credential's last write time), and if there are none it skips and logs. Audit events `connector.tools_drifted` (only counts) / `connector.tool_reviewed`.

Connector authors should note: the output of `listTools` must be deterministic, otherwise it will trigger review again and again (see `.agents/skills/writing-connectors`).

## Kernel builtin tools: sandbox and skills

Builtin tools (`BuiltinTool`) have three optional extras over extension tools: `timeoutMs(input)` overrides `tools.timeoutMs` per input (an extension tool declares a fixed `ToolSpec.timeoutMs` instead, cut to `tools.maxTimeoutMs`; a builtin's is not cut); `spillChars` gives a spill threshold lower than
`tools.outputSpillChars` (the smaller of the two is taken); `unavailable()` returns the English reason it is unavailable in this deployment (the registry reports
unavailable accordingly). The name of a new builtin tool must be added to `BUILTIN_TOOL_NAMES`. When a builtin tool writes its own events, use `ctx.runId` and a unique idempotency key, and commit them in
the same transaction as the business rows.

**Sandbox tools** (Ruling M12: keys contain no dots): `Bash`, `Read`, `Write`, `Edit`,
`Glob`, `Grep`, `Deliver`, `FetchAttachment`.

- They exist only when the agent definition references them explicitly (`DEFAULT_AGENT_TOOLS` does not include them); when the deployment has no sandbox extension they are reported unavailable (`unavailable()`).
- All run in the conversation's **device** (spec `docs/superpowers/specs/2026-11-07-environments-design.md` §4.1, §4.2 items 8, 9, 12): `inToolSandbox`
  first calls `ConversationDevices.forTool(orgId, rootConversationId)`, which binds a still unbound root conversation once (an IM thread to the
  owner's still usable IM default, else the owner's default device; `UPDATE … WHERE device_id IS NULL`) and checks
  `DeviceAccess.usable` for the conversation's **owner** on every call, so a conversation never reaches another person's device; an
  anonymous IM sender's conversation has no device (`sandbox.unavailable`, an anonymous-specific tool error). Then
  `SandboxService.withOperations({ orgId, deviceId, holderConversationId, actor }, invocation, …)` (the managed
  operation route, the only one: `inToolSandbox`; every provider call admitted and claimed under the run's
  execution claim, the marked `device_paths` recorded first by the required managed writer; instance created lazily, see
  `.agents/skills/writing-device-providers`), passing the lock-linked signal to every provider call; path leases (`withPathLease(deps, session, …)`)
  are on the device. `mapSandboxError` turns `device.not_found` / `forbidden` / `unavailable` / `files_lost` into actionable tool errors,
  and a provider that can't be reached (`SandboxProviderUnreachableError`, see writing-device-providers) into `SANDBOX_UNREACHABLE_TEXT` (never connected: nothing ran,
  retrying won't help) or `SANDBOX_CONNECTION_DROPPED_TEXT` (broke mid-call: check before retrying), `kind: "unavailable"`, the raw error warned
  as `sandbox provider unreachable`.
  Paths go through `checkToolPath`, never the device's tier or its outside-sandbox setting: the
  operation's admitted scope bounds every path, as for `Bash` (project roots plus directory grants,
  protected paths excluded; the device enforces it per native request, the review proposes a
  crossing for a path outside it), so the kernel checks only the shape. `Deliver` and project skill
  reads use the same check, and `write` / `edit` reject the skills root (`checkToolWritable`).
  **The working root** (`SandboxSession.workingRoot`: the one the held device context evidence
  names, which admission's `workingRootFor` decides with `workingRootOf`, and a reviewed call's
  root must equal it): `Bash` runs there (a background command `cd`s into it while its
  task files stay in the workspace), `Glob` / `Grep` default under it, and a **relative** `file_path`
  (`checkFilePathShape`: no `~`, no `..`, no empty segments) resolves against it (`resolveToolPath`)
  before `checkToolPath`, which the working root never widens. The first-use notice names it when it
  is a project's root. A conversation is bound at create (`POST /conversations`
  `deviceId`, checked with `usable`; without it the owner's default) and its device is read at `GET …/conversations/:id/device`.
- Timeout: `Bash` = `min(timeout ?? 120000, sandbox.limits.maxCommandSeconds * 1000)` milliseconds plus a margin (margin =
  `tools.timeoutMs` + `sandbox.lockWaitSeconds`, covering lock waiting and creation / resume); a `timeout` above the limit is lowered to it and the result says so.
  The other sandbox tools use only the margin (deliver twice). The provider's command time limit arrives first, the model gets `timedOut`, and the sandbox remains usable as usual.
- Parameters follow Claude Code: `file_path` (`Read`, `Write`, `Edit`, `Deliver`; `Read` and `Deliver` also take `file_id` instead), `old_string` / `new_string` / `replace_all` (`Edit`),
  `timeout` in milliseconds (`Bash`), and for `Grep` `-i`, `output_mode` (`files_with_matches` by default, `content`, `count`), `-n`, `-A` / `-B` / `-C`,
  `head_limit` and `offset`.
- `Grep` / `Glob` walk a directory with ripgrep when the device has it, else grep / find, chosen inside one shell
  command (`tools/builtins/sandbox/search-command.ts`, no extra round trip). Both skip `ALWAYS_SKIPPED_DIRS`
  (`.git`, `.hg`, `.svn`, `.jj`, `node_modules`) and include hidden files; ripgrep also skips what `.gitignore` /
  `.ignore` / `.rgignore` ignore and binary files, and sorts by path so `offset` pages a stable order. A path given
  explicitly is always searched (only directories met while walking are skipped), so the model reaches an ignored
  directory by passing it as `path`. A single-file `Grep` always uses `grep -I`. Both branches print the
  `grep -H --null` format, so one parser serves both.
- `Read` takes `file_path` xor `file_id` (an attachment or artifact id of this conversation or its root; no device needed), `offset` / `limit`, and `prompt`. Code `tools/builtins/sandbox/read.ts`; spec `docs/superpowers/specs/2026-11-19-vision-read-design.md`. An image (sniffed PNG, JPEG, GIF, WebP, at most 5 MiB) is stored as a `read` attachment copy (`read-images/<id>`, bound to the calling conversation, so a sub-agent's copy belongs to the child; `storeRead` is called outside any transaction) and the result carries `media`; a chat model with vision gets it shown in the next request, one without vision has the organization's `vision` purpose read it (the answer is the result's paragraph; `prompt` is the question) and the request shows `[Not shown to you: this model cannot view images.]`. The conversation's cap (`attachments.readMaxBytesPerConversation`) leaves the image not stored and not shown. A PDF returns a fixed text (its `%PDF-` head is recognised; Read does not parse it); text files keep numbered lines. `keyArgs` are `file_path` and `file_id`. Listed when a sandbox is usable, or when an object store is available (then only `file_id` works). Results of `file_id` reads record no file state, so they never feed the read-before-write guard.
- **Images in any tool's result** (spec `docs/superpowers/specs/2026-11-25-tool-result-images-design.md`, `tools/result-images.ts`): the pipeline stores each image block of a result (builtin, extension or connector) as a `read` copy of the calling conversation and appends it to `tool_result.media`; a tool never names an attachment. A block is stored when it is among the first 10 of the result and at most 5 MiB (checked before decoding), sniffs as PNG / JPEG / GIF / WebP, and decodes whole within 40 megapixels (`checkResultImage`); its line in the result is `[Image (<type>, <size>, W×H), file_id <id>]`, otherwise `[Image (…) not stored, so not shown: <reason>]`. The run's signal is checked before each image: once stopped, the rest read "not stored" and the tool's result is still written. The web shows the copies as thumbnails on the call's row (the download route serves `read` copies to whoever can open the conversation; they are never listed).
- `Deliver` takes `file_path` xor `file_id`: an attachment, `read` copy or artifact of the calling conversation, its root, or a sub-agent conversation below it (so a parent can deliver a child's screenshot), read from the object store with no device; source path `file_id/<id>`. Listed without a usable device when the object store and the file lookup exist.
- Read before write: `Write` on an existing file and `Edit` fail unless the conversation has `Read` the file (or wrote it itself) and it is unchanged since. The
  decision comes from the display-only `view.file` `{path, size, sha256}` each `Read` / `Write` / `Edit` result records, so every replica decides the same; `Write` reads up
  to 10 MB of the old file for the digest and fails when the old content cannot be read for a reason other than the file being gone.
- Old keys: the kernel reads only the current tool keys (no compatibility before 0.1.0). Migration 0063 rewrote the release-candidate keys in stored grants, pending
  approvals and questions, and 0139 those in agent versions and templates (and deleted the grants 0063 could not map); a call or a saved definition with an old key is
  an unknown tool. `terms-tool-key` keeps old keys out of the code (the migrations aside); replay has no frozen copies of the old texts.
- Spilling: `Bash`'s `spillChars` is 30000, and large output is read as usual through `ReadToolOutput` / `{"$output": id}`.
- Result prefix notices (English): on first use `Device started (first use in this conversation)…`, on a new instance
  `The device's instance was restarted; files are kept, running processes and /tmp are gone.` A sandbox call copies no attachment: `FetchAttachment` is
  the only way one enters the device, writing one file under the workspace's `attachments/<conversation>/` (the first 12 hex digits of the root
  conversation id) and returning the same path for the same file every call; the other tools' descriptions say so and name the tool.
- Default policy is allow; the device sandbox holds every call under every profile, and the
  **command review** above judges commands and writes before they run. The organization security
  table can deny a tool or require a fixed human approval under any profile. Read the current
  policy again at final admission. The file tools reach what the
  operation's admitted scope reaches (`checkToolPath`), under every profile and whatever the
  device's outside-sandbox setting.
- `Deliver` puts a file into object storage (`kernel/<orgId>/artifacts/<conversation>/<id>`, limit `sandbox.deliverMaxBytes`),
  appends an `artifact_created` event, and the web "Artifacts" tab is rebuilt from the log.
- Delivery scope: `storeArtifacts` delivers the same bytes once per run since the person last spoke (`user_message`, answered /
  skipped question); a repeat creates no artifact and returns the repeat text; version-aware by `sourcePath`. Spec
  `docs/superpowers/specs/2026-11-19-truthful-delivery-design.md` §2: `EventLog.readDeliveryScope`, pure `findRepeat`, `sha256` in
  `artifact_created`, idemKey `artifact:<runId>:<boundary>:<sha256>:<lastOfSource>` for parallel calls, and one cleanup rule (an
  upload whose returned event is not the one generated is deleted and becomes a repeat). No process state, no new lock.

**Background tasks** (spec `docs/superpowers/specs/2026-11-05-background-bash-design.md`; code `packages/kernel/src/background/*`,
`tools/builtins/sandbox/{bash,task-output,task-stop,task-list}.ts`):

- `Bash` `run_in_background: true` reserves a `capybara.background_tasks` row first (counted against `sandbox.background.maxTasks` under a
  per-root-conversation `XactLock`; the row records its `device_id`), writes the durable launch intent and starts the task through the
  managed route under the call's admitted operation scope (`background.start`, output in `<working root>/.capybara/tasks/<id>.out`),
  then records the exact `SandboxExecutionRef` it returns (`launch_state` `acknowledged`). The poll,
  `TaskOutput` and `TaskStop` act only by that ref (`background/managed.ts`). The call returns at once, and
  `timeout` is the task's own limit
  (default and cap `sandbox.background.maxSeconds`, itself at most `sandbox.limits.maxCommandSeconds`). A failed launch finishes the row `failed`; a full sandbox is refused with
  "N background tasks are already running; stop one with TaskStop or wait for one to finish, then retry".
- `TaskOutput {task_id, block?, timeout?}` (block default true, timeout 30 s, at most 600 s and the run's time left, checked every 2 s) returns
  the status and the output since this conversation's last read (`read_offset` in PG, spilled like any large result); `TaskStop {task_id}`
  claims the task (`stopping_at`) and calls `background.stop` on its exact ref (a grace, then a kill on the device). Both are `defaultPolicy: "allow"`, offered whenever
  `Bash` is (the registry adds them, `BASH_COMPANION_TOOLS`), given to sub-agents, and go through `SandboxService.ifRunning` (see
  `.agents/skills/writing-device-providers`). A conversation reads and stops only its own tasks.
- `TaskList {status?: "running" | "all"}` (no required input; default `all`) lists the calling conversation's own tasks (owner
  `conversation_id`, never a sub-agent's or another conversation's): running ones first (oldest first), then the
  `TASK_LIST_FINISHED_LIMIT` (20) most recently finished, each with id, description, status (`running`, `completed`, `failed`,
  `timed_out`, `stopped`, `lost`), elapsed time, exit code and output path; then a "Sub-agents" section with the sub-agents
  it dispatched itself (`readChildAgents` in `conversations/agent-tree.ts`: live children with a dispatch row, never
  grandchildren; agentId, description, latest run status, `aborted` shown as `stopped`), same cap. It reads PG only (statuses
  are the poller's or a tool's last ones), is `readOnlyHint` + `defaultPolicy: "allow"`, a Bash companion like
  `TaskOutput` / `TaskStop`, and `TaskOutput`'s not-found error points to it.
- A finish (poll, `TaskOutput`, `TaskStop`, or a person's stop from the panel) is one conditional update from `running` plus the
  model-visible `background_task_finished` event (idempotency key `background_task_finished:<taskId>`) in the same transaction. A finish a
  tool result already showed the model is `reported: true` (one short line, never wakes); a person's stop is `stoppedBy: "person"` (never
  wakes), the stop of a conversation being deleted `stoppedBy: "deletion"` (never wakes; the delete marks the conversation deleted first). The event is absorbed like an interjection (a mid-run message) and wakes an idle conversation by the rules of the background Bash spec §3; they live in `RunQueue.ensureRun` (`background/wake-rules.ts`), which applies them to a sub-agent's `subagent_delivery` too (agent map spec §5.3: `run_started.trigger: "subagent"`, the delivery's `triggerAccountId`, never for a stopped child's `aborted` finish; every run of a child that ends, a wake run included, delivers its finish) and to sub-agent conversations (woken by their own tasks and their own sub-agents' deliveries, with the queue and the trigger account's access read on the root; wake runs carry the root's budget window as `budget_run_id`). A background sub-agent keeps its running tasks when its run ends on its own (a stopped one has all of them stopped, a fork invocation's child those of its run, `stoppedBy: "subagent_end"`, `Waits.childFinished`); stopping a run leaves its tasks running.

**Skill tools**:

- `Skill {skill, args?}` (`args` renders the skill as a person's `/name args` does) is not in the agent definition and is added automatically by the registry: it appears when the conversation log has a skill catalog snapshot `skills_catalog` (resolved from the
  agent version at run start, written only when it differs from the previous one, Ruling M17; the agent's own skills, the org skills it shared and every skill on in the org that its `disabledSkills` leaves on: `agentSkills` in `skills/usable.ts`, skills default-on spec §3, §4). It resolves the name to a skill id, version and `source` (object prefix) from the **latest snapshot**,
  fetches files strictly by `source`, and checks size and sha256. A `source` of the form `platform:<object prefix>` is a platform skill version (plugin scope
  phase 2, ruling D2) read from the `deployment/` store (`skillFileStore`); any other source is an org prefix under `kernel/<orgId>/`. `findSkillVersion` accepts a
  platform version for the entry's own id or for the platform skill an org copy with that id links to (a linked copy keeps its id), and nothing once either is deleted. A skill with other files is copied into the device at `/skills/<name>@<digest>/` (the first 12 hex digits of the sha256 of the version's file manifest, so versions coexist; marker `/skills/.capybara/<name>@<digest>.json`; read-only, scripts have no executable bit,
  the result tells you to run them with `sh` / `python3`; files left by older versions are listed as ignorable, Ruling M18). Old version directories accumulate in the
  device, which its conversations share: nothing deletes them (no delete primitive; another conversation may still use that version) until the files are reset or
  the device is deleted. When the agent has no sandbox tools only the body is returned.
  The first catalog goes into the system cache segment, and later changes are rendered at their position as English reminders (append-only), so a change reaches the model only at **the start of the next run**.
- **Skill files for people** (skill file browser spec): the skill page reads a version's files through `SkillFiles` (`skills/skill-files.ts`), never through the Skill tool: `GET /api/v1/orgs/:orgId/skills/:id/files?version=` lists the manifest (Platform op `skills.list-files`), `GET …/files/content?version=&path=&limit=&inline=` serves one manifest path (nosniff, sandbox CSP, attachment unless `inline=1` for a raster image, never inline HTML / SVG, `x-content-truncated` when `limit` cut it; `as=url` answers `{ url }`, a short-lived presigned attachment URL of that object after the sha check, for a native shell's Download, 400 with `limit`), and `file-preview@1` previews them (`…/files/previewers`, `…/files/previews/:plugin/:previewerId`, embed tokens with `{ skillId, version?, path }`; writing-extension-ui "File previewers"). All read with `readSkillFile` (the Skill tool's reader): the whole object is hashed against the manifest on every read (409 `skill.file_changed`), `keepBytes` only bounds what is kept in memory; visibility is `GET /skills/:id`'s (`SkillsService.resolve`), so a platform skill switched off in the org is 404 on every route at once.
- **Catalog budget** (skills default-on spec §7): each catalog line is `- <name>: <description>` (description flattened, cut at 300
  code points), and the described lines of a snapshot may take `skills.catalogBudgetChars` characters (hot, default 16000). Run start
  ranks the entries (the agent's own and the org skills it shared, builtin, the org's own, then plugin skills; by name within each)
  and the ones past the budget
  are recorded with `nameOnly: true`; every listing renders them after the described lines under `More skills (names only; call Skill
  with the name to read one):` as names joined by `, `. `Skill` loads a name-only skill like any other. The cut is logged as
  `skills.catalog_over_budget` (info) at every run start while the catalog is over budget, whether or not a new snapshot is
  written; the 1000-entry cap (`SKILLS_CATALOG_MAX`) stays.
- **Qualified names** (phase B, spec §9.3): `Skill` also accepts `<plugin>:<name>` (Claude Code's namespace syntax, e.g. `superpowers:brainstorming`). An exact name wins; otherwise the prefix must equal the skill's `plugin` in the snapshot (the catalog item it was installed from), else the usual "not in the skills catalog" error listing the names. The catalog shown to the model keeps plain names, and the tool definition is unchanged (`maxLength: 64`, so a longer qualified name is refused by the schema while the plain one works). Skill bodies are never rewritten.
- **Project skills** (project root spec §4.5): `project:<name>` is reserved for the bound project (never a plugin's qualified name). `Skill` resolves it from the latest `project_root` of the calling conversation (a sub-agent's is the copy of its root's that its run start recorded, so what it was shown is what it can load), reads `<root>/.agents/skills/<name>/SKILL.md` through the device (`inToolSandbox` + `readFile`, 1 MiB), renders args and `${CLAUDE_SKILL_DIR}` as the skill's directory on the device, and copies nothing; no project, an unavailable one, an unlisted name, a path the recorded root makes unclean (the shape check's cause named, nothing read), a missing or invalid file or a device error is an actionable `ToolError`; a read outside the scope the device admits is the device's refusal (`SCOPE_DENIED_TOOL_TEXT`, managed-builtins.test.ts). A person's `/project:<name>` (`SkillInvoker`, `skills/invoke.ts`) reads no device at send time: it records a stub telling the agent to load the skill with `Skill` (an agent without `Skill` is refused with `skill.project_unavailable` `skill_tool_off`, and its `/` menu lists no project skill); entries come from the latest `project_root` (`GET …/invocable-skills?conversationId=`, `source: "project"`), an unavailable latest project is 422 `skill.project_unavailable` with `details: [{ reason }]` (its recorded reason), and an unlisted name stays `skill.not_invocable`.
- **Skills are on by default** (`docs/superpowers/specs/2026-11-12-skills-default-on-design.md`): a definition stores only what it turns off, `disabledSkills` (`{ kind: "plugin", plugin, skills: "all" | [names] }`, where `"all"` also covers skills the plugin gains later, or `{ kind: "skill", skillId }` for an org skill without a plugin; `canonicalDisabledSkills` / `skillDisabled` in `agents/definition.ts`). A save checks the entries it adds (`assertDisabledSkills`, 400 `validation_failed` at `disabledSkills.<i>`): builtin plugins and skills, the agent's own skills and the org skills it shared cannot be turned off. `skills` keeps only `writePolicy`; `skills.orgSkills` / `skills.pinned` are refused as unknown keys (migrations 0116 and 0140 removed them from stored definitions, logs and eval snapshots).
- **No pinning**: run start reads no skill bodies, `skills_catalog` has no `pinned` and request building renders no pinned skills (a release-candidate snapshot's `pinned` is ignored). When the snapshot has a `claude-code` skill it also carries the fixed English tool-name map (`toolMap`, `runtime/context/claude-tools.ts`: `Bash` -> `Bash`, `Skill` -> `Skill`, `Task` / `Agent` -> `agent` when the agent has it, else not available, …). See `.agents/skills/replay-evals` for the drift rules.
- **Manual skills and `/` invocations** (phase D, `docs/superpowers/specs/2026-10-27-phase-d-manual-skills-design.md`): a skill version records its invocation keys (`manifest.invocation`: `disable-model-invocation`, `user-invocable`, `context: fork`, `agent`, `argument-hint`, `arguments`). A **manual-only** version never enters the `skills_catalog` snapshot or its change reminders. A person invokes a skill of the conversation's agent with `/name args` (`POST …/messages` `skill: { name }`, a bare name or `<plugin>:<name>`, `skills/invoke.ts`; the `/` menu reads `GET …/agents/:id/invocable-skills`). The kernel resolves it at send time and renders it with the SDK's `renderSkillInvocation` (nothing executed; arguments ≤ 10 000 and the rendered result ≤ 200 000 characters), or refuses with 400 `skill.not_invocable` / `validation_failed` or 503 without writing anything. A `context: fork` invocation starts its own run that dispatches a sub-agent before any model call and waits for its report. The rendered text is the message's `content[0]`, the non-model-visible `user_message.skill` records what ran. `Skill` is offered once the log holds a catalog snapshot **or** any `user_message.skill`, so an agent whose skills are all manual-only can still copy an invoked skill's files (#904: an inline invocation renders `${CLAUDE_SKILL_DIR}` and its files line under the conversation device's skills root as last known, `knownSkillsRoot`: its instance's handle, else `/skills`; and while that invocation is in context, not covered by a summary, `Skill` with the same version and arguments copies the files and names their directory without repeating the instructions, `invokedInContext`); it loads an invoked manual-only skill by the version the message recorded (while the skill is still effective for the agent, else the "removed" text), and puts a line before a forked skill's body (run it through `agent` with its sub-agent type, or follow it yourself). Its spec (description, schema) is unchanged. A **forked** skill (`context: fork`) invoked by a person runs as a sub-agent (call id `skill-<seq>`, no `tool_call` in the parent's log; hooks and `usage.report` carry that `parent.callId`), and its report is the model-visible `skill_fork_result`.
- **Authoring skills** (spec `docs/superpowers/specs/2026-11-10-skill-authoring-via-platform-design.md`): there is no `SkillWrite` tool. An agent writes a skill directory in the sandbox, zips it and calls the Platform operation `agents.register-skill` with `{ filePath }` (code `platform/ops/agent-skills.ops.ts`; the package goes through the one reader `readSkillPackage`, `SKILL_PACKAGE_MAX_BYTES`, at most 50 skills per agent). Skills enter only as zip packages, with no text form.
  - Only the agent's current owner registers, deletes or shares its skills; a sub-agent conversation is refused. The operation is unavailable when the Platform tool is off or read-only, or no person is present.
  - Confirmation: a private agent the actor owns with `skills.writePolicy !== "ask"` is `personal` (confirmation card, rememberable) unless the actor is an org admin who maintains a live shared org skill (`mayApplyOrgVersions`: then `org`, because the package name is unknown before the card and the registration may apply a shared skill's version at once); a shared agent or `writePolicy: "ask"` is `org` (confirmed every time, remembered grants do not apply). `writePolicy` is read from the agent's **current version** at execution time (R5). Sharing (`agents.share-skill`) is `org` for an org admin and `personal` for a non-admin owner; org admin decisions are human only.
  - The same name is a complete new version. On success a catalog snapshot is appended in the same transaction, so the next step of the same run can `Skill` it (the first catalog mid-run adds `Skill` to the tool list and invalidates the prompt cache once).
  - Invocation keys: the frontmatter of `SKILL.md` is read from the package; a manual-only version never enters the catalog snapshot (see "Manual skills" above).
  - Shared skill = org skill (scope `org`) with `origin_agent_id` and `maintainer_account_id`, no fork; the original agent keeps it. A maintainer's registration of the same name applies the new version at once when the maintainer is an org admin (confirmed as `org`, every time, never remembered); another maintainer's becomes a version proposal for the org admins, tried only in the proposing conversation. `customSkills = deny` refuses sharing and new versions of shared skills, not registration.

## `GenerateImage`

`packages/kernel/src/tools/builtins/image/` (`generate.ts`, `paths.ts`). Listed only while `imagePurposeState` (`models/image-usable.ts`) says the org's `image` purpose resolves to a callable, enabled image model and an object store is there; the member-readable purpose availability the agent form reads uses the same predicate. The listed schema follows the org's effective image model (`specFor`, `imageInputCaps`): no `n` at a cap of 1, `n.maximum` = the cap, `reference_images` (and the description's sentence about it) dropped at 0 and `maxItems` capped. Identical bytes are delivered once since the person last spoke; a repeat's result says so factually (earlier artifact, no new artifact, usage still billed). Default policy `allow`. Input: `prompt`, optional `aspect_ratio`, `resolution` (`standard`, the size closest to `models.imageStandardPixels`, default about 1 megapixel; or `high`, the model's largest size for the shape), `n`, `reference_images` (attachment or artifact ids of any image in the conversation, generated or delivered), `name` and `file_path`. The result adds the line `The images are not shown to you; Read with file_id <artifact id> returns one.` Reference indices in error texts are 0-based. Each image is saved as an artifact with sourcePath `generated/<callId>/<name>`; only with `file_path` is it also written to the device (suffixed `-1`, `-2` when `n > 1`) through `inToolSandbox` with `Write`'s checks (no directory; an existing file only when this conversation read it and it is unchanged), each refusal a line of the result since the images are delivered; a path whose extension is not the image's type is listed with the media type. Such a call is reviewed and is a permission candidate exactly like `Write`: every path it writes is judged and the worst outcome decides. A call with `file_path` takes the managed route and the same permission review as `Write` (`MANAGED_OPERATION_TOOLS`: the run-account device guard, the permission review in its order, a call grant for an outside directory that admission reads, fail closed); a call without `file_path` never touches the device, so it takes neither the guard nor the permission review (`entersDevice` in `pipeline.ts`). Usage is recorded once the provider returns a valid result (before storage, abort, size check or device copy; an invalid result, its `usage` included, records none); `outputImages` is never more than the images returned (`billedImages`). An over-limit image fails as a tool error with actionable text, not a `ModelError`. Error texts carry the suffixes `check:tool-design` requires.

## Web tools: `WebSearch` and `WebFetch`

Spec `docs/superpowers/specs/2026-11-04-web-tools-design.md`; code `tools/builtins/web/*`, providers are the extension points `web-search@1` / `web-fetch@1`, `orgScoped`, with `selection: "org-default"`: each org chooses one default provider (`ExtensionPointDefaults`, the `…/extension-points` routes; see the `selection: "org-default"` paragraph in writing-extensions).

- **Provider per call.** Each call resolves the org's default provider through `ExtensionPointDefaults.resolve`, never cached in process. With no usable provider, or several and no default chosen, the tool is unavailable for the org (`unavailable({ orgId })`, async) and the registry reports it as for any unavailable tool. Calls to providers are brokered and counted in flight (`TRACKED_EXTENSION_POINTS`), so disable / upgrade drains them. A `WebProviderError` becomes a `ToolError` with a fixed text per kind (`webToolError`); providers never write model-visible text.
- **Policy.** Default `ask` (`readOnlyHint`, `openWorldHint`) with the usual approval scopes (once, this conversation, always); switching provider does not change `specHash`. Kinds `search` / `read`; `keyArgs` `query` / `url`, `prompt`.
- **`WebSearch` result.** Provider results are filtered again by the kernel (absolute http(s) URL, titled, unique, within `allowed_domains` / `blocked_domains`, at most `web.search.maxResults`). The text starts with `Search date: YYYY-MM-DD (UTC).`, then numbered entries (title, `URL:`, `Published:`, snippet) and a citation reminder. Giving both domain lists is a `ToolError` after approval.
- **`WebFetch` URL rules** (`url.ts`): `http` is upgraded to `https`, no credentials, at most 2000 characters, a public host (`isPublicHostname` on `new URL(..).hostname`), checked again on the provider's final URL (a final URL that does not parse or is over 2000 characters is not echoed). A redirect to another host is returned as the new URL for the model to fetch, not followed; apex ↔ www (one leading `www.` stripped on both sides) counts as the same host. An empty page is the error "use another URL". Pages are cut at `web.fetch.maxPageChars` with a `[truncated]` marker. A `WebFetch` call's time limit is `web.fetch.timeoutMs` (default 180 s), not `tools.timeoutMs`.
- **Page cache.** `WebPages` on `CacheService` (so `kc-cache` applies), key `cache:web_page:<orgId>:<provider>:<sha256(url)>`, TTL `web.fetch.cacheSeconds`; a Redis failure falls open to a fetch.
- **Extraction.** `WebFetch` never returns the page: one model call on the purpose `web_fetch` (unmapped = the calling conversation's model, a sub-agent's for a sub-agent's call; fixed system prompt naming a random per-call page tag, the page between `<page-<hex>>` and `</page-<hex>>` so page text cannot fake the prompt, no tools, output capped by `web.fetch.maxAnswerTokens`; the page is cut with `[truncated]` so the request fits the target model's context window, read with `ModelPurposesService.chatLimits` and sized by `estimateTokens` with headroom) answers `prompt` from the page, and the result is the answer headed by the URL. A failure is a `ToolError`. The call fires `model.request` / `model.response` with `purpose: "web_fetch"`; a `model.request` policy denial is the tool error `WEB_FETCH_DENIED_TEXT` plus the `hook.denied` audit row and `hook_denied` event. It logs a `usage` event with `purpose: "web_fetch"` and the call's `callId` (reported through `usage.report`; a sub-agent's counts on the parent run through `parentRunId`).
- **Replay.** The recorded `tool_result` is the whole truth: replays never call a provider or the extraction model (see replay-evals).
- Tests: `packages/kernel/test/tools/web-*.test.ts` with the `fake-web` / `fake-web-2` fixtures of `@capybara-hq/testing`.

## The `Agent` builtin tool (sub-agents) and the message tools

Specs `docs/superpowers/specs/2026-10-26-subagents-design.md` §4–§9 (phase C) and
`docs/superpowers/specs/2026-11-06-agent-map-design.md` (background sub-agents, `SendMessage`, `SubagentHandback`, nesting); code
`tools/builtins/agent.ts`, `send-message.ts`, `handback.ts`, `runtime/subagents/*`.

- **Shape**: `Agent` dispatches in the **background**: its result is immediate (the agentId plus "the result arrives as a
  notification"), and the parent keeps working or ends its turn. Children run in read-only child conversations with their definition
  frozen in `subagent_started` (with a `subagents` block: an org agent child uses its own roster, a general / inline / plugin child
  inherits its parent's). Nesting goes down to `subagents.maxDepth` levels below the root (default 3, bound 1–5, 1 = only the root
  dispatches): `Agent` is offered to an agent whose depth is below it, and refused at the limit for safety. Org agents are dispatchable
  only behind the allowlist, `dispatchable` and visibility gates, checked at every dispatch and every message that restarts a child, at
  every level, for the person the dispatching run acts for.
- **Limits** (`subagents.*`, org overrides `subagentLimitOverrides`): `maxConcurrentPerConversation` counts one parent conversation's
  children with any active run (a run a message started holds a slot too; a send or dispatch beyond it is refused, never queued);
  dispatch and token caps count per **tree**, against the budget window that a person-triggered root run opens (`runs.budget_run_id`
  on every other run of the tree: children, wake runs). Every descendant's tokens count toward the root.
- **Deliveries**: a child's `SubagentHandback`, its `SendMessage` to `"parent"` and every terminal run of a child (dispatched,
  restarted by a message, or a wake run) append one model-visible, absorbable `subagent_delivery` (`report` / `note` / `finished` with
  its status) to the parent's log, rendered like an interjection (`renderSubagentDelivery`); a finish after a handback is a short status
  line. An active parent run absorbs it at its next model call; an idle parent is woken (`run_started.trigger: "subagent"`, the
  background Bash wake rules with the queue and the trigger account read on the root). A stopped child's `aborted` finish never wakes.
  `subagent_finished` stays display-only.
- **No in-process waiting**: nothing waits for a background child. Children run on the queue `cap-kernel-subagent-runs`; the wait
  sweep repairs lost enqueues and parked messages. Only a person's `context: fork` skill keeps the foreground `subagents` wait (its
  dispatch row has `for_skill = true`; `timed_out`, `Waits.expire` and the overdue sweep count only those).
- **Stops**: the conversation's stop stops the root's current run and every active sub-agent of its tree, and holds the tree
  (`tree_stopped_at`: no delivery wakes the root, no sub-agent starts, until the root's next run; the root's own background Bash
  tasks keep running and still wake it; agent map spec §6, acceptance 2026-11-13); stopping a sub-agent stops it and its
  descendants (and all its background tasks); deleting the root stops the whole tree. A finished parent run with active
  children is the normal case.
- **`Agent` inputs** exactly `description` (1–80), `prompt`, `subagent_type` (default `general-purpose`) and `model` (`inherit` /
  `fast` / `standard` / `capable`: tiers mapped to the purposes `subagent_*`, never a vendor model id; an unmapped tier runs on the
  parent's model, `tierFallback: true`). There is no `resume`: `SendMessage` replaces it. `defaultPolicy: "allow"`, always loaded under
  `ToolSearch`, not offered when the agent's roster is empty.
- **`SendMessage`** `{ to, message }`: `to` is the agentId of one of the caller's own children, or `"parent"` in a child; anything else
  (a sibling, a grandchild, an unknown id) is refused listing the valid targets. To a running child it appends a `user_message` with
  `dispatch.kind: "message"`, absorbed at the child's next model call (a message its run never absorbed starts the next run); to an idle
  child it starts a child run through the dispatch transaction (counted as a dispatch, refused at the limits, gates and roster checked,
  tools narrowed). The restarted run acts for the **sender's** trigger account. The result says delivered (running, or idle and now
  resumed), never the reply. `defaultPolicy: "allow"`; offered with `Agent` and to every child except a fork invocation's child.
- **`SubagentHandback`** `{ message }` (children only, not a fork invocation's child): delivers a report; the child keeps its turn
  and may hand back several times. Result: "Report delivered to your caller."
- **Description varies with config**: `Agent` lists the roster (owner and plugin text made inert: `<` / `>` shown as `‹` / `›`) and the
  organization's `subagents.maxConcurrentPerConversation`. So its spec hash changes when the roster or that limit changes: replays read specs
  by hash (no `DriftReason`), drift review covers connector tools only, and a remembered grant on `Agent` (only relevant when an owner
  set it to `ask`) lapses with the hash, as for any spec change.
- **The pipeline handles them, not `run`**: no `tool_call_started`; after policy, approval and `tool.preExecute` the pipeline dispatches
  (`SubagentsService`) or sends (`SubagentMessages`), idempotent by the call. Refusals (unknown type, limits, depth, unknown targets,
  org agent gates) are `isError` results that start nothing.
- **Audit**: every dispatch (and every restart by a message) is `subagent.dispatched`; the result is audited `tool.called` and fires
  `tool.postExecute`. Its `authorization` is set only when an approval allowed the call: the dispatch-time policy or grant decision is
  not recorded, and the pipeline does not guess.
- **Children** never get `AskUserQuestion` or `Deliver`, and `agents.register-skill` is refused for them. A child's policy is the parent agent's current version
  with the frozen template overlay (stricter wins; never looser); an org agent child uses that agent's current version, then the
  parent's policies. "Approve for this conversation" on a sub-agent at any depth is stored on the **root** conversation of its
  tree (agent map spec §7), so it covers every agent of the tree's identical calls, and a session grant on the root also satisfies a
  template's `ask` for the same tool (one conversation from the person's view). Approvals and questions go to the run's trigger
  account, inherited down the chain (the person whose message started that branch of work); `subagent_waiting` (with `path`, the
  child ids from the root's child down to the waiting agent) is appended to the root's log under the root run that last dispatched
  that branch (`rootSurfaceOf` in `runtime/subagents/child.ts`), never to the intermediate levels'.
- **Restarts by a message** keep the child's frozen instructions and model, but the type must still be in the sending run's roster
  (else the unknown-type refusal), and the child's `disabledTools` and `disabledSkills` become the union of the frozen ones and the
  current version's (the sending run's; for an org agent child, that agent's current version), so it can lose tools and skills, never
  gain them (`narrowFollowUp`), recorded as `user_message.dispatch.narrowed` and used by the child's run.
- **Skills of a child** (skills default-on spec §6.1): a template or inline child's `disabledSkills` are the parent's plus the
  template's `disallowedSkills` (`<plugin>:*`, `<plugin>:<name>`, a bare `<name>` for an org skill without a plugin; unresolved ones
  dropped); an org agent child has its own. A template's `skills` (plugin templates by name, inline ones by skill id, which a save
  checks against the agent's skills: `agent.subagents_invalid` `skill_not_available`) are never pinned: the dispatch writes each
  one in the child's catalog as a skill invocation message after the task (`runtime/subagents/template-skills.ts`: a
  `user_message` with the version's `skill` record, `mode: "inline"`, `template: true`, and its rendered `<skill_invocation>`
  text, read with `SkillInvoker.renderTask` before the transaction, not at all once the run's signal aborted), so the child
  starts with the instructions and spends no step on `Skill`; the web shows them with the task, never as a person's bubble.
  A version that cannot be read or rendered gets a "load it with Skill" message and a `subagent_started.warnings` entry
  instead, and the dispatch goes on. The others are
  warnings in `subagent_started.warnings`. General-purpose and org agent children have none. Children dispatched before this
  logged a `Before you start, load these skills with Skill: …` line in their preamble instead (it replays from the log).
- **Agent tree API**: `GET …/conversations/:id/agent-tree` (each node's status, type, model, start / end, tokens, tool calls) feeds the
  web agent map; a sub-agent conversation is reachable by a viewer whose root conversation it is.
- **A person's forked skill** (`/name` of a `context: fork` skill) dispatches through the same code but has no `Agent` call: the
  `Agent` tool's policy, approval and `tool.preExecute` do not apply (by design, phase D spec §6.2: the person dispatches); the
  child's own calls are gated as usual. A hook point for person-initiated dispatches comes later.
- **Sandbox**: sub-agents at every depth use the root conversation's device (`BuiltinCallContext.sandboxConversationId`) and may run commands at
  the same time; the `Bash` and `Agent` descriptions warn that shell commands writing one file are not serialized (kernel file
  tools are, per path).

## Extension hooks around a tool call

Extensions can observe or deny tool calls through `ctx.hooks` (see "Hooks" in `.agents/skills/writing-extensions`).

- `tool.preExecute` runs after the tool policy and approval, and before `tool_call_started`. A policy
  denial never runs the tool: the call's `tool_result` is `hookDeniedText` (`Tool call blocked by the
  "<plugin>" policy hook: <reason>`, reason sanitized and cut to 500 characters, or a generic sentence
  for a hook error or timeout), written with the `hook_denied` event and a `hook.denied` audit row in
  one transaction. The denial is sticky per call: a resumed step reuses it and does not rerun hooks.
- `tool.postExecute` is observe-only and gets the result the model sees, that is, after output
  spilling (`content` is the spilled or truncated text, not the raw output).
- Tool hooks fire for chat conversations and sub-agents (with `parent` set). The replay
  tool pipeline only reuses recorded results. Its model requests go through model policy.

## The `Platform` builtin tool

One tool, five actions: `browse` (domains, or one domain's operations), `search`, `describe` (input schema,
example, errors, availability), `call`, `read` (agent docs). The definition is fixed: the root's content is a
result, not part of the description. Operations are defined and checked as in the "Platform operations"
section of `.agents/skills/writing-kernel-api`; this section is about how the pipeline treats them.

- **Per-call policy.** `BuiltinTool.callPolicy(input, ctx)` (may be async) derives a policy key
  `Platform:<operation>` from the input; agent `toolPolicies`, grants and approvals use that key, the agent
  policy only tightens. Params that fail the operation's schema, an unknown operation, or an operation
  unavailable now are denied with an actionable text naming `describe` and never reach the person.
- **Classes.** `read` runs; `personal` asks and may be remembered; `org` / `platform` ask every time and are
  never remembered (`remember: false`; the approval stores `scopes: ["once"]`, anything else is
  `approval.scope_not_allowed`, on the web, in IM cards and over the API). A `personal` operation with
  `rememberable: false` (deleting a conversation, an agent, an agent's skill, a device) is asked every
  time too: `remember = class === "personal" && rememberable !== false`. A read never prompts; a read an
  agent tightened to `ask` (`toolPolicies` on `Platform:<operation>`) asks once-only and no grant applies.
  When the class depends on the target, the operation's `confirmFor(input, ctx)` decides per call
  (`agents.update`: `personal` only on the actor's own private agent, `org` otherwise; a throw counts as
  not remembered), so a grant never carries over to a shared target.
- **The card.** The kernel renders `summary(input, ctx)` (zh and en, may be async) from the params and kernel
  reads (target names, the hash-bound preview's counts), falling back to the operation id when it throws; the
  approval stores it with the exact input and runs only with that input (approvals bound to input: a re-call
  with other params asks again). A write whose params hold a `{"$output": id}` reference is denied (the card
  would show the reference, not the content): `CallPolicyContext.rawInput` carries the unresolved input.
- **Person fields** (platform web parity spec §4, profiles-govern-all-approvals): an operation with
  `personFields` names the target's secret fields; the model lists the ones to enter in `askPerson`
  (and `clearSecrets`), never their values. `callPolicy` plans them (`planPersonFields`: a secret in
  `values` is refused as leaked, a required unset secret is asked anyway) and returns
  `CallPolicy.personFields`. They no longer force the call's consent: the consent follows the call's
  own policy, grants and the profile. The pipeline then always raises a **secure input** request
  (approval kind `secure_input`, once per call, never a grant or a profile decision); an unattended
  run is refused, and an ask that would go to a role instead of the person is denied. The request is
  web only: the `requested_for` person submits in a web session with the values (IM cards show a
  link); Cancel returns `secureInputCancelledText`. The decision seals them (`SealedInputs`, 15 minutes, read once); the resumed
  call hands them to `run` only as `ctx.personInputs.apply(fn)`, and the result appends one line per
  entered path (`` `apiKey`: entered by the person ``), never a value. Values that expired return the
  "expired" text and nothing is applied.
- **The actor** is the run's trigger account; role, membership and super admin are re-read on every call,
  also right before `run`. No person present (an eval, the org's anonymous guest account) or the org setting
  `platformTool` = `read-only`: writes are unavailable with the reason; `off`: the tool is unavailable.
  `@SuperAdmin` operations run only through the super admin's own private agent (judged on the root
  conversation's agent).
- **Before the card.** After availability, a write's `precheck` runs (read only, 2 s bound; a timeout or a
  throw skips it): a known failure is a `deny` with its reason and the role's next step, and no approval
  is created. The policy is derived again when an approved call resumes, so a precheck failing by then
  returns its error and the tool never runs.
- **Errors** the model sees are English and say what to do next. An `ApiError` from `run` keeps its code
  and message and gets the operation's `errors[]` entry for the actor's role (`superAdmin` / `orgAdmin` /
  `member`, see `platform/errors.ts`), else the generic step; `describe` shows each entry resolved for the
  actor.
- **Results** are what the operation returns, as JSON: list rows are compact (`id`, `name`, `state`,
  `reason?`, `next?`, at most 3 domain fields; `get` has the details) and page by 50 (`params.cursor`).
  Super admin results carry the admin console's data in full; another org's own items are only
  counted. No secret, token, credential field, a call's input or a generated password ever appears
  (`accounts.create` returns a note: the approver reads the password once on the web).
- **Tests:** `packages/kernel/test/platform/platform-e2e.test.ts` and `platform-e2e-phase2.test.ts` script
  calls with model-fake (`tool:Platform:{"action":"call","operation":"skills.list","params":{}}`) through
  approvals and replay.

### Platform operations

How an operation is defined, kept in sync with its route and removed is in the "Platform operations"
section of `.agents/skills/writing-kernel-api`; the short list for a tool change:

- `defineOperation` fields: `id`, `description`, `input` (from the route's shared schemas, with `omits` /
  `extras` / `renames` / `loosens`), `example`, `authz` (+ `authzNote`), `mirrors`, `confirm`,
  `rememberable`, `confirmFor`, `precheck`, `personFields` (with `personFieldParams` in the input),
  `withoutSecrets`, `summary`, `errors` (role-keyed `next`), `run`.
- Checks: `check:platform-ops` (`platform-op-missing`, `-exclusion-reason`, `-later`, `-authz`, `-orphan`,
  `-double`, `-describe`, `-literal`, `-errors`, `-session-only`, `-upload`, `-handoff`; `noHandoff` is the reasoned opt-out) and the parity test
  `tools/checks/test/platform-parity.test.ts` (with `platform-op-secret-param`: a route field with
  `secret()` meta is in `omits` and the operation defines `personFields` or a `withoutSecrets` reason).
- Exclusion categories: `human-only`, `secret`, `transport`, `internal`; there is no `later`
  (`platform-op-later` fails it), and "upload" is no reason (`platform-op-upload`): a file is an
  input `{ fileId }`, delivered with Deliver first when it lives on a device. An operation that
  sends the person to confirm or review on the web defines `handoff` (`platform-op-handoff`).
- A new domain: `PLATFORM_DOMAINS`, `PlatformOpsModule`, `ROUTE_SCHEMAS`, and the domain list in
  `test/tools/platform-tool.test.ts`.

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
