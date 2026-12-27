# Writing tools: ToolSearch, drift review, and tool hooks

Part of [SKILL.md](../SKILL.md).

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
