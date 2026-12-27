# Writing tools: GenerateImage, Web, and Agent/sub-agent builtins

Part of [SKILL.md](../SKILL.md).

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
